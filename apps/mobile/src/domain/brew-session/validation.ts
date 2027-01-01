/**
 * Валидация домена BrewSession (RB-BS1, утверждён 2026-12-25,
 * docs/domain/BREW_SESSION_PROPOSAL.md, D1–D3; план
 * /tmp/coffee-calendar-stage-brew-session-a.md §3).
 *
 * Правила:
 * - id/op_id/snapshot-идентификаторы — UUIDv7 (N-9); device_id — UUID
 *   (формат версии не ограничен: устройство не генерирует UUIDv7);
 * - equipment_ids (RB-EQ3) — массив UUIDv7 (N-9) без дублей; пустой или
 *   отсутствующий — «без оборудования» (EQ-3); существование/активность
 *   equipment проверяет repository-слой (EQ-6);
 * - timestamps — UTC ISO-8601 с 'Z' и корректной календарной датой (B-11);
 * - массы — целые граммы >= 1 (UP-1, B-3); температура — целые °C 0..100
 *   (UP-1); рейтинг/фактические значения — целые >= 1 или null;
 * - метод — из закрытого каталога (§2.5); B-13: method_code сессии равен
 *   method_code снимка;
 * - B-6: сессия создаётся только для ACTIVE-рецепта без tombstone;
 * - состав снимка валидируется теми же правилами, что и состав Recipe
 *   (validateIngredients из recipe-домена), ошибки мапятся в
 *   BrewSessionValidationError (SNAPSHOT_INGREDIENT_INVALID) с сохранением
 *   исходного кода в details.
 *
 * Ошибки — BrewSessionValidationError с кодом и безопасными details
 * (только имена полей и числовые значения), образцом RecipeValidationError.
 */

import {
  isUtcIsoTimestamp,
  validateIngredients,
  validateMethodParams,
  RecipeValidationError,
} from '../recipe/validation';
import type { Recipe } from '../recipe/types';
import { getBrewMethod } from '../recipe/method-catalog';
import { isUuidFormat } from '../recipe/uuid';
import type {
  BrewSession,
  BrewSessionView,
  BrewSessionCreationContext,
  BrewVoid,
  BrewVoidContext,
  NewBrewSessionInput,
  NewBrewVoidInput,
  RecipeSnapshot,
  RecipeSnapshotIngredient,
} from './types';

/** Коды ошибок валидации BrewSession-домена. */
export type BrewSessionValidationErrorCode =
  // Идентификаторы и поля сессии
  | 'BREW_SESSION_ID_INVALID'
  | 'OP_ID_INVALID'
  | 'RECIPE_ID_INVALID'
  | 'DEVICE_ID_INVALID'
  | 'EQUIPMENT_IDS_INVALID'
  | 'EQUIPMENT_IDS_DUPLICATE'
  | 'LOT_ALLOCATIONS_INVALID'
  | 'SERVINGS_COUNT_INVALID'
  | 'TOTAL_DOSE_INVALID'
  | 'RATING_INVALID'
  | 'ACTUAL_BREW_TIME_S_INVALID'
  | 'ACTUAL_YIELD_G_INVALID'
  | 'CALCULATED_COST_INVALID'
  | 'TEXT_FIELD_INVALID'
  | 'TIMESTAMP_INVALID'
  | 'METHOD_CODE_UNKNOWN'
  | 'METHOD_CODE_MISMATCH'
  // Доступность рецепта (B-6)
  | 'RECIPE_DELETED'
  | 'RECIPE_NOT_ACTIVE'
  // Снимок (D1)
  | 'SNAPSHOT_ID_INVALID'
  | 'SNAPSHOT_BREW_SESSION_ID_INVALID'
  | 'RECIPE_VERSION_INVALID'
  | 'SNAPSHOT_NAME_EMPTY'
  | 'SNAPSHOT_METHOD_DISPLAY_NAME_EMPTY'
  | 'DOSE_PER_SERVING_G_INVALID'
  | 'WATER_ML_INVALID'
  | 'BREW_TIME_S_INVALID'
  | 'WATER_TEMP_C_INVALID'
  | 'GRIND_SIZE_INVALID'
  | 'METHOD_PARAMS_INVALID'
  | 'METHOD_PARAMS_CORRUPT'
  | 'SNAPSHOT_INGREDIENT_INVALID'
  | 'SNAPSHOT_CREATED_AT_MISMATCH'
  // Отмена (BREW_VOID)
  | 'BREW_VOID_OP_ID_INVALID'
  | 'CORRECTION_OF_INVALID'
  | 'BREW_VOID_BREW_SESSION_ID_INVALID'
  | 'BREW_VOID_TIMESTAMP_INVALID'
  | 'BREW_VOID_DEVICE_ID_INVALID';

/** Безопасные детали ошибки: только имена полей и числовые значения. */
export type BrewSessionValidationErrorDetails = Record<string, string | number | boolean | null>;

/** Ошибка валидации BrewSession-домена. */
export class BrewSessionValidationError extends Error {
  readonly code: BrewSessionValidationErrorCode;

  readonly details: BrewSessionValidationErrorDetails;

  constructor(
    code: BrewSessionValidationErrorCode,
    message: string,
    details: BrewSessionValidationErrorDetails = {},
  ) {
    super(message);
    this.name = 'BrewSessionValidationError';
    this.code = code;
    this.details = details;
  }
}

/**
 * UUIDv7: формат UUID + version nibble '7' (13-й hex-символ).
 * Протокольная константа; совпадает с UUID_V7_RE recipe-домена
 * (не экспортируется оттуда — дублирование осознанно, чтобы не
 * менять публичный контракт recipe-модуля).
 */
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const GRIND_SIZES: readonly string[] = ['FINE', 'MEDIUM_FINE', 'MEDIUM', 'MEDIUM_COARSE', 'COARSE'];

/**
 * Проверка «значение — целое число» в безопасном диапазоне JS number
 * (float, NaN, Infinity, строки, значения вне ±(2^53−1) — нет).
 * Семантика идентична приватному isInteger recipe-валидации.
 */
function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

/** UUIDv7-идентификатор или ошибка. */
function assertUuidV7(value: unknown, code: BrewSessionValidationErrorCode, field: string): void {
  if (typeof value !== 'string' || !UUID_V7_RE.test(value)) {
    throw new BrewSessionValidationError(code, `${field}: требуется UUIDv7 (N-9)`, { field });
  }
}

/** Целое >= min или ошибка. */
function assertIntegerAtLeast(
  value: unknown,
  min: number,
  code: BrewSessionValidationErrorCode,
  field: string,
): void {
  if (!isInteger(value) || value < min) {
    throw new BrewSessionValidationError(
      code,
      `${field}: требуется целое ≥ ${min} (UP-1)`,
      { field },
    );
  }
}

/** Опциональное целое >= min (null/undefined — допустимо) или ошибка. */
function assertOptionalIntegerAtLeast(
  value: unknown,
  min: number,
  code: BrewSessionValidationErrorCode,
  field: string,
): void {
  if (value === null || value === undefined) {
    return;
  }
  assertIntegerAtLeast(value, min, code, field);
}

/** Текст (произвольная Unicode-строка, R1) или null/undefined. */
function assertOptionalText(
  value: unknown,
  code: BrewSessionValidationErrorCode,
  field: string,
): void {
  if (value === null || value === undefined) {
    return;
  }
  if (typeof value !== 'string') {
    throw new BrewSessionValidationError(code, `${field}: требуется строка или null (R1)`, { field });
  }
}

/**
 * B-6: сессия создаётся только для активного рецепта без tombstone.
 * Удалённый рецепт (deleted_at != null) — RECIPE_DELETED;
 * ARCHIVED/не-ACTIVE — RECIPE_NOT_ACTIVE.
 */
export function assertRecipeEligibleForBrew(recipe: Recipe): void {
  if (recipe === null || typeof recipe !== 'object') {
    throw new BrewSessionValidationError('RECIPE_ID_INVALID', 'recipe: требуется объект', {});
  }
  if (recipe.deleted_at !== null && recipe.deleted_at !== undefined) {
    throw new BrewSessionValidationError(
      'RECIPE_DELETED',
      'рецепт удалён (tombstone): создание сессии запрещено (B-6)',
      { field: 'recipe_id' },
    );
  }
  if (recipe.status !== 'ACTIVE') {
    throw new BrewSessionValidationError(
      'RECIPE_NOT_ACTIVE',
      `рецепт не ACTIVE (status='${String(recipe.status)}'): создание сессии запрещено (B-6)`,
      { field: 'status' },
    );
  }
}

/**
 * B-3: суммарная масса по умолчанию = dose_per_serving_g × servings_count
 * (без множителя ×1000; UP-1: целые граммы). Ручное исправление
 * (NewBrewSessionInput.total_dose) перекрывает произведение.
 */
export function computeDefaultTotalDose(recipe: Recipe, servingsCount: number): number {
  return recipe.dose_per_serving_g * servingsCount;
}

/** Валидирует вход создания сессии (без id/op_id/created_at — их задаёт контекст). */
export function validateNewBrewSessionInput(input: NewBrewSessionInput): void {
  if (input === null || typeof input !== 'object') {
    throw new BrewSessionValidationError('TEXT_FIELD_INVALID', 'brew session: требуется объект', {});
  }

  if (typeof input.recipe_id !== 'string' || !UUID_V7_RE.test(input.recipe_id)) {
    throw new BrewSessionValidationError('RECIPE_ID_INVALID', 'recipe_id: требуется UUIDv7 (N-9)', {
      field: 'recipe_id',
    });
  }
  if (typeof input.device_id !== 'string' || !isUuidFormat(input.device_id)) {
    throw new BrewSessionValidationError('DEVICE_ID_INVALID', 'device_id: требуется UUID (B-11)', {
      field: 'device_id',
    });
  }

  assertIntegerAtLeast(input.servings_count, 1, 'SERVINGS_COUNT_INVALID', 'servings_count');

  if (!isUtcIsoTimestamp(input.occurred_at)) {
    throw new BrewSessionValidationError(
      'TIMESTAMP_INVALID',
      'occurred_at: требуется UTC ISO-8601 (B-11)',
      { field: 'occurred_at' },
    );
  }

  assertOptionalIntegerAtLeast(input.rating, 1, 'RATING_INVALID', 'rating');
  assertOptionalIntegerAtLeast(input.actual_brew_time_s, 1, 'ACTUAL_BREW_TIME_S_INVALID', 'actual_brew_time_s');
  assertOptionalIntegerAtLeast(input.actual_yield_g, 1, 'ACTUAL_YIELD_G_INVALID', 'actual_yield_g');

  // Ручное исправление массы (N-13/RB-BS1): если задано — целые граммы >= 1.
  if (input.total_dose !== undefined) {
    assertIntegerAtLeast(input.total_dose, 1, 'TOTAL_DOSE_INVALID', 'total_dose');
  }

  // RB-EQ3: оборудование сессии (0..N). Пустой массив/undefined — «без
  // оборудования» (EQ-3/§9.1 шаг 6). Формат каждого элемента — UUIDv7
  // (N-9; equipment.id клиентский UUIDv7, как recipe_id), дубли
  // запрещены. Существование и активность equipment проверяет
  // repository-слой (EQ-6), здесь — только формат и уникальность.
  if (input.equipment_ids !== undefined) {
    const seenEquipmentIds = new Set<string>();
    for (const equipmentId of input.equipment_ids) {
      if (typeof equipmentId !== 'string' || !UUID_V7_RE.test(equipmentId)) {
        throw new BrewSessionValidationError(
          'EQUIPMENT_IDS_INVALID',
          'equipment_ids: требуется UUIDv7 (N-9) для каждого элемента',
          { field: 'equipment_ids' },
        );
      }
      if (seenEquipmentIds.has(equipmentId)) {
        throw new BrewSessionValidationError(
          'EQUIPMENT_IDS_DUPLICATE',
          `equipment_ids: дубликат идентификатора equipment '${equipmentId}'`,
          { field: 'equipment_ids' },
        );
      }
      seenEquipmentIds.add(equipmentId);
    }
  }

  // RB-CONS1: lot_allocations — обязательный массив (рецепт всегда имеет
  // ≥ 1 COFFEE-компонент, Р-2/Р-3; §1.4.2: запись чашки без выбранной
  // партии невозможна). Здесь — только структурная проверка (позиция
  // целая ≥ 1, lot_id UUIDv7, отсутствие дублей позиций); соответствие
  // COFFEE-компонентам рецепта, существование и остаток партий
  // проверяет repository-слой (ему известны рецепт и журнал).
  if (!Array.isArray(input.lot_allocations)) {
    throw new BrewSessionValidationError(
      'LOT_ALLOCATIONS_INVALID',
      'lot_allocations: требуется массив аллокаций партий (RB-CONS1)',
      { field: 'lot_allocations' },
    );
  }
  const seenAllocationPositions = new Set<number>();
  for (const allocation of input.lot_allocations) {
    if (allocation === null || typeof allocation !== 'object') {
      throw new BrewSessionValidationError(
        'LOT_ALLOCATIONS_INVALID',
        'lot_allocations: элемент — объект { ingredient_position, lot_id }',
        { field: 'lot_allocations' },
      );
    }
    if (
      typeof allocation.ingredient_position !== 'number'
      || !Number.isInteger(allocation.ingredient_position)
      || allocation.ingredient_position < 1
    ) {
      throw new BrewSessionValidationError(
        'LOT_ALLOCATIONS_INVALID',
        `lot_allocations: ingredient_position — целое >= 1, получено ${String(allocation.ingredient_position)}`,
        { field: 'lot_allocations', ingredient_position: allocation.ingredient_position ?? null },
      );
    }
    if (typeof allocation.lot_id !== 'string' || !UUID_V7_RE.test(allocation.lot_id)) {
      throw new BrewSessionValidationError(
        'LOT_ALLOCATIONS_INVALID',
        'lot_allocations: lot_id — UUIDv7 (N-9)',
        { field: 'lot_allocations', ingredient_position: allocation.ingredient_position },
      );
    }
    if (seenAllocationPositions.has(allocation.ingredient_position)) {
      throw new BrewSessionValidationError(
        'LOT_ALLOCATIONS_INVALID',
        `lot_allocations: дубликат позиции компонента ${allocation.ingredient_position}`,
        { field: 'lot_allocations', ingredient_position: allocation.ingredient_position },
      );
    }
    seenAllocationPositions.add(allocation.ingredient_position);
  }

  assertOptionalText(input.notes, 'TEXT_FIELD_INVALID', 'notes');
  assertOptionalText(input.photo_ref, 'TEXT_FIELD_INVALID', 'photo_ref');
}

/** Валидирует контекст создания сессии (идентификаторы и время). */
export function validateBrewSessionCreationContext(context: BrewSessionCreationContext): void {
  if (context === null || typeof context !== 'object') {
    throw new BrewSessionValidationError('TEXT_FIELD_INVALID', 'context: требуется объект', {});
  }
  assertUuidV7(context.sessionId, 'BREW_SESSION_ID_INVALID', 'sessionId');
  assertUuidV7(context.opId, 'OP_ID_INVALID', 'opId');
  assertUuidV7(context.snapshotId, 'SNAPSHOT_ID_INVALID', 'snapshotId');
  if (!isUtcIsoTimestamp(context.nowIso)) {
    throw new BrewSessionValidationError('TIMESTAMP_INVALID', 'nowIso: требуется UTC ISO-8601 (B-11)', {
      field: 'nowIso',
    });
  }
}

/** Валидирует хранимую сессию целиком (чтение из репозитория, B-1). */
export function validateBrewSession(session: BrewSession): void {
  if (session === null || typeof session !== 'object') {
    throw new BrewSessionValidationError('BREW_SESSION_ID_INVALID', 'brew session: требуется объект', {});
  }

  assertUuidV7(session.id, 'BREW_SESSION_ID_INVALID', 'id');
  assertUuidV7(session.op_id, 'OP_ID_INVALID', 'op_id');
  assertUuidV7(session.recipe_id, 'RECIPE_ID_INVALID', 'recipe_id');

  if (typeof session.device_id !== 'string' || !isUuidFormat(session.device_id)) {
    throw new BrewSessionValidationError('DEVICE_ID_INVALID', 'device_id: требуется UUID (B-11)', {
      field: 'device_id',
    });
  }

  if (typeof session.method_code !== 'string' || getBrewMethod(session.method_code) === undefined) {
    throw new BrewSessionValidationError(
      'METHOD_CODE_UNKNOWN',
      `method_code: неизвестный метод '${String(session.method_code)}' (§2.5)`,
      { field: 'method_code' },
    );
  }

  assertIntegerAtLeast(session.servings_count, 1, 'SERVINGS_COUNT_INVALID', 'servings_count');
  assertIntegerAtLeast(session.total_dose, 1, 'TOTAL_DOSE_INVALID', 'total_dose');

  if (!isUtcIsoTimestamp(session.occurred_at)) {
    throw new BrewSessionValidationError('TIMESTAMP_INVALID', 'occurred_at: требуется UTC ISO-8601 (B-11)', {
      field: 'occurred_at',
    });
  }
  if (!isUtcIsoTimestamp(session.created_at)) {
    throw new BrewSessionValidationError('TIMESTAMP_INVALID', 'created_at: требуется UTC ISO-8601 (B-11)', {
      field: 'created_at',
    });
  }

  assertOptionalIntegerAtLeast(session.rating, 1, 'RATING_INVALID', 'rating');
  assertOptionalIntegerAtLeast(session.actual_brew_time_s, 1, 'ACTUAL_BREW_TIME_S_INVALID', 'actual_brew_time_s');
  assertOptionalIntegerAtLeast(session.actual_yield_g, 1, 'ACTUAL_YIELD_G_INVALID', 'actual_yield_g');
  // RB-FIN1 Q3=(a): CHECK в DDL миграции 008 не добавляется — инвариант
  // «NULL ИЛИ integer >= 0» гарантируется здесь (прикладной слой) и тестами.
  assertOptionalIntegerAtLeast(session.calculated_cost, 0, 'CALCULATED_COST_INVALID', 'calculated_cost');

  assertOptionalText(session.notes, 'TEXT_FIELD_INVALID', 'notes');
  assertOptionalText(session.photo_ref, 'TEXT_FIELD_INVALID', 'photo_ref');
}

/**
 * Валидирует хранимый снимок (чтение из репозитория, D1).
 * `corruptMethodParams: true` — режим чтения: ошибки method_params
 * диагностируются как METHOD_PARAMS_CORRUPT.
 */
export function validateRecipeSnapshot(
  snapshot: RecipeSnapshot,
  options: { corruptMethodParams?: boolean } = {},
): void {
  if (snapshot === null || typeof snapshot !== 'object') {
    throw new BrewSessionValidationError('SNAPSHOT_ID_INVALID', 'snapshot: требуется объект', {});
  }

  assertUuidV7(snapshot.id, 'SNAPSHOT_ID_INVALID', 'id');
  assertUuidV7(snapshot.brew_session_id, 'SNAPSHOT_BREW_SESSION_ID_INVALID', 'brew_session_id');
  assertUuidV7(snapshot.recipe_id, 'RECIPE_ID_INVALID', 'recipe_id');

  assertIntegerAtLeast(snapshot.recipe_version, 1, 'RECIPE_VERSION_INVALID', 'recipe_version');

  if (typeof snapshot.name !== 'string' || snapshot.name.length === 0) {
    throw new BrewSessionValidationError(
      'SNAPSHOT_NAME_EMPTY',
      'name: непустая строка (R1)',
      { field: 'name' },
    );
  }
  if (typeof snapshot.method_code !== 'string' || getBrewMethod(snapshot.method_code) === undefined) {
    throw new BrewSessionValidationError(
      'METHOD_CODE_UNKNOWN',
      `method_code: неизвестный метод '${String(snapshot.method_code)}' (§2.5)`,
      { field: 'method_code' },
    );
  }
  if (typeof snapshot.method_display_name !== 'string' || snapshot.method_display_name.length === 0) {
    throw new BrewSessionValidationError(
      'SNAPSHOT_METHOD_DISPLAY_NAME_EMPTY',
      'method_display_name: непустая строка (N-4)',
      { field: 'method_display_name' },
    );
  }

  assertIntegerAtLeast(snapshot.dose_per_serving_g, 1, 'DOSE_PER_SERVING_G_INVALID', 'dose_per_serving_g');
  assertOptionalIntegerAtLeast(snapshot.water_ml, 1, 'WATER_ML_INVALID', 'water_ml');
  assertOptionalIntegerAtLeast(snapshot.brew_time_s, 1, 'BREW_TIME_S_INVALID', 'brew_time_s');

  // UP-1: температура — целые °C 0..100 (или null).
  if (snapshot.water_temp_c !== null && snapshot.water_temp_c !== undefined) {
    if (!isInteger(snapshot.water_temp_c) || snapshot.water_temp_c < 0 || snapshot.water_temp_c > 100) {
      throw new BrewSessionValidationError(
        'WATER_TEMP_C_INVALID',
        'water_temp_c: требуется целое 0..100 °C (UP-1)',
        { field: 'water_temp_c' },
      );
    }
  }

  if (snapshot.grind_size !== null && snapshot.grind_size !== undefined) {
    if (!GRIND_SIZES.includes(snapshot.grind_size)) {
      throw new BrewSessionValidationError(
        'GRIND_SIZE_INVALID',
        `grind_size: недопустимое значение '${String(snapshot.grind_size)}' (§2.4)`,
        { field: 'grind_size' },
      );
    }
  }

  if (!isUtcIsoTimestamp(snapshot.created_at)) {
    throw new BrewSessionValidationError('TIMESTAMP_INVALID', 'created_at: требуется UTC ISO-8601 (B-11)', {
      field: 'created_at',
    });
  }

  assertOptionalText(snapshot.description, 'TEXT_FIELD_INVALID', 'description');
  assertOptionalText(snapshot.notes, 'TEXT_FIELD_INVALID', 'notes');

  // method_params — те же правила, что и у Recipe (§2.5): дескриптор метода.
  try {
    validateMethodParams(snapshot.method_code, snapshot.method_params, {
      corrupt: options.corruptMethodParams === true,
    });
  } catch (error) {
    if (error instanceof RecipeValidationError) {
      throw new BrewSessionValidationError(
        error.code === 'METHOD_PARAMS_CORRUPT' ? 'METHOD_PARAMS_CORRUPT' : 'METHOD_PARAMS_INVALID',
        error.message,
        { ...(typeof error.details === 'object' && error.details !== null ? error.details : {}) },
      );
    }
    throw error;
  }

  // Состав снимка — те же правила, что и у Recipe (validateIngredients),
  // ошибки мапятся в SNAPSHOT_INGREDIENT_INVALID с сохранением кода.
  try {
    validateIngredients(snapshot.ingredients as RecipeSnapshotIngredient[]);
  } catch (error) {
    if (error instanceof RecipeValidationError) {
      throw new BrewSessionValidationError(
        'SNAPSHOT_INGREDIENT_INVALID',
        `состав снимка: ${error.message}`,
        { field: 'ingredients', recipe_code: error.code },
      );
    }
    throw error;
  }
}

// Отдельная обёртка убрана: validateMethodParams импортируется сверху.

/**
 * B-13/B-11: согласованность сессии и её снимка.
 * - method_code сессии равен method_code снимка (B-13);
 * - recipe_id снимка равен recipe_id сессии;
 * - created_at снимка равен created_at сессии (снимок создан вместе с сессией).
 */
export function assertSessionSnapshotConsistency(session: BrewSession, snapshot: RecipeSnapshot): void {
  if (session.method_code !== snapshot.method_code) {
    throw new BrewSessionValidationError(
      'METHOD_CODE_MISMATCH',
      `B-13: method_code сессии '${session.method_code}' ≠ method_code снимка '${snapshot.method_code}'`,
      { field: 'method_code' },
    );
  }
  if (session.recipe_id !== snapshot.recipe_id) {
    throw new BrewSessionValidationError(
      'RECIPE_ID_INVALID',
      'recipe_id снимка не соответствует recipe_id сессии',
      { field: 'recipe_id' },
    );
  }
  if (session.created_at !== snapshot.created_at) {
    throw new BrewSessionValidationError(
      'SNAPSHOT_CREATED_AT_MISMATCH',
      'created_at снимка не равен created_at сессии (B-11)',
      { field: 'created_at' },
    );
  }
}

/** Валидирует вход события отмены (BREW_VOID). */
export function validateNewBrewVoidInput(input: NewBrewVoidInput): void {
  if (input === null || typeof input !== 'object') {
    throw new BrewSessionValidationError('TEXT_FIELD_INVALID', 'brew void: требуется объект', {});
  }
  if (!isUtcIsoTimestamp(input.occurred_at)) {
    throw new BrewSessionValidationError(
      'BREW_VOID_TIMESTAMP_INVALID',
      'occurred_at: требуется UTC ISO-8601 (B-11)',
      { field: 'occurred_at' },
    );
  }
  if (typeof input.device_id !== 'string' || !isUuidFormat(input.device_id)) {
    throw new BrewSessionValidationError('BREW_VOID_DEVICE_ID_INVALID', 'device_id: требуется UUID (B-11)', {
      field: 'device_id',
    });
  }
  assertOptionalText(input.reason, 'TEXT_FIELD_INVALID', 'reason');
}

/** Валидирует контекст события отмены (новый op_id; время события — input.occurred_at). */
export function validateBrewVoidContext(context: BrewVoidContext): void {
  if (context === null || typeof context !== 'object') {
    throw new BrewSessionValidationError('BREW_VOID_OP_ID_INVALID', 'контекст отмены: требуется объект', {});
  }
  if (!isUuidFormat(context.opId)) {
    throw new BrewSessionValidationError(
      'BREW_VOID_OP_ID_INVALID',
      `BREW_VOID op_id: требуется UUIDv7, получено '${String(context.opId)}' (N-9)`,
      { field: 'op_id' },
    );
  }
}

/** Валидирует хранимое событие отмены (BREW_VOID). */
export function validateBrewVoid(voidEvent: BrewVoid): void {
  assertUuidV7(voidEvent.op_id, 'BREW_VOID_OP_ID_INVALID', 'op_id');
  assertUuidV7(voidEvent.correction_of, 'CORRECTION_OF_INVALID', 'correction_of');
  assertUuidV7(voidEvent.brew_session_id, 'BREW_VOID_BREW_SESSION_ID_INVALID', 'brew_session_id');
  if (typeof voidEvent.device_id !== 'string' || !isUuidFormat(voidEvent.device_id)) {
    throw new BrewSessionValidationError('BREW_VOID_DEVICE_ID_INVALID', 'device_id: требуется UUID (B-11)', {
      field: 'device_id',
    });
  }
  if (!isUtcIsoTimestamp(voidEvent.occurred_at)) {
    throw new BrewSessionValidationError(
      'BREW_VOID_TIMESTAMP_INVALID',
      'occurred_at: требуется UTC ISO-8601 (B-11)',
      { field: 'occurred_at' },
    );
  }
  assertOptionalText(voidEvent.reason, 'TEXT_FIELD_INVALID', 'reason');
}

/**
 * Производное состояние отмены (B-7/B-8): сессия считается отменённой,
 * если существует brew_void с correction_of = op_id сессии.
 * Возвращает occurred_at события отмены или null.
 */
export function deriveVoidedState(
  session: BrewSession | BrewSessionView,
  voids: readonly BrewVoid[],
): string | null {
  for (const voidEvent of voids) {
    if (voidEvent.correction_of === session.op_id) {
      return voidEvent.occurred_at;
    }
  }
  return null;
}