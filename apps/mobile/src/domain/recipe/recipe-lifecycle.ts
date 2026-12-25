/**
 * Жизненный цикл Recipe (§2.6, §2.2; baseline RB-1).
 *
 * Чистые доменные функции: получают агрегат/вход и возвращают НОВЫЙ
 * агрегат, не мутируя входной. Все переходы инкрементируют `version`
 * (класс A, §2.2) и обновляют `updated_at`; создание фиксирует
 * `version = 1`, `status = ACTIVE`, `created_at = updated_at = nowIso`.
 *
 * Время (`nowIso`) и идентификатор (`id`) внедряются контекстом: домен
 * не читает системные часы и не генерирует случайные байты сам —
 * repository передаёт `new Date().toISOString()` и UUIDv7 из
 * injected RandomSource (тестируемость без нативных модулей).
 *
 * Удаление — только tombstone `deleted_at` (§2.2, Р-7): физическое
 * удаление агрегата запрещено, каскадного физического удаления нет.
 */
import type {
  NewRecipeInput,
  Recipe,
  RecipeAttributeChanges,
  RecipeIngredient,
} from './types';
import {
  RecipeValidationError,
  isUtcIsoTimestamp,
  validateIngredients,
  validateNewRecipeInput,
  validateRecipe,
} from './validation';

/** UUIDv7: 8-4-4-4-12 hex, version nibble '7', variant RFC 4122 (10xx). */
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Контекст создания: идентификатор и метка времени внедряются вызывающей стороной. */
export interface RecipeCreationContext {
  /** UUIDv7 нового рецепта (§2.3: id задаётся устройством). */
  id: string;
  /** UTC ISO-8601 ('Z') — created_at и updated_at создаваемого агрегата. */
  nowIso: string;
}

/** Изменение рецепта (§2.6 «Редактирование»): атрибуты и/или состав. */
export interface RecipeUpdateChanges {
  /** Правка атрибутов; null в поле очищает необязательный атрибут. */
  attributes?: RecipeAttributeChanges;
  /** Полная замена состава; атомарность записи — ответственность repository. */
  ingredients?: RecipeIngredient[];
}

/** Копия ингредиента (новый объект, те же значения). */
function copyIngredient(ingredient: RecipeIngredient): RecipeIngredient {
  return { ...ingredient };
}

/** Копия массива ингредиентов (новый массив, новые объекты). */
function copyIngredients(ingredients: RecipeIngredient[]): RecipeIngredient[] {
  return ingredients.map(copyIngredient);
}

/** Копия необязательных атрибутов рецепта (без lifecycle-полей). */
function copyAttributes(source: {
  name: string;
  method_code: string;
  dose_per_serving_g: number;
  description?: string;
  default_servings?: number;
  water_ml?: number;
  brew_time_s?: number;
  water_temp_c?: number;
  grind_size?: Recipe['grind_size'];
  method_params?: Recipe['method_params'];
  notes?: string;
}): Pick<
  Recipe,
  | 'name'
  | 'method_code'
  | 'dose_per_serving_g'
  | 'description'
  | 'default_servings'
  | 'water_ml'
  | 'brew_time_s'
  | 'water_temp_c'
  | 'grind_size'
  | 'method_params'
  | 'notes'
> {
  const attributes: Pick<
    Recipe,
    | 'name'
    | 'method_code'
    | 'dose_per_serving_g'
    | 'description'
    | 'default_servings'
    | 'water_ml'
    | 'brew_time_s'
    | 'water_temp_c'
    | 'grind_size'
    | 'method_params'
    | 'notes'
  > = {
    name: source.name,
    method_code: source.method_code,
    dose_per_serving_g: source.dose_per_serving_g,
  };
  if (source.description !== undefined) attributes.description = source.description;
  if (source.default_servings !== undefined) attributes.default_servings = source.default_servings;
  if (source.water_ml !== undefined) attributes.water_ml = source.water_ml;
  if (source.brew_time_s !== undefined) attributes.brew_time_s = source.brew_time_s;
  if (source.water_temp_c !== undefined) attributes.water_temp_c = source.water_temp_c;
  if (source.grind_size !== undefined) attributes.grind_size = source.grind_size;
  if (source.method_params !== undefined) attributes.method_params = { ...source.method_params };
  if (source.notes !== undefined) attributes.notes = source.notes;
  return attributes;
}

/** Проверяет внедрённый UUIDv7 идентификатор. */
function assertContextId(id: string): void {
  if (typeof id !== 'string' || !UUID_V7_RE.test(id)) {
    throw new RecipeValidationError('RECIPE_ID_INVALID', 'context.id: требуется UUIDv7 (§2.3)', {
      field: 'id',
    });
  }
}

/** Проверяет внедрённую UTC-метку времени. */
function assertContextTime(nowIso: string): void {
  if (!isUtcIsoTimestamp(nowIso)) {
    throw new RecipeValidationError('RECIPE_TIMESTAMP_INVALID', 'nowIso: требуется UTC ISO-8601 (P-6/И-14)', {
      field: 'nowIso',
    });
  }
}

/**
 * Создание рецепта (§2.6 «Создание»): status = ACTIVE, version = 1,
 * created_at = updated_at = nowIso, deleted_at = null. Вход проходит
 * полную доменную валидацию (атрибуты + состав, §2.3–§2.5).
 */
export function createRecipe(input: NewRecipeInput, context: RecipeCreationContext): Recipe {
  validateNewRecipeInput(input);
  assertContextId(context.id);
  assertContextTime(context.nowIso);

  const recipe: Recipe = {
    ...copyAttributes(input),
    id: context.id,
    status: 'ACTIVE',
    version: 1,
    created_at: context.nowIso,
    updated_at: context.nowIso,
    deleted_at: null,
    ingredients: copyIngredients(input.ingredients),
  };
  validateRecipe(recipe);
  return recipe;
}

/**
 * Правка атрибутов и/или состава (§2.6 «Редактирование»): version + 1,
 * updated_at = nowIso. Атрибуты сливаются по полям (правила на каждое поле):
 * - undefined — поле не изменяется;
 * - null — очищение необязательного поля (description/default_servings/
 *   water_ml/brew_time_s/water_temp_c/grind_size/method_params/notes);
 *   обязательные поля (name/method_code/dose_per_serving_g) очищать нельзя;
 * - значение — установка нового (валидируется целиком после merge).
 *
 * Смена method_code перепроверяет method_params по дескриптору НОВОГО
 * метода: старые параметры, несовместимые с новым методом, отклоняются.
 *
 * Состав заменяется полностью (новый массив проходит validateIngredients);
 * атомарность записи — ответственность repository (одна транзакция).
 *
 * Пустые изменения (все поля attributes undefined и ingredients не задан) —
 * no-op: агрегат возвращается без изменения version/updated_at.
 */
export function applyRecipeUpdate(
  recipe: Recipe,
  changes: RecipeUpdateChanges,
  nowIso: string,
): Recipe {
  validateRecipe(recipe);
  assertContextTime(nowIso);
  if (recipe.deleted_at !== null) {
    throw new RecipeValidationError('RECIPE_ALREADY_DELETED', 'recipe удалён (tombstone); изменение запрещено (§2.2)', {
      field: 'deleted_at',
    });
  }

  const attributes = changes.attributes;
  const hasAttributeChanges =
    attributes !== undefined && Object.values(attributes).some((value) => value !== undefined);
  const hasIngredientChanges = changes.ingredients !== undefined;
  if (!hasAttributeChanges && !hasIngredientChanges) {
    // No-op: нечего менять — version и updated_at не инкрементируются.
    return recipe;
  }

  const merged: Recipe = {
    ...recipe,
    ingredients: recipe.ingredients.map(copyIngredient),
  };

  if (attributes !== undefined) {
    // Обязательные поля: тип не допускает null, но JS-вызов может передать
    // любое значение — защита выполняется приведением к string | null | undefined.
    const nameChange = attributes.name as string | null | undefined;
    if (nameChange !== undefined) {
      if (nameChange === null) {
        throw new RecipeValidationError('RECIPE_NAME_EMPTY', 'name: обязательное поле нельзя очистить (§2.3)', {
          field: 'name',
        });
      }
      merged.name = nameChange;
    }
    const methodCodeChange = attributes.method_code as string | null | undefined;
    if (methodCodeChange !== undefined) {
      if (methodCodeChange === null) {
        throw new RecipeValidationError('METHOD_CODE_UNKNOWN', 'method_code: обязательное поле нельзя очистить (§2.5)', {
          field: 'method_code',
        });
      }
      merged.method_code = methodCodeChange;
    }
    const doseChange = attributes.dose_per_serving_g as number | null | undefined;
    if (doseChange !== undefined) {
      if (doseChange === null) {
        throw new RecipeValidationError('DOSE_PER_SERVING_G_INVALID', 'dose_per_serving_g: обязательное поле нельзя очистить (§2.3)', {
          field: 'dose_per_serving_g',
        });
      }
      merged.dose_per_serving_g = doseChange;
    }
    // Необязательные поля: null — очищение, значение — установка.
    if (attributes.description !== undefined) {
      if (attributes.description === null) delete merged.description;
      else merged.description = attributes.description;
    }
    if (attributes.default_servings !== undefined) {
      if (attributes.default_servings === null) delete merged.default_servings;
      else merged.default_servings = attributes.default_servings;
    }
    if (attributes.water_ml !== undefined) {
      if (attributes.water_ml === null) delete merged.water_ml;
      else merged.water_ml = attributes.water_ml;
    }
    if (attributes.brew_time_s !== undefined) {
      if (attributes.brew_time_s === null) delete merged.brew_time_s;
      else merged.brew_time_s = attributes.brew_time_s;
    }
    if (attributes.water_temp_c !== undefined) {
      if (attributes.water_temp_c === null) delete merged.water_temp_c;
      else merged.water_temp_c = attributes.water_temp_c;
    }
    if (attributes.grind_size !== undefined) {
      if (attributes.grind_size === null) delete merged.grind_size;
      else merged.grind_size = attributes.grind_size;
    }
    if (attributes.method_params !== undefined) {
      if (attributes.method_params === null) delete merged.method_params;
      else merged.method_params = { ...attributes.method_params };
    }
    if (attributes.notes !== undefined) {
      if (attributes.notes === null) delete merged.notes;
      else merged.notes = attributes.notes;
    }
  }

  if (changes.ingredients !== undefined) {
    validateIngredients(changes.ingredients);
    merged.ingredients = copyIngredients(changes.ingredients);
  }

  merged.version = recipe.version + 1;
  merged.updated_at = nowIso;
  validateRecipe(merged);
  return merged;
}

/**
 * Копирование рецепта (§2.6 «Копирование»): новый UUIDv7, version = 1,
 * копия атрибутов и ингредиентов, связи с исходником нет (copied_from не
 * вводится — поле без обоснования).
 *
 * Толкование статуса: копия — НОВЫЙ агрегат, поэтому status = ACTIVE и
 * created_at = updated_at = nowIso (правила «Создание», §2.6); status —
 * атрибут жизненного цикла исходника, а не содержимое, которое копируется.
 * Копия ARCHIVED-рецепта также создаётся как ACTIVE.
 */
export function copyRecipe(source: Recipe, context: RecipeCreationContext): Recipe {
  validateRecipe(source);
  assertContextId(context.id);
  assertContextTime(context.nowIso);
  if (source.deleted_at !== null) {
    throw new RecipeValidationError('RECIPE_ALREADY_DELETED', 'recipe удалён (tombstone); копирование запрещено (§2.2)', {
      field: 'deleted_at',
    });
  }

  const copy: Recipe = {
    ...copyAttributes(source),
    id: context.id,
    status: 'ACTIVE',
    version: 1,
    created_at: context.nowIso,
    updated_at: context.nowIso,
    deleted_at: null,
    ingredients: copyIngredients(source.ingredients),
  };
  validateRecipe(copy);
  return copy;
}

/**
 * Архивирование (§2.6): ACTIVE → ARCHIVED, version + 1, updated_at.
 * Переход возможен только из ACTIVE; уже ARCHIVED — явная ошибка
 * перехода (идемпотентный no-op скрыл бы ошибку вызывающей стороны).
 */
export function archiveRecipe(recipe: Recipe, nowIso: string): Recipe {
  validateRecipe(recipe);
  assertContextTime(nowIso);
  if (recipe.deleted_at !== null) {
    throw new RecipeValidationError('RECIPE_ALREADY_DELETED', 'recipe удалён (tombstone); архивирование запрещено (§2.2)', {
      field: 'deleted_at',
    });
  }
  if (recipe.status !== 'ACTIVE') {
    throw new RecipeValidationError('RECIPE_INVALID_TRANSITION', 'архивирование возможно только из статуса ACTIVE (§2.6)', {
      field: 'status',
    });
  }
  const archived: Recipe = {
    ...recipe,
    ingredients: recipe.ingredients.map(copyIngredient),
    status: 'ARCHIVED',
    version: recipe.version + 1,
    updated_at: nowIso,
  };
  validateRecipe(archived);
  return archived;
}

/**
 * Восстановление (§2.6): ARCHIVED → ACTIVE, version + 1, updated_at.
 * Зеркально archiveRecipe: переход возможен только из ARCHIVED.
 * Проверка «нельзя начинать приготовление из ARCHIVED без восстановления»
 * (Р-8/RD-4) относится к будущему BrewSession и здесь не реализуются.
 */
export function restoreRecipe(recipe: Recipe, nowIso: string): Recipe {
  validateRecipe(recipe);
  assertContextTime(nowIso);
  if (recipe.deleted_at !== null) {
    throw new RecipeValidationError('RECIPE_ALREADY_DELETED', 'recipe удалён (tombstone); восстановление запрещено (§2.2)', {
      field: 'deleted_at',
    });
  }
  if (recipe.status !== 'ARCHIVED') {
    throw new RecipeValidationError('RECIPE_INVALID_TRANSITION', 'восстановление возможно только из статуса ARCHIVED (§2.6)', {
      field: 'status',
    });
  }
  const restored: Recipe = {
    ...recipe,
    ingredients: recipe.ingredients.map(copyIngredient),
    status: 'ACTIVE',
    version: recipe.version + 1,
    updated_at: nowIso,
  };
  validateRecipe(restored);
  return restored;
}

/**
 * Удаление — tombstone (§2.2, §2.6, Р-7): deleted_at = nowIso,
 * version + 1, updated_at = nowIso; status не изменяется. Физическое
 * удаление агрегата запрещено; повторное удаление уже удалённого —
 * явная ошибка.
 */
export function markRecipeDeleted(recipe: Recipe, nowIso: string): Recipe {
  validateRecipe(recipe);
  assertContextTime(nowIso);
  if (recipe.deleted_at !== null) {
    throw new RecipeValidationError('RECIPE_ALREADY_DELETED', 'recipe уже удалён (tombstone) (§2.2)', {
      field: 'deleted_at',
    });
  }
  const deleted: Recipe = {
    ...recipe,
    ingredients: recipe.ingredients.map(copyIngredient),
    deleted_at: nowIso,
    version: recipe.version + 1,
    updated_at: nowIso,
  };
  validateRecipe(deleted);
  return deleted;
}