/**
 * Жизненный цикл BrewSession (RB-BS1, утверждён 2026-12-25,
 * docs/domain/BREW_SESSION_PROPOSAL.md, D1–D3; план
 * /tmp/coffee-calendar-stage-brew-session-a.md §3).
 *
 * Чистые доменные функции: получают вход и возвращают НОВЫЕ объекты,
 * не мутируя вход. Время (`nowIso`) и идентификаторы внедряются
 * контекстом (образец recipe-lifecycle): домен не читает системные часы
 * и не генерирует случайные байты сам — repository передаёт
 * `new Date().toISOString()` и UUIDv7 из injected RandomSource.
 *
 * createBrewSession (B-1, B-3, B-6, B-11, B-13, D1):
 * - B-6: рецепт обязан быть ACTIVE и без tombstone;
 * - B-3: total_dose = dose_per_serving_g × servings_count (без ×1000),
 *   замораживается на создании; ручное исправление (input.total_dose,
 *   N-13/RB-BS1) перекрывает произведение и фиксируется как факт;
 * - снимок (D1) копирует атрибуты рецепта и состав; recipe_id снимка —
 *   без жёсткого FK (D2);
 * - B-13: method_code сессии равен method_code снимка (проверяется
 *   явно после построения);
 * - timestamps — UTC ISO-8601 (B-11).
 *
 * voidBrewSession (BREW_VOID, D1, B-7, B-8):
 * - новая строка brew_void; оригинальная сессия НЕ изменяется и остаётся
 *   в истории (B-8); op_id события ≠ op_id сессии (B-7);
 * - проверка «не более одного BREW_VOID на сессию» (B-8) — на уровне
 *   repository (UNIQUE-индекс + предварительная проверка в транзакции):
 *   чистая доменная функция не знает о содержимом хранилища.
 */

import { getBrewMethod } from '../recipe/method-catalog';
import type { Recipe, RecipeIngredient } from '../recipe/types';
import type {
  BrewSession,
  BrewSessionCreationContext,
  BrewSessionCreationResult,
  BrewVoid,
  BrewVoidContext,
  NewBrewSessionInput,
  NewBrewVoidInput,
  RecipeSnapshot,
  RecipeSnapshotIngredient,
} from './types';
import {
  BrewSessionValidationError,
  assertRecipeEligibleForBrew,
  assertSessionSnapshotConsistency,
  computeDefaultTotalDose,
  validateBrewSession,
  validateBrewSessionCreationContext,
  validateBrewVoid,
  validateBrewVoidContext,
  validateNewBrewSessionInput,
  validateNewBrewVoidInput,
  validateRecipeSnapshot,
} from './validation';

/** Копия ингредиента (новый объект, те же значения). */
function copyIngredient(ingredient: RecipeIngredient): RecipeIngredient {
  return { ...ingredient };
}

/** Копия массива ингредиентов (новый массив, новые объекты; D1 — снимок независим). */
function copyIngredients(ingredients: readonly RecipeIngredient[]): RecipeSnapshotIngredient[] {
  return ingredients.map(copyIngredient);
}

/** undefined → null (явное представление отсутствующего значения в хранилище). */
function toNullable<T>(value: T | undefined): T | null {
  return value === undefined ? null : value;
}

/**
 * Создание сессии заваривания + её неизменяемого снимка (B-1, D1).
 *
 * Возвращает { session, snapshot }; атомарность записи в хранилище —
 * ответственность repository (одна транзакция на сессию + снимок + состав).
 */
export function createBrewSession(
  recipe: Recipe,
  input: NewBrewSessionInput,
  context: BrewSessionCreationContext,
): BrewSessionCreationResult {
  // B-6: доступность рецепта проверяется первой — до любых вычислений.
  assertRecipeEligibleForBrew(recipe);

  validateNewBrewSessionInput(input);
  validateBrewSessionCreationContext(context);

  // recipe_id входа обязан соответствовать рецепту-источнику.
  if (input.recipe_id !== recipe.id) {
    throw new BrewSessionValidationError(
      'RECIPE_ID_INVALID',
      'input.recipe_id не соответствует рецепту-источнику',
      { field: 'recipe_id' },
    );
  }

  // B-3: суммарная масса. По умолчанию — произведение (без ×1000);
  // ручное исправление (N-13/RB-BS1) перекрывает произведение.
  const totalDose =
    input.total_dose !== undefined ? input.total_dose : computeDefaultTotalDose(recipe, input.servings_count);
  if (!Number.isSafeInteger(totalDose) || totalDose < 1) {
    throw new BrewSessionValidationError(
      'TOTAL_DOSE_INVALID',
      'total_dose: требуется целое ≥ 1 (B-3, UP-1)',
      { field: 'total_dose' },
    );
  }

  const method = getBrewMethod(recipe.method_code);
  if (method === undefined) {
    throw new BrewSessionValidationError(
      'METHOD_CODE_UNKNOWN',
      `method_code: неизвестный метод '${recipe.method_code}' (§2.5)`,
      { field: 'method_code' },
    );
  }

  const session: BrewSession = {
    id: context.sessionId,
    op_id: context.opId,
    recipe_id: recipe.id,
    method_code: recipe.method_code,
    servings_count: input.servings_count,
    total_dose: totalDose,
    occurred_at: input.occurred_at,
    created_at: context.nowIso,
    device_id: input.device_id,
    rating: toNullable(input.rating),
    notes: toNullable(input.notes),
    photo_ref: toNullable(input.photo_ref),
    actual_brew_time_s: toNullable(input.actual_brew_time_s),
    actual_yield_g: toNullable(input.actual_yield_g),
    // RD-B2/RB-FIN1: доменный create() не знает purchase-фактов партий —
    // calculated_cost замораживает BrewSessionRepository.create() в той же
    // транзакции, что и вставка сессии и строк расхода; здесь — null.
    calculated_cost: null,
  };

  // Снимок (D1): копия атрибутов рецепта + копия состава; method_display_name
  // фиксируется на момент снимка (N-4); recipe_id без жёсткого FK (D2).
  const snapshot: RecipeSnapshot = {
    id: context.snapshotId,
    brew_session_id: context.sessionId,
    recipe_id: recipe.id,
    recipe_version: recipe.version,
    name: recipe.name,
    method_code: recipe.method_code,
    method_display_name: method.displayName,
    dose_per_serving_g: recipe.dose_per_serving_g,
    water_ml: toNullable(recipe.water_ml),
    brew_time_s: toNullable(recipe.brew_time_s),
    water_temp_c: toNullable(recipe.water_temp_c),
    grind_size: toNullable(recipe.grind_size),
    method_params: recipe.method_params === undefined ? null : { ...recipe.method_params },
    description: toNullable(recipe.description),
    notes: toNullable(recipe.notes),
    created_at: context.nowIso,
    ingredients: copyIngredients(recipe.ingredients),
  };

  validateBrewSession(session);
  validateRecipeSnapshot(snapshot);
  // B-13/B-11: явная проверка согласованности (метод, рецепт, время).
  assertSessionSnapshotConsistency(session, snapshot);

  return { session, snapshot };
}

/**
 * Событие отмены BREW_VOID (D1): новая строка brew_void, оригинальная
 * сессия остаётся в истории (B-8). B-8 (не более одного BREW_VOID на
 * сессию) проверяет repository: UNIQUE-индекс + предварительная проверка
 * в той же транзакции.
 */
export function voidBrewSession(
  session: BrewSession,
  input: NewBrewVoidInput,
  context: BrewVoidContext,
): BrewVoid {
  // Отменяемая сессия обязана быть валидной агрегатной записью.
  validateBrewSession(session);
  validateNewBrewVoidInput(input);
  validateBrewVoidContext(context);

  // B-7: op_id события обязан отличаться от op_id сессии создания.
  if (context.opId === session.op_id) {
    throw new BrewSessionValidationError(
      'BREW_VOID_OP_ID_INVALID',
      'B-7: op_id события отмены совпадает с op_id сессии создания',
      { field: 'op_id' },
    );
  }

  const voidEvent: BrewVoid = {
    op_id: context.opId,
    correction_of: session.op_id,
    brew_session_id: session.id,
    occurred_at: input.occurred_at,
    device_id: input.device_id,
    reason: toNullable(input.reason),
  };

  validateBrewVoid(voidEvent);
  return voidEvent;
}