/**
 * Валидация домена Recipe (§§2.3–2.6, 2.8; baseline RB-1).
 *
 * Чистые функции без DB/UI-зависимостей. Ошибки — `RecipeValidationError`
 * со стабильным кодом и безопасными деталями: в детали попадают имена полей
 * и числовые значения (позиции, доли, границы), но НЕ содержимое текстовых
 * полей пользователя (name/notes/label/description) — по тому же принципу
 * безопасной диагностики, что src/db/errors.ts (§8).
 *
 * Числовые правила (Р-5, Р-6, RD-B1, UP-1/UP-2): все количества — целые
 * в безопасном диапазоне JS number (`Number.isSafeInteger`; float, не-числа
 * и значения за пределами ±(2^53 − 1) отклоняются); масса — целые граммы;
 * температура — целые °C 0..100; границы: dose ≥ 1, water_ml ≥ 1,
 * brew_time_s ≥ 1, default_servings ≥ 1.
 */
import { getBrewMethod, isKnownMethodCode } from './method-catalog';
import {
  GrindSize,
  IngredientType,
  IngredientUnit,
  NewRecipeInput,
  Recipe,
  RecipeIngredient,
  RecipeMethodParams,
  RecipeStatus,
} from './types';

/** Стабильные коды ошибок валидации Recipe-домена. */
export type RecipeValidationErrorCode =
  | 'RECIPE_ID_INVALID'
  | 'RECIPE_NAME_EMPTY'
  | 'RECIPE_STATUS_INVALID'
  | 'RECIPE_VERSION_INVALID'
  | 'RECIPE_TIMESTAMP_INVALID'
  | 'METHOD_CODE_UNKNOWN'
  | 'DOSE_PER_SERVING_G_INVALID'
  | 'DEFAULT_SERVINGS_INVALID'
  | 'WATER_ML_INVALID'
  | 'BREW_TIME_S_INVALID'
  | 'WATER_TEMP_C_INVALID'
  | 'GRIND_SIZE_INVALID'
  | 'METHOD_PARAMS_INVALID'
  | 'METHOD_PARAMS_CORRUPT'
  | 'TEXT_FIELD_INVALID'
  | 'INGREDIENTS_EMPTY'
  | 'INGREDIENT_TYPE_INVALID'
  | 'INGREDIENT_POSITION_INVALID'
  | 'INGREDIENT_POSITION_DUPLICATE'
  | 'COFFEE_SHARE_REQUIRED'
  | 'COFFEE_SHARE_INVALID'
  | 'COFFEE_SHARE_SUM_INVALID'
  | 'COFFEE_QUANTITY_FORBIDDEN'
  | 'COFFEE_UNIT_FORBIDDEN'
  | 'INGREDIENT_QUANTITY_REQUIRED'
  | 'INGREDIENT_QUANTITY_INVALID'
  | 'INGREDIENT_UNIT_REQUIRED'
  | 'INGREDIENT_UNIT_INVALID'
  | 'INGREDIENT_SHARE_FORBIDDEN'
  | 'RECIPE_ALREADY_DELETED'
  | 'RECIPE_INVALID_TRANSITION';

/** Безопасные детали ошибки: только имена полей и числовые значения. */
export type RecipeValidationErrorDetails = Record<string, string | number | boolean | null>;

/** Ошибка валидации Recipe-домена. */
export class RecipeValidationError extends Error {
  readonly code: RecipeValidationErrorCode;

  readonly details: RecipeValidationErrorDetails;

  constructor(code: RecipeValidationErrorCode, message: string, details: RecipeValidationErrorDetails = {}) {
    super(message);
    this.name = 'RecipeValidationError';
    this.code = code;
    this.details = details;
  }
}

const GRIND_SIZES: readonly GrindSize[] = ['FINE', 'MEDIUM_FINE', 'MEDIUM', 'MEDIUM_COARSE', 'COARSE'];
const INGREDIENT_TYPES: readonly IngredientType[] = ['COFFEE', 'MILK', 'OTHER'];
const INGREDIENT_UNITS: readonly IngredientUnit[] = ['G', 'ML'];
const RECIPE_STATUSES: readonly RecipeStatus[] = ['ACTIVE', 'ARCHIVED'];

/** ISO-8601 UTC datetime с суффиксом 'Z' (millisecond или second precision). */
const UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** UUIDv7: формат UUID + version nibble '7' (13-й hex-символ). */
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Проверка «значение — целое число» в безопасном диапазоне JS number:
 * float, NaN, Infinity, строки — нет; значения за пределами
 * ±(2^53 − 1) (`Number.MAX_SAFE_INTEGER`) — тоже нет: такие числа не
 * representable точно и при bind к SQLite теряют точность.
 */
function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

/**
 * Проверяет UTC ISO-8601 строку: формат с 'Z' и корректная календарная
 * дата. `Date.parse` нормализует невозможные даты (2026-02-31 → 2026-03-03)
 * и возвращает finite-значение, поэтому Y/M/D компоненты сверяются
 * round-trip через Date (UTC-компоненты разобранной метки).
 */
export function isUtcIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !UTC_ISO_RE.test(value)) {
    return false;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    return false;
  }
  const check = new Date(parsed);
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() + 1 === month &&
    check.getUTCDate() === day
  );
}

/** Обязательное целое ≥ min. */
function assertIntegerMin(
  value: unknown,
  min: number,
  field: string,
  code: RecipeValidationErrorCode,
): number {
  if (!isInteger(value)) {
    throw new RecipeValidationError(code, `${field}: требуется целое число`, { field });
  }
  if (value < min) {
    throw new RecipeValidationError(code, `${field}: значение должно быть ≥ ${min}`, {
      field,
      min,
    });
  }
  return value;
}

/** Необязательное поле: если задано (не undefined/null) — проверяется. */
function optionalField<T>(
  value: T | undefined | null,
  check: (v: T) => void,
): void {
  if (value !== undefined && value !== null) {
    check(value);
  }
}

/** Необязательное целое ≥ min (null/undefined — отсутствие поля). */
function assertOptionalIntegerMin(
  value: unknown,
  min: number,
  field: string,
  code: RecipeValidationErrorCode,
): void {
  if (value !== undefined && value !== null) {
    assertIntegerMin(value, min, field, code);
  }
}

/** Строковое поле: если задано — строка; при nonEmpty — непустая после trim. */
function assertTextField(value: unknown, field: string, nonEmpty: boolean): void {
  if (typeof value !== 'string') {
    throw new RecipeValidationError('TEXT_FIELD_INVALID', `${field}: требуется строка`, { field });
  }
  if (nonEmpty && value.trim().length === 0) {
    throw new RecipeValidationError('TEXT_FIELD_INVALID', `${field}: строка пуста`, { field });
  }
}

/** name: строка, непустая после trim (§2.3). */
function assertRecipeName(value: unknown): void {
  if (typeof value !== 'string') {
    throw new RecipeValidationError('RECIPE_NAME_EMPTY', 'name: требуется строка (§2.3)', { field: 'name' });
  }
  if (value.trim().length === 0) {
    throw new RecipeValidationError('RECIPE_NAME_EMPTY', 'name: строка пуста (§2.3)', { field: 'name' });
  }
}

/**
 * Валидирует `method_params` по дескриптору метода (§2.5).
 *
 * - метод должен быть из закрытого каталога (проверяется отдельно и здесь);
 * - params: undefined/null — отсутствие (допустимо всегда);
 * - иначе — plain object; каждый ключ должен присутствовать в дескрипторе
 *   метода (у не-эспрессо методов дескриптор пуст: любой ключ отклоняется);
 * - значение — целое в границах дескриптора [min, max];
 * - обязательные дескриптором ключи должны присутствовать (в MVP все
 *   дескрипторы опциональны; правило реализовано на будущее).
 *
 * `corrupt` отличает «данные из хранилища не разобраны» (METHOD_PARAMS_CORRUPT)
 * от «значения вне границ» (METHOD_PARAMS_INVALID) — чтение и запись
 * валидируют одинаково, но диагностика различает источник проблемы.
 */
export function validateMethodParams(
  methodCode: string,
  params: RecipeMethodParams | undefined | null,
  options: { corrupt?: boolean } = {},
): void {
  const method = getBrewMethod(methodCode);
  if (method === undefined) {
    throw new RecipeValidationError('METHOD_CODE_UNKNOWN', `method_code: неизвестный метод '${methodCode}'`, {
      field: 'method_code',
    });
  }
  if (params === undefined || params === null) {
    return;
  }
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new RecipeValidationError('METHOD_PARAMS_INVALID', 'method_params: требуется объект', {
      field: 'method_params',
    });
  }

  const descriptor = method.params;
  // Ключи дескриптора — данные записи каталога (§2.5, Р-14): тип
  // RecipeMethodParams не привязан к конкретным ключам, поэтому
  // descriptorKeys — обыч string[].
  const descriptorKeys = Object.keys(descriptor);

  // Незнакомые ключи отклоняются: у метода без дескрипторов любой ключ
  // незнаком (не-эспрессо методы не имеют дополнительных параметров, §2.5).
  for (const key of Object.keys(params)) {
    if (!Object.prototype.hasOwnProperty.call(descriptor, key)) {
      throw new RecipeValidationError(
        options.corrupt === true ? 'METHOD_PARAMS_CORRUPT' : 'METHOD_PARAMS_INVALID',
        `method_params.${key}: параметр не описан дескриптором метода '${methodCode}'`,
        { field: 'method_params', key },
      );
    }
  }

  for (const key of descriptorKeys) {
    const rule = descriptor[key];
    if (rule === undefined) {
      // Defensive: Partial<Record<…>> — ключ описан в descriptorKeys, но
      // значение может отсутствовать; пропуск не меняет семантику валидации.
      continue;
    }
    // Значение трактуется как unknown: данные могут прийти из JSON-строки
    // хранилища или от вызывающего кода; проверка — по дескриптору метода.
    const value: unknown = params[key];
    const present = value !== undefined && value !== null;
    if (!present) {
      if (rule.required) {
        throw new RecipeValidationError(
          options.corrupt === true ? 'METHOD_PARAMS_CORRUPT' : 'METHOD_PARAMS_INVALID',
          `method_params.${key}: параметр обязателен`,
          { field: 'method_params', key },
        );
      }
      continue;
    }
    if (!isInteger(value)) {
      throw new RecipeValidationError(
        options.corrupt === true ? 'METHOD_PARAMS_CORRUPT' : 'METHOD_PARAMS_INVALID',
        `method_params.${key}: требуется целое число (${rule.unit})`,
        { field: 'method_params', key },
      );
    }
    if (value < rule.min || value > rule.max) {
      throw new RecipeValidationError(
        options.corrupt === true ? 'METHOD_PARAMS_CORRUPT' : 'METHOD_PARAMS_INVALID',
        `method_params.${key}: значение вне границ ${rule.min}..${rule.max} (${rule.unit})`,
        { field: 'method_params', key, min: rule.min, max: rule.max, value },
      );
    }
  }
}

/**
 * Валидирует один компонент состава (§2.4, Р-3/Р-4).
 *
 * COFFEE: share_bps обязателен (целое ≥ 1); quantity и unit ЗАПРЕЩЕНЫ
 * (граммы выводятся из dose_per_serving_g × share_bps / 10000 — Р-4;
 * единственный источник правды о дозе — dose_per_serving_g).
 * MILK/OTHER: quantity обязателен (целое ≥ 1) и unit обязателен (G | ML);
 * share_bps запрещён (доля осмысленна только для кофейных компонентов).
 * label — необязательная строка (подсказка, не ссылка на партию, Р-10).
 */
export function validateIngredient(ingredient: RecipeIngredient): void {
  if (ingredient === null || typeof ingredient !== 'object') {
    throw new RecipeValidationError('INGREDIENT_TYPE_INVALID', 'ingredient: требуется объект', {});
  }
  const type = ingredient.ingredient_type;
  if (!INGREDIENT_TYPES.includes(type)) {
    throw new RecipeValidationError('INGREDIENT_TYPE_INVALID', `ingredient_type: недопустимое значение '${String(type)}'`, {
      field: 'ingredient_type',
    });
  }

  // position: целое ≥ 1 (уникальность проверяется на уровне состава).
  if (!isInteger(ingredient.position) || ingredient.position < 1) {
    throw new RecipeValidationError('INGREDIENT_POSITION_INVALID', 'position: требуется целое ≥ 1', {
      field: 'position',
    });
  }

  optionalField(ingredient.label, (value) => {
    if (typeof value !== 'string') {
      throw new RecipeValidationError('TEXT_FIELD_INVALID', 'label: требуется строка', { field: 'label' });
    }
  });

  if (type === 'COFFEE') {
    if (ingredient.quantity !== undefined && ingredient.quantity !== null) {
      throw new RecipeValidationError('COFFEE_QUANTITY_FORBIDDEN', 'COFFEE: quantity не хранится (Р-4)', {
        field: 'quantity',
      });
    }
    if (ingredient.unit !== undefined && ingredient.unit !== null) {
      throw new RecipeValidationError('COFFEE_UNIT_FORBIDDEN', 'COFFEE: unit не хранится (Р-4)', {
        field: 'unit',
      });
    }
    if (ingredient.share_bps === undefined || ingredient.share_bps === null) {
      throw new RecipeValidationError('COFFEE_SHARE_REQUIRED', 'COFFEE: share_bps обязателен (§2.4)', {
        field: 'share_bps',
      });
    }
    if (!isInteger(ingredient.share_bps) || ingredient.share_bps < 1) {
      throw new RecipeValidationError('COFFEE_SHARE_INVALID', 'COFFEE: share_bps должен быть целым ≥ 1', {
        field: 'share_bps',
      });
    }
    return;
  }

  // MILK / OTHER
  if (ingredient.share_bps !== undefined && ingredient.share_bps !== null) {
    throw new RecipeValidationError('INGREDIENT_SHARE_FORBIDDEN', `${type}: share_bps запрещён (§2.4)`, {
      field: 'share_bps',
    });
  }
  if (ingredient.quantity === undefined || ingredient.quantity === null) {
    throw new RecipeValidationError('INGREDIENT_QUANTITY_REQUIRED', `${type}: quantity обязателен (§2.4)`, {
      field: 'quantity',
    });
  }
  if (!isInteger(ingredient.quantity) || ingredient.quantity < 1) {
    throw new RecipeValidationError('INGREDIENT_QUANTITY_INVALID', `${type}: quantity должен быть целым ≥ 1`, {
      field: 'quantity',
    });
  }
  if (ingredient.unit === undefined || ingredient.unit === null) {
    throw new RecipeValidationError('INGREDIENT_UNIT_REQUIRED', `${type}: unit обязателен (G | ML) (§2.4)`, {
      field: 'unit',
    });
  }
  if (!INGREDIENT_UNITS.includes(ingredient.unit)) {
    throw new RecipeValidationError('INGREDIENT_UNIT_INVALID', `${type}: unit должен быть G или ML`, {
      field: 'unit',
    });
  }
}

/**
 * Валидирует состав рецепта целиком (§2.4, Р-2/Р-3/Р-9):
 * - ≥ 1 компонент (и, следовательно, ≥ 1 COFFEE — Р-2);
 * - позиции: целые ≥ 1, уникальные в рецепте;
 * - Σ share_bps COFFEE-компонентов = ровно 10000 (единственный COFFEE →
 *   10000; это не отдельный кейс, а частный случай одного правила).
 *
 * Распределение дозы по компонентам (Р-13) здесь НЕ выполняется: оно
 * относится к BrewSession и вне этого среза.
 */
export function validateIngredients(ingredients: RecipeIngredient[]): void {
  if (!Array.isArray(ingredients) || ingredients.length === 0) {
    throw new RecipeValidationError('INGREDIENTS_EMPTY', 'состав: требуется ≥ 1 компонент (§2.4, Р-2)', {});
  }

  const seenPositions = new Set<number>();
  let coffeeCount = 0;
  let coffeeShareSum = 0;

  for (const ingredient of ingredients) {
    validateIngredient(ingredient);
    if (seenPositions.has(ingredient.position)) {
      throw new RecipeValidationError('INGREDIENT_POSITION_DUPLICATE', `position ${ingredient.position}: дубликат в составе`, {
        field: 'position',
        position: ingredient.position,
      });
    }
    seenPositions.add(ingredient.position);
    if (ingredient.ingredient_type === 'COFFEE') {
      coffeeCount += 1;
      coffeeShareSum += ingredient.share_bps as number;
    }
  }

  if (coffeeCount === 0) {
    throw new RecipeValidationError('INGREDIENTS_EMPTY', 'состав: требуется ≥ 1 COFFEE-компонент (Р-2)', {});
  }
  if (coffeeShareSum !== 10000) {
    throw new RecipeValidationError('COFFEE_SHARE_SUM_INVALID', `Σ share_bps COFFEE-компонентов = ${coffeeShareSum}, требуется ровно 10000 (Р-3)`, {
      field: 'share_bps',
      sum: coffeeShareSum,
      expected: 10000,
    });
  }
}

/** Общие атрибуты Recipe (без id/version/timestamps/status — они отдельными правилами). */
function validateRecipeAttributes(
  input: {
    name: string;
    method_code: string;
    dose_per_serving_g: number;
    description?: string;
    default_servings?: number;
    water_ml?: number;
    brew_time_s?: number;
    water_temp_c?: number;
    grind_size?: GrindSize;
    method_params?: RecipeMethodParams;
    notes?: string;
  },
  options: { corruptMethodParams?: boolean } = {},
): void {
  assertRecipeName(input.name);

  if (!isKnownMethodCode(input.method_code)) {
    throw new RecipeValidationError('METHOD_CODE_UNKNOWN', `method_code: '${String(input.method_code)}' отсутствует в каталоге (§2.5, RD-1)`, {
      field: 'method_code',
    });
  }

  assertIntegerMin(input.dose_per_serving_g, 1, 'dose_per_serving_g', 'DOSE_PER_SERVING_G_INVALID');

  optionalField(input.description, (value) => assertTextField(value, 'description', false));
  optionalField(input.notes, (value) => assertTextField(value, 'notes', false));
  assertOptionalIntegerMin(input.default_servings, 1, 'default_servings', 'DEFAULT_SERVINGS_INVALID');
  assertOptionalIntegerMin(input.water_ml, 1, 'water_ml', 'WATER_ML_INVALID');
  assertOptionalIntegerMin(input.brew_time_s, 1, 'brew_time_s', 'BREW_TIME_S_INVALID');

  if (input.water_temp_c !== undefined && input.water_temp_c !== null) {
    if (!isInteger(input.water_temp_c)) {
      throw new RecipeValidationError('WATER_TEMP_C_INVALID', 'water_temp_c: требуется целое число (°C)', {
        field: 'water_temp_c',
      });
    }
    if (input.water_temp_c < 0 || input.water_temp_c > 100) {
      throw new RecipeValidationError('WATER_TEMP_C_INVALID', 'water_temp_c: диапазон 0..100 °C (UP-2, Р-6)', {
        field: 'water_temp_c',
        min: 0,
        max: 100,
      });
    }
  }

  if (input.grind_size !== undefined && input.grind_size !== null) {
    if (!GRIND_SIZES.includes(input.grind_size)) {
      throw new RecipeValidationError('GRIND_SIZE_INVALID', `grind_size: недопустимое значение '${String(input.grind_size)}'`, {
        field: 'grind_size',
      });
    }
  }

  validateMethodParams(input.method_code, input.method_params, {
    corrupt: options.corruptMethodParams === true,
  });
}

/**
 * Валидирует вход создания рецепта (§2.3–2.6): атрибуты + состав.
 * id/version/status/timestamps задаёт слой создания (доменная функция
 * `createRecipe`), здесь они не проверяются.
 */
export function validateNewRecipeInput(input: NewRecipeInput): void {
  if (input === null || typeof input !== 'object') {
    throw new RecipeValidationError('TEXT_FIELD_INVALID', 'recipe: требуется объект', {});
  }
  validateRecipeAttributes(input);
  validateIngredients(input.ingredients);
}

/**
 * Валидирует агрегат Recipe целиком (§2.3, §2.8): используется доменными
 * функциями жизненного цикла и репозиторием при чтении из хранилища
 * (защита от повреждённых данных; «валидация на чтении и записи», бриф).
 *
 * `corruptMethodParams: true` — режим чтения из хранилища: ошибки
 * method_params диагностируются как METHOD_PARAMS_CORRUPT (данные не
 * соответствуют дескриптору метода), а не METHOD_PARAMS_INVALID.
 */
export function validateRecipe(recipe: Recipe, options: { corruptMethodParams?: boolean } = {}): void {
  if (recipe === null || typeof recipe !== 'object') {
    throw new RecipeValidationError('RECIPE_ID_INVALID', 'recipe: требуется объект', {});
  }

  if (typeof recipe.id !== 'string' || !UUID_V7_RE.test(recipe.id)) {
    throw new RecipeValidationError('RECIPE_ID_INVALID', 'id: требуется UUIDv7 (§2.3)', { field: 'id' });
  }

  if (!isInteger(recipe.version) || recipe.version < 1) {
    throw new RecipeValidationError('RECIPE_VERSION_INVALID', 'version: требуется целое ≥ 1 (§2.2)', {
      field: 'version',
    });
  }

  if (!RECIPE_STATUSES.includes(recipe.status)) {
    throw new RecipeValidationError('RECIPE_STATUS_INVALID', `status: недопустимое значение '${String(recipe.status)}' (§2.6)`, {
      field: 'status',
    });
  }

  if (!isUtcIsoTimestamp(recipe.created_at)) {
    throw new RecipeValidationError('RECIPE_TIMESTAMP_INVALID', 'created_at: требуется UTC ISO-8601 (P-6/И-14)', {
      field: 'created_at',
    });
  }
  if (!isUtcIsoTimestamp(recipe.updated_at)) {
    throw new RecipeValidationError('RECIPE_TIMESTAMP_INVALID', 'updated_at: требуется UTC ISO-8601 (P-6/И-14)', {
      field: 'updated_at',
    });
  }
  if (recipe.deleted_at !== null && recipe.deleted_at !== undefined) {
    if (!isUtcIsoTimestamp(recipe.deleted_at)) {
      throw new RecipeValidationError('RECIPE_TIMESTAMP_INVALID', 'deleted_at: требуется UTC ISO-8601 или null (§2.6)', {
        field: 'deleted_at',
      });
    }
  }

  validateRecipeAttributes(recipe, options);
  validateIngredients(recipe.ingredients);
}