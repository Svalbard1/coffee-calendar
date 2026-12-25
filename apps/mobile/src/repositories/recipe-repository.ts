/**
 * Repository Layer для Recipe-агрегата (RB-1; Stage 4.1 §6.3 п.10–12).
 *
 * Единственный путь записи/чтения Recipe-таблиц для приложения:
 * - работает только через фасад `CoffeeCalendarDatabase` (raw connection
 *   не экспортируется и не используется напрямую);
 * - все данные передаются параметризованными запросами (`?`-bind),
 *   подстановка значений в текст SQL запрещена (§8);
 * - все мутации выполняются в одной транзакции `db.transaction()`
 *   (BEGIN IMMEDIATE ... COMMIT/ROLLBACK): создание, правка атрибутов
 *   и замена состава атомарны — при любой ошибке состояние БД остаётся
 *   прежним;
 * - чтение агрегата — один JOIN-запрос (атомарный снимок recipe +
 *   ингредиентов), группировка в JS;
 * - валидация на чтении и записи (§2.5, бриф): при чтении повреждённые
 *   данные диагностируются как METHOD_PARAMS_CORRUPT (режим чтения),
 *   при записи — как METHOD_PARAMS_INVALID.
 *
 * Жизненный цикл (§2.6) делегируется чистым доменным функциям
 * `src/domain/recipe/recipe-lifecycle.ts`; repository отвечает за
 * транзакционность, сериализацию (UUIDv7, время) и tombstone-фильтрацию.
 *
 * Методы и фильтры (назначение — в отчёте этапа):
 * - `create(input)` — создание: ACTIVE, version = 1, UTC timestamps;
 * - `getById(id, { includeDeleted })` — чтение одного рецепта;
 *   tombstone по умолчанию исключён (возвращает null);
 * - `list({ includeDeleted, status })` — список: по умолчанию только
 *   записи без tombstone (ACTIVE и ARCHIVED вместе); `status` сужает
 *   до ACTIVE или ARCHIVED; `includeDeleted: true` снимает tombstone-
 *   фильтр (служебное чтение, не «активные записи»);
 * - `update(id, changes)` — правка атрибутов и/или состава (одна
 *   транзакция, version + 1, updated_at); пустые изменения — no-op;
 * - `copy(id)` — копия: новый UUIDv7, version = 1, ACTIVE (§2.6);
 * - `archive(id)` / `restore(id)` — переходы статусов (§2.6);
 * - `delete(id)` — tombstone `deleted_at` (§2.2, Р-7): физическое
 *   удаление агрегата не выполняется, каскадов нет.
 *
 * Ошибки:
 * - `RecipeRepositoryError` — RECIPE_NOT_FOUND (агрегат отсутствует),
 *   RECIPE_ALREADY_DELETED (операция над tombstone);
 * - `RecipeValidationError` — нарушение доменных инвариантов (вход,
 *   переходы, повреждённые данные из хранилища).
 */
import { CoffeeCalendarDatabase } from '../db/database-layer';
import type { TransactionScope } from '../db/database-layer';
import type { SQLiteBindParams } from '../db/types';
import {
  applyRecipeUpdate,
  archiveRecipe,
  copyRecipe,
  createRecipe,
  markRecipeDeleted,
  restoreRecipe,
} from '../domain/recipe/recipe-lifecycle';
import type { RecipeUpdateChanges } from '../domain/recipe/recipe-lifecycle';
import { RecipeValidationError, validateRecipe } from '../domain/recipe/validation';
import type {
  IngredientType,
  IngredientUnit,
  NewRecipeInput,
  Recipe,
  RecipeIngredient,
  RecipeMethodParams,
  RecipeStatus,
} from '../domain/recipe/types';
import { generateUuidV7 } from '../domain/recipe/uuid';
import type { RandomSource } from '../domain/recipe/uuid';

/** Коды ошибок repository-слоя Recipe. */
export type RecipeRepositoryErrorCode = 'RECIPE_NOT_FOUND' | 'RECIPE_ALREADY_DELETED';

/** Ошибка repository-слоя Recipe (наличие/состояние агрегата, не валидация). */
export class RecipeRepositoryError extends Error {
  readonly code: RecipeRepositoryErrorCode;

  constructor(code: RecipeRepositoryErrorCode, message: string) {
    super(message);
    this.name = 'RecipeRepositoryError';
    this.code = code;
  }
}

/** Зависимости repository: фасад БД, источник случайных байт, часы. */
export interface RecipeRepositoryOptions {
  /** Фасад Database Layer (единое соединение, миграции, транзакции). */
  db: CoffeeCalendarDatabase;
  /** Источник случайных байт для UUIDv7 (в тестах — FakeCsprng). */
  randomSource: RandomSource;
  /** Часовая функция для created_at/updated_at/deleted_at; по умолчанию системные часы. */
  nowIso?: () => string;
}

/** Строка JOIN-запроса: атрибуты recipe + строка ингредиента (или NULL). */
interface RecipeRow {
  id: string;
  name: string;
  method_code: string;
  dose_per_serving_g: number;
  status: string;
  created_at: string;
  updated_at: string;
  version: number;
  description: string | null;
  default_servings: number | null;
  water_ml: number | null;
  brew_time_s: number | null;
  water_temp_c: number | null;
  grind_size: string | null;
  method_params: string | null;
  notes: string | null;
  deleted_at: string | null;
  position: number | null;
  ingredient_type: string | null;
  label: string | null;
  share_bps: number | null;
  quantity: number | null;
  unit: string | null;
}

const SELECT_AGGREGATE_SQL =
  'SELECT r.id, r.name, r.method_code, r.dose_per_serving_g, r.status, r.created_at, '
  + 'r.updated_at, r.version, r.description, r.default_servings, r.water_ml, r.brew_time_s, '
  + 'r.water_temp_c, r.grind_size, r.method_params, r.notes, r.deleted_at, '
  + 'i.position, i.ingredient_type, i.label, i.share_bps, i.quantity, i.unit '
  + 'FROM recipe r LEFT JOIN recipe_ingredient i ON i.recipe_id = r.id';

const INSERT_RECIPE_SQL =
  'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status, created_at, '
  + 'updated_at, version, description, default_servings, water_ml, brew_time_s, '
  + 'water_temp_c, grind_size, method_params, notes, deleted_at) '
  + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

const UPDATE_RECIPE_SQL =
  'UPDATE recipe SET name = ?, method_code = ?, dose_per_serving_g = ?, status = ?, '
  + 'updated_at = ?, version = ?, description = ?, default_servings = ?, water_ml = ?, '
  + 'brew_time_s = ?, water_temp_c = ?, grind_size = ?, method_params = ?, notes = ?, '
  + 'deleted_at = ? WHERE id = ?';

const DELETE_INGREDIENTS_SQL = 'DELETE FROM recipe_ingredient WHERE recipe_id = ?';

const INSERT_INGREDIENT_SQL =
  'INSERT INTO recipe_ingredient (recipe_id, position, ingredient_type, label, share_bps, '
  + 'quantity, unit) VALUES (?, ?, ?, ?, ?, ?, ?)';

/** undefined → null (bind-параметры SQLite не допускают undefined). */
function bind<T extends string | number>(value: T | undefined | null): string | number | null {
  return value === undefined ? null : value;
}

/** Параметры строки recipe для INSERT (17 значений). */
function recipeInsertParams(recipe: Recipe): SQLiteBindParams {
  return [
    recipe.id,
    recipe.name,
    recipe.method_code,
    recipe.dose_per_serving_g,
    recipe.status,
    recipe.created_at,
    recipe.updated_at,
    recipe.version,
    bind(recipe.description),
    bind(recipe.default_servings),
    bind(recipe.water_ml),
    bind(recipe.brew_time_s),
    bind(recipe.water_temp_c),
    bind(recipe.grind_size),
    recipe.method_params === undefined ? null : JSON.stringify(recipe.method_params),
    bind(recipe.notes),
    bind(recipe.deleted_at),
  ];
}

/** Параметры строки recipe для UPDATE (15 значений + id в конце). */
function recipeUpdateParams(recipe: Recipe): SQLiteBindParams {
  return [
    recipe.name,
    recipe.method_code,
    recipe.dose_per_serving_g,
    recipe.status,
    recipe.updated_at,
    recipe.version,
    bind(recipe.description),
    bind(recipe.default_servings),
    bind(recipe.water_ml),
    bind(recipe.brew_time_s),
    bind(recipe.water_temp_c),
    bind(recipe.grind_size),
    recipe.method_params === undefined ? null : JSON.stringify(recipe.method_params),
    bind(recipe.notes),
    bind(recipe.deleted_at),
    recipe.id,
  ];
}

/** Разбирает JSON method_params из хранилища; повреждённый JSON — ошибка чтения. */
function parseStoredMethodParams(raw: string | null): RecipeMethodParams | undefined {
  if (raw === null) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RecipeValidationError('METHOD_PARAMS_CORRUPT', 'method_params: хранилище содержит некорректный JSON (§2.5)', {
      field: 'method_params',
    });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RecipeValidationError('METHOD_PARAMS_CORRUPT', 'method_params: хранилище содержит не объект (§2.5)', {
      field: 'method_params',
    });
  }
  // Значения проверит validateRecipe (коррумпированный режим) по дескриптору метода.
  return parsed as RecipeMethodParams;
}

/** Собирает Recipe из строки JOIN-запроса (без ингредиентов). */
function rowToRecipe(row: RecipeRow): Recipe {
  const recipe: Recipe = {
    id: row.id,
    name: row.name,
    method_code: row.method_code,
    dose_per_serving_g: row.dose_per_serving_g,
    status: row.status as RecipeStatus,
    created_at: row.created_at,
    updated_at: row.updated_at,
    version: row.version,
    deleted_at: row.deleted_at,
    ingredients: [],
  };
  const description = row.description;
  if (description !== null) recipe.description = description;
  const defaultServings = row.default_servings;
  if (defaultServings !== null) recipe.default_servings = defaultServings;
  const waterMl = row.water_ml;
  if (waterMl !== null) recipe.water_ml = waterMl;
  const brewTimeS = row.brew_time_s;
  if (brewTimeS !== null) recipe.brew_time_s = brewTimeS;
  const waterTempC = row.water_temp_c;
  if (waterTempC !== null) recipe.water_temp_c = waterTempC;
  const grindSize = row.grind_size;
  if (grindSize !== null) recipe.grind_size = grindSize as Recipe['grind_size'];
  const methodParams = parseStoredMethodParams(row.method_params);
  if (methodParams !== undefined) recipe.method_params = methodParams;
  const notes = row.notes;
  if (notes !== null) recipe.notes = notes;
  return recipe;
}

/** Собирает ингредиент из строки JOIN-запроса. */
function rowToIngredient(row: RecipeRow): RecipeIngredient {
  const ingredient: RecipeIngredient = {
    ingredient_type: row.ingredient_type as IngredientType,
    position: row.position as number,
  };
  const label = row.label;
  if (label !== null) ingredient.label = label;
  const shareBps = row.share_bps;
  if (shareBps !== null) ingredient.share_bps = shareBps;
  const quantity = row.quantity;
  if (quantity !== null) ingredient.quantity = quantity;
  const unit = row.unit;
  if (unit !== null) ingredient.unit = unit as IngredientUnit;
  return ingredient;
}

/**
 * Группирует строки JOIN-запроса в агрегаты и валидирует каждый
 * (коррумпированный режим: method_params диагностируется как
 * METHOD_PARAMS_CORRUPT). Порядок групп — порядок первых строк SQL
 * (created_at, id, position).
 */
function hydrateAggregates(rows: RecipeRow[]): Recipe[] {
  const groups: Recipe[] = [];
  const indexById = new Map<string, number>();
  for (const row of rows) {
    let index = indexById.get(row.id);
    if (index === undefined) {
      index = groups.length;
      indexById.set(row.id, index);
      groups.push(rowToRecipe(row));
    }
    if (row.ingredient_type !== null) {
      groups[index].ingredients.push(rowToIngredient(row));
    }
  }
  for (const recipe of groups) {
    validateRecipe(recipe, { corruptMethodParams: true });
  }
  return groups;
}

/** Загружает агрегат по id в рамках активной транзакции (или null). */
async function loadRecipeInTransaction(scope: TransactionScope, id: string): Promise<Recipe | null> {
  const rows = await scope.getAllAsync<RecipeRow>(`${SELECT_AGGREGATE_SQL} WHERE r.id = ?`, [id]);
  const recipes = hydrateAggregates(rows);
  return recipes.length > 0 ? recipes[0] : null;
}

/** Вставляет агрегат recipe (одна строка). */
async function insertRecipe(scope: TransactionScope, recipe: Recipe): Promise<void> {
  await scope.runAsync(INSERT_RECIPE_SQL, recipeInsertParams(recipe));
}

/** Вставляет ингредиенты агрегата в порядке позиций. */
async function insertIngredients(scope: TransactionScope, recipe: Recipe): Promise<void> {
  for (const ingredient of recipe.ingredients) {
    await scope.runAsync(INSERT_INGREDIENT_SQL, [
      recipe.id,
      ingredient.position,
      ingredient.ingredient_type,
      bind(ingredient.label),
      bind(ingredient.share_bps),
      bind(ingredient.quantity),
      bind(ingredient.unit),
    ]);
  }
}

/** Repository для Recipe-агрегата (один фасад БД на инстанс). */
export class RecipeRepository {
  private readonly db: CoffeeCalendarDatabase;
  private readonly randomSource: RandomSource;
  private readonly nowIso: () => string;

  constructor(options: RecipeRepositoryOptions) {
    this.db = options.db;
    this.randomSource = options.randomSource;
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
  }

  /**
   * Создание рецепта (§2.6): валидация входа, UUIDv7 и timestamps —
   * до обращения к БД; запись recipe + ингредиентов — одна транзакция.
   */
  async create(input: NewRecipeInput): Promise<Recipe> {
    const recipe = createRecipe(input, {
      id: await generateUuidV7(this.randomSource),
      nowIso: this.nowIso(),
    });
    await this.db.transaction(async (scope) => {
      await insertRecipe(scope, recipe);
      await insertIngredients(scope, recipe);
    });
    return recipe;
  }

  /**
   * Чтение одного рецепта. Tombstone по умолчанию исключён (null);
   * `includeDeleted: true` возвращает и удалённый агрегат (служебно).
   */
  async getById(id: string, options: { includeDeleted?: boolean } = {}): Promise<Recipe | null> {
    const sql =
      options.includeDeleted === true
        ? `${SELECT_AGGREGATE_SQL} WHERE r.id = ?`
        : `${SELECT_AGGREGATE_SQL} WHERE r.id = ? AND r.deleted_at IS NULL`;
    const rows = await this.db.getAll<RecipeRow>(sql, [id]);
    const recipes = hydrateAggregates(rows);
    return recipes.length > 0 ? recipes[0] : null;
  }

  /**
   * Список рецептов. По умолчанию — только записи без tombstone
   * (ACTIVE и ARCHIVED вместе); `status` сужает выборку;
   * `includeDeleted: true` снимает tombstone-фильтр.
   * Порядок: created_at, id (детерминированный).
   */
  async list(options: { includeDeleted?: boolean; status?: RecipeStatus } = {}): Promise<Recipe[]> {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (options.includeDeleted !== true) {
      conditions.push('r.deleted_at IS NULL');
    }
    if (options.status !== undefined) {
      conditions.push('r.status = ?');
      params.push(options.status);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = await this.db.getAll<RecipeRow>(
      `${SELECT_AGGREGATE_SQL} ${where} ORDER BY r.created_at ASC, r.id ASC, i.position ASC`,
      params,
    );
    return hydrateAggregates(rows);
  }

  /**
   * Правка атрибутов и/или состава (§2.6): одна транзакция — чтение
   * текущего агрегата, доменный пересчёт (version + 1, updated_at),
   * UPDATE строки recipe и, при замене состава, полная замена строк
   * ингредиентов (DELETE + INSERT). Пустые изменения — no-op без записи.
   * При любой ошибке транзакция откатывается целиком.
   */
  async update(id: string, changes: RecipeUpdateChanges): Promise<Recipe> {
    return this.db.transaction(async (scope) => {
      const current = await loadRecipeInTransaction(scope, id);
      if (current === null) {
        throw new RecipeRepositoryError('RECIPE_NOT_FOUND', 'recipe не найден');
      }
      if (current.deleted_at !== null) {
        throw new RecipeRepositoryError('RECIPE_ALREADY_DELETED', 'recipe удалён (tombstone); изменение запрещено (§2.2)');
      }
      const hasAttributeChanges =
        changes.attributes !== undefined
        && Object.values(changes.attributes).some((value) => value !== undefined);
      const hasIngredientChanges = changes.ingredients !== undefined;
      if (!hasAttributeChanges && !hasIngredientChanges) {
        return current;
      }
      const updated = applyRecipeUpdate(current, changes, this.nowIso());
      await scope.runAsync(UPDATE_RECIPE_SQL, recipeUpdateParams(updated));
      if (hasIngredientChanges) {
        await scope.runAsync(DELETE_INGREDIENTS_SQL, [id]);
        await insertIngredients(scope, updated);
      }
      return updated;
    });
  }

  /**
   * Копирование (§2.6): новый UUIDv7, version = 1, ACTIVE, копия
   * атрибутов и ингредиентов; связь с исходником не сохраняется.
   * Запись — одна транзакция.
   */
  async copy(id: string): Promise<Recipe> {
    return this.db.transaction(async (scope) => {
      const source = await loadRecipeInTransaction(scope, id);
      if (source === null) {
        throw new RecipeRepositoryError('RECIPE_NOT_FOUND', 'recipe не найден');
      }
      if (source.deleted_at !== null) {
        throw new RecipeRepositoryError('RECIPE_ALREADY_DELETED', 'recipe удалён (tombstone); копирование запрещено (§2.2)');
      }
      const copy = copyRecipe(source, {
        id: await generateUuidV7(this.randomSource),
        nowIso: this.nowIso(),
      });
      await insertRecipe(scope, copy);
      await insertIngredients(scope, copy);
      return copy;
    });
  }

  /** Архивирование (§2.6): ACTIVE → ARCHIVED, version + 1, updated_at. */
  async archive(id: string): Promise<Recipe> {
    return this.db.transaction(async (scope) => {
      const current = await loadRecipeInTransaction(scope, id);
      if (current === null) {
        throw new RecipeRepositoryError('RECIPE_NOT_FOUND', 'recipe не найден');
      }
      if (current.deleted_at !== null) {
        throw new RecipeRepositoryError('RECIPE_ALREADY_DELETED', 'recipe удалён (tombstone); архивирование запрещено (§2.2)');
      }
      const archived = archiveRecipe(current, this.nowIso());
      await scope.runAsync(UPDATE_RECIPE_SQL, recipeUpdateParams(archived));
      return archived;
    });
  }

  /** Восстановление (§2.6): ARCHIVED → ACTIVE, version + 1, updated_at. */
  async restore(id: string): Promise<Recipe> {
    return this.db.transaction(async (scope) => {
      const current = await loadRecipeInTransaction(scope, id);
      if (current === null) {
        throw new RecipeRepositoryError('RECIPE_NOT_FOUND', 'recipe не найден');
      }
      if (current.deleted_at !== null) {
        throw new RecipeRepositoryError('RECIPE_ALREADY_DELETED', 'recipe удалён (tombstone); восстановление запрещено (§2.2)');
      }
      const restored = restoreRecipe(current, this.nowIso());
      await scope.runAsync(UPDATE_RECIPE_SQL, recipeUpdateParams(restored));
      return restored;
    });
  }

  /**
   * Удаление — tombstone (§2.2, Р-7): deleted_at = nowIso, version + 1,
   * updated_at = nowIso; физическое удаление строк не выполняется,
   * каскадного физического удаления нет. Возвращает агрегат с tombstone.
   */
  async delete(id: string): Promise<Recipe> {
    return this.db.transaction(async (scope) => {
      const current = await loadRecipeInTransaction(scope, id);
      if (current === null) {
        throw new RecipeRepositoryError('RECIPE_NOT_FOUND', 'recipe не найден');
      }
      if (current.deleted_at !== null) {
        throw new RecipeRepositoryError('RECIPE_ALREADY_DELETED', 'recipe уже удалён (tombstone) (§2.2)');
      }
      const deleted = markRecipeDeleted(current, this.nowIso());
      await scope.runAsync(UPDATE_RECIPE_SQL, recipeUpdateParams(deleted));
      return deleted;
    });
  }
}