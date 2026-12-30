/**
 * Доменная валидация Equipment (RB-EQ1; план /tmp/coffee-calendar-rb-eq1-plan.md
 * §3.2; docs/domain/EQUIPMENT_PROPOSAL.md §5 (О-1…О-14), §12.1 (EQ-1…EQ-15)).
 *
 * Проверяемые инварианты:
 * - О-2: type_code — код из закрытого seed-каталога (Q2; пользовательские
 *   типы не поддерживаются, EQ-2);
 * - О-3: settings — JSON-объект по дескриптору типа (Q3): неизвестные
 *   ключи отклоняются, типы/диапазоны проверяются, для other_equipment
 *   settings обязан быть пустым map (или null);
 * - О-14/EQ-12: type_code неизменяем с момента создания — update-вход
 *   не содержит type_code (compile-time) и отклоняется на runtime;
 * - Q5: name — непустая строка без обрамляющих пробелов;
 * - Q4: purchased_at — календарная дата YYYY-MM-DD с round-trip Y/M/D
 *   (сознательное отступление от И-14, зафиксировано в миграции 005);
 * - N-9: идентификаторы — UUIDv7; И-14: created_at/updated_at/deleted_at —
 *   UTC ISO 8601 (round-trip, образец isUtcIsoTimestamp recipe-домена);
 * - EQ-6: условия создания связи (Equipment активен; Recipe существует,
 *   не tombstone, status = ACTIVE) — предикаты для repository-слоя
 *   (repository проверяет состояние до INSERT и бросает свои ошибки).
 *
 * Сообщения и details содержат только имена полей, коды каталога и
 * числовые значения; содержимое пользовательских текстовых полей
 * (name/manufacturer/model/notes/неизвестные ключи settings) в
 * диагностику не включается (безопасная диагностика, Stage 4.1 §8).
 */

import { isUtcIsoTimestamp } from '../recipe/validation';
import type {
  Equipment,
  EquipmentCreationContext,
  EquipmentMutationContext,
  EquipmentSettingsInput,
  EquipmentTypeCode,
  EquipmentUpdateInput,
  NewEquipmentInput,
  NewRecipeEquipmentInput,
  RecipeEquipment,
  RecipeEquipmentCreationContext,
  RecipeEquipmentMutationContext,
} from './types';
import { getEquipmentType, isEquipmentTypeCode } from './type-catalog';

/** Типизированные коды ошибок валидации Equipment (конвенция errors.ts). */
export type EquipmentValidationErrorCode =
  | 'EQUIPMENT_ID_INVALID'
  | 'EQUIPMENT_TYPE_CODE_INVALID'
  | 'EQUIPMENT_NAME_INVALID'
  | 'EQUIPMENT_MANUFACTURER_INVALID'
  | 'EQUIPMENT_MODEL_INVALID'
  | 'EQUIPMENT_NOTES_INVALID'
  | 'EQUIPMENT_PURCHASED_AT_INVALID'
  | 'EQUIPMENT_SETTINGS_INVALID'
  | 'EQUIPMENT_TIMESTAMP_INVALID'
  | 'EQUIPMENT_VERSION_INVALID'
  | 'RECIPE_EQUIPMENT_ID_INVALID'
  | 'RECIPE_EQUIPMENT_RECIPE_ID_INVALID'
  | 'RECIPE_EQUIPMENT_EQUIPMENT_ID_INVALID'
  | 'RECIPE_EQUIPMENT_TIMESTAMP_INVALID'
  | 'RECIPE_EQUIPMENT_VERSION_INVALID';

export type EquipmentValidationErrorDetails = Record<
  string,
  string | number | boolean | null
>;

/** Ошибка валидации Equipment: код + безопасная диагностика (поле, числа). */
export class EquipmentValidationError extends Error {
  readonly code: EquipmentValidationErrorCode;

  readonly details: EquipmentValidationErrorDetails;

  constructor(
    code: EquipmentValidationErrorCode,
    message: string,
    details: EquipmentValidationErrorDetails = {},
  ) {
    super(message);
    this.name = 'EquipmentValidationError';
    this.code = code;
    this.details = details;
  }
}

/**
 * UUIDv7: формат UUID + version nibble '7' (13-й hex-символ).
 * Протокольная константа; совпадает с UUID_V7_RE inventory/brew-session
 * доменов (N-9).
 */
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Календарная дата YYYY-MM-DD (Q4): формат + round-trip Y/M/D через
 * Date.parse (невозможные даты вроде 2026-02-30 отклоняются).
 */
const CALENDAR_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** UUIDv7-идентификатор или типизированная ошибка (N-9). */
function assertUuidV7(
  value: unknown,
  field: string,
  code: EquipmentValidationErrorCode,
): void {
  if (typeof value !== 'string' || !UUID_V7_RE.test(value)) {
    throw new EquipmentValidationError(code, `${field}: требуется UUIDv7 (N-9)`, { field });
  }
}

/** Целое число >= min (монотонный счётчик version класса A). */
function assertIntegerMin(
  value: unknown,
  field: string,
  code: EquipmentValidationErrorCode,
  min: number,
): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw new EquipmentValidationError(
      code,
      `${field}: требуется целое число >= ${min} (класс A)`,
      { field },
    );
  }
}

/** UTC ISO 8601 (round-trip Y/M/D) или типизированная ошибка (И-14). */
function assertTimestamp(
  value: unknown,
  field: string,
  code: EquipmentValidationErrorCode,
): void {
  if (!isUtcIsoTimestamp(value)) {
    throw new EquipmentValidationError(code, `${field}: требуется UTC ISO 8601 (И-14)`, { field });
  }
}

/** Nullable UTC ISO 8601 (deleted_at: NULL = запись активна). */
function assertNullableTimestamp(
  value: unknown,
  field: string,
  code: EquipmentValidationErrorCode,
): void {
  if (value === null) return;
  assertTimestamp(value, field, code);
}

/** Nullable строка (manufacturer/model/notes: строка или null). */
function assertNullableText(
  value: unknown,
  field: string,
  code: EquipmentValidationErrorCode,
): void {
  if (value === null || value === undefined) return;
  if (typeof value !== 'string') {
    throw new EquipmentValidationError(code, `${field}: требуется строка или null`, { field });
  }
}

/**
 * name (Q5): непустая строка без обрамляющих пробелов. Пробельная
 * строка и строка с обрамляющими пробелами отклоняются; внутреннее
 * содержимое в диагностику не включается (безопасная диагностика).
 */
function assertEquipmentName(value: unknown): void {
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value !== value.trim()
  ) {
    throw new EquipmentValidationError(
      'EQUIPMENT_NAME_INVALID',
      'name: требуется непустая строка без обрамляющих пробелов (Q5)',
      { field: 'name' },
    );
  }
}

/**
 * purchased_at (Q4): календарная дата YYYY-MM-DD с round-trip Y/M/D.
 * null/undefined — отсутствие даты (nullable); строка форматируется
 * строго YYYY-MM-DD, невозможно-даты (2026-02-30) отклоняются
 * round-trip'ом Y/M/D.
 */
function assertPurchasedAt(
  value: unknown,
  field: string,
  code: EquipmentValidationErrorCode,
): void {
  if (value === null || value === undefined) return;
  if (typeof value !== 'string' || !CALENDAR_DATE_RE.test(value)) {
    throw new EquipmentValidationError(
      code,
      `${field}: требуется календарная дата YYYY-MM-DD (Q4)`,
      { field },
    );
  }
  const [year, month, day] = value.split('-').map(Number);
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(parsed)) {
    throw new EquipmentValidationError(
      code,
      `${field}: дату невозможно разобрать (Q4)`,
      { field },
    );
  }
  const check = new Date(parsed);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() + 1 !== month
    || check.getUTCDate() !== day
  ) {
    throw new EquipmentValidationError(
      code,
      `${field}: дата не существует в календаре (round-trip Y/M/D, Q4)`,
      { field },
    );
  }
}

/**
 * Settings по дескриптору типа (О-3/Q3): неизвестные ключи
 * отклоняются, типы и диапазоны проверяются; для other_equipment
 * дескриптор пуст — settings обязан быть пустым map или null.
 * Ключи дескрипторов — данные каталога (безопасны для
 * диагностики); неизвестный ключ — пользовательский текст и в
 * сообщение не включается (безопасная диагностика, Stage 4.1 §8).
 */
function validateSettingsAgainstDescriptor(
  typeCode: EquipmentTypeCode,
  settings: unknown,
): void {
  if (settings === null || settings === undefined) return;
  if (typeof settings !== 'object' || Array.isArray(settings)) {
    throw new EquipmentValidationError(
      'EQUIPMENT_SETTINGS_INVALID',
      'settings: требуется объект или null (О-3)',
      { field: 'settings' },
    );
  }
  const entry = getEquipmentType(typeCode);
  if (!entry) {
    // type_code проверен каталогом до вызова — недостижимая ветка.
    throw new EquipmentValidationError(
      'EQUIPMENT_SETTINGS_INVALID',
      'settings: тип отсутствует в каталоге (О-2)',
      { field: 'settings' },
    );
  }
  const descriptors = entry.settings;
  const source = settings as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!Object.prototype.hasOwnProperty.call(descriptors, key)) {
      throw new EquipmentValidationError(
        'EQUIPMENT_SETTINGS_INVALID',
        `settings: ключ вне дескриптора типа ${typeCode} (О-3)`,
        { field: 'settings' },
      );
    }
    const descriptor = descriptors[key as keyof typeof descriptors];
    if (!descriptor) continue;
    const value = source[key];
    if (descriptor.type === 'boolean') {
      if (typeof value !== 'boolean') {
        throw new EquipmentValidationError(
          'EQUIPMENT_SETTINGS_INVALID',
          `settings.${key}: требуется boolean (О-3)`,
          { field: `settings.${key}` },
        );
      }
    } else {
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
        throw new EquipmentValidationError(
          'EQUIPMENT_SETTINGS_INVALID',
          `settings.${key}: требуется целое число (О-3)`,
          { field: `settings.${key}` },
        );
      }
      if (descriptor.min !== undefined && value < descriptor.min) {
        throw new EquipmentValidationError(
          'EQUIPMENT_SETTINGS_INVALID',
          `settings.${key}: требуется целое число >= ${descriptor.min} (О-3)`,
          { field: `settings.${key}` },
        );
      }
      if (descriptor.max !== undefined && value > descriptor.max) {
        throw new EquipmentValidationError(
          'EQUIPMENT_SETTINGS_INVALID',
          `settings.${key}: требуется целое число <= ${descriptor.max} (О-3)`,
          { field: `settings.${key}` },
        );
      }
    }
  }
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (!descriptor) continue;
    if (descriptor.required && !Object.prototype.hasOwnProperty.call(source, key)) {
      throw new EquipmentValidationError(
        'EQUIPMENT_SETTINGS_INVALID',
        `settings: обязателен ключ ${key} (О-3)`,
        { field: `settings.${key}` },
      );
    }
  }
}

/**
 * Валидация входа создания Equipment: type_code — из каталога (О-2/Q2);
 * name — непустая строка без обрамляющих пробелов (Q5);
 * manufacturer/model/notes — строка или null; purchased_at —
 * календарная дата YYYY-MM-DD (Q4); settings — по дескриптору типа (О-3).
 */
export function validateNewEquipmentInput(input: NewEquipmentInput): void {
  if (!isEquipmentTypeCode(input.type_code)) {
    throw new EquipmentValidationError(
      'EQUIPMENT_TYPE_CODE_INVALID',
      `type_code: требуется код из каталога типов (О-2/Q2)`,
      { field: 'type_code' },
    );
  }
  assertEquipmentName(input.name);
  assertNullableText(input.manufacturer, 'manufacturer', 'EQUIPMENT_MANUFACTURER_INVALID');
  assertNullableText(input.model, 'model', 'EQUIPMENT_MODEL_INVALID');
  assertNullableText(input.notes, 'notes', 'EQUIPMENT_NOTES_INVALID');
  assertPurchasedAt(input.purchased_at, 'purchased_at', 'EQUIPMENT_PURCHASED_AT_INVALID');
  validateSettingsAgainstDescriptor(input.type_code, input.settings);
}

/**
 * Валидация входа обновления Equipment (О-14/EQ-12): type_code НЕ
 * принимается — compile-time (тип EquipmentUpdateInput не содержит
 * type_code) и runtime (явный ключ type_code во входе отклоняется).
 * undefined — поле не изменяется; null — очистить nullable-поле;
 * settings re-валидируется против дескриптора НЕИЗМЕНЯЕМОГО type_code.
 */
export function validateEquipmentUpdateInput(
  input: EquipmentUpdateInput,
  typeCode: EquipmentTypeCode,
): void {
  if (
    typeof input === 'object'
    && input !== null
    && Object.prototype.hasOwnProperty.call(input, 'type_code')
  ) {
    throw new EquipmentValidationError(
      'EQUIPMENT_TYPE_CODE_INVALID',
      'type_code: неизменяем с момента создания (О-14/EQ-12)',
      { field: 'type_code' },
    );
  }
  if (!isEquipmentTypeCode(typeCode)) {
    throw new EquipmentValidationError(
      'EQUIPMENT_TYPE_CODE_INVALID',
      `type_code: требуется код из каталога типов (О-2/Q2)`,
      { field: 'type_code' },
    );
  }
  if (input.name !== undefined) assertEquipmentName(input.name);
  if (input.manufacturer !== undefined) {
    assertNullableText(input.manufacturer, 'manufacturer', 'EQUIPMENT_MANUFACTURER_INVALID');
  }
  if (input.model !== undefined) {
    assertNullableText(input.model, 'model', 'EQUIPMENT_MODEL_INVALID');
  }
  if (input.notes !== undefined) {
    assertNullableText(input.notes, 'notes', 'EQUIPMENT_NOTES_INVALID');
  }
  if (input.purchased_at !== undefined) {
    assertPurchasedAt(input.purchased_at, 'purchased_at', 'EQUIPMENT_PURCHASED_AT_INVALID');
  }
  if (input.settings !== undefined) {
    validateSettingsAgainstDescriptor(typeCode, input.settings);
  }
}

/** Валидация контекста создания Equipment: equipmentId — UUIDv7, nowIso — И-14. */
export function validateEquipmentCreationContext(
  context: EquipmentCreationContext,
): void {
  assertUuidV7(context.equipmentId, 'equipmentId', 'EQUIPMENT_ID_INVALID');
  assertTimestamp(context.nowIso, 'nowIso', 'EQUIPMENT_TIMESTAMP_INVALID');
}

/** Валидация контекста мутации Equipment (update/tombstone): nowIso — И-14. */
export function validateEquipmentMutationContext(
  context: EquipmentMutationContext,
): void {
  assertTimestamp(context.nowIso, 'nowIso', 'EQUIPMENT_TIMESTAMP_INVALID');
}

/**
 * Валидация агрегата Equipment (гидратация из строки БД и проверка
 * входа): id — UUIDv7 (N-9); type_code — из каталога (О-2);
 * name — Q5; nullable-тексты; purchased_at — Q4; settings — О-3;
 * version >= 1 (класс A); created_at/updated_at — И-14;
 * deleted_at — null или И-14 (tombstone, О-1/EQ-10).
 */
export function validateEquipment(equipment: Equipment): void {
  assertUuidV7(equipment.id, 'id', 'EQUIPMENT_ID_INVALID');
  if (!isEquipmentTypeCode(equipment.type_code)) {
    throw new EquipmentValidationError(
      'EQUIPMENT_TYPE_CODE_INVALID',
      'type_code: требуется код из каталога типов (О-2/Q2)',
      { field: 'type_code' },
    );
  }
  assertEquipmentName(equipment.name);
  assertNullableText(equipment.manufacturer, 'manufacturer', 'EQUIPMENT_MANUFACTURER_INVALID');
  assertNullableText(equipment.model, 'model', 'EQUIPMENT_MODEL_INVALID');
  assertNullableText(equipment.notes, 'notes', 'EQUIPMENT_NOTES_INVALID');
  assertPurchasedAt(equipment.purchased_at, 'purchased_at', 'EQUIPMENT_PURCHASED_AT_INVALID');
  validateSettingsAgainstDescriptor(equipment.type_code, equipment.settings);
  assertIntegerMin(equipment.version, 'version', 'EQUIPMENT_VERSION_INVALID', 1);
  assertTimestamp(equipment.created_at, 'created_at', 'EQUIPMENT_TIMESTAMP_INVALID');
  assertTimestamp(equipment.updated_at, 'updated_at', 'EQUIPMENT_TIMESTAMP_INVALID');
  assertNullableTimestamp(equipment.deleted_at, 'deleted_at', 'EQUIPMENT_TIMESTAMP_INVALID');
}

/** Валидация входа создания связи: оба идентификатора — UUIDv7 (N-9). */
export function validateNewRecipeEquipmentInput(input: NewRecipeEquipmentInput): void {
  assertUuidV7(input.recipe_id, 'recipe_id', 'RECIPE_EQUIPMENT_RECIPE_ID_INVALID');
  assertUuidV7(input.equipment_id, 'equipment_id', 'RECIPE_EQUIPMENT_EQUIPMENT_ID_INVALID');
}

/** Валидация контекста создания связи: id — UUIDv7, nowIso — И-14. */
export function validateRecipeEquipmentCreationContext(
  context: RecipeEquipmentCreationContext,
): void {
  assertUuidV7(context.recipeEquipmentId, 'recipeEquipmentId', 'RECIPE_EQUIPMENT_ID_INVALID');
  assertTimestamp(context.nowIso, 'nowIso', 'RECIPE_EQUIPMENT_TIMESTAMP_INVALID');
}

/** Валидация контекста мутации связи (tombstone): nowIso — И-14. */
export function validateRecipeEquipmentMutationContext(
  context: RecipeEquipmentMutationContext,
): void {
  assertTimestamp(context.nowIso, 'nowIso', 'RECIPE_EQUIPMENT_TIMESTAMP_INVALID');
}

/**
 * Валидация агрегата связи RecipeEquipment: id/recipe_id/equipment_id —
 * UUIDv7 (N-9); version >= 1 (класс A); created_at/updated_at — И-14;
 * deleted_at — null или И-14 (EQ-13).
 */
export function validateRecipeEquipment(link: RecipeEquipment): void {
  assertUuidV7(link.id, 'id', 'RECIPE_EQUIPMENT_ID_INVALID');
  assertUuidV7(link.recipe_id, 'recipe_id', 'RECIPE_EQUIPMENT_RECIPE_ID_INVALID');
  assertUuidV7(link.equipment_id, 'equipment_id', 'RECIPE_EQUIPMENT_EQUIPMENT_ID_INVALID');
  assertIntegerMin(link.version, 'version', 'RECIPE_EQUIPMENT_VERSION_INVALID', 1);
  assertTimestamp(link.created_at, 'created_at', 'RECIPE_EQUIPMENT_TIMESTAMP_INVALID');
  assertTimestamp(link.updated_at, 'updated_at', 'RECIPE_EQUIPMENT_TIMESTAMP_INVALID');
  assertNullableTimestamp(link.deleted_at, 'deleted_at', 'RECIPE_EQUIPMENT_TIMESTAMP_INVALID');
}

/**
 * EQ-6 (уточнение 2026-12-22): Equipment активен — deleted_at = NULL.
 * Предикат для repository-слоя: repository загружает строку и бросает
 * свою типизированную ошибку при нарушении условия (домен не знает БД).
 */
export function equipmentActiveForLink(equipment: {
  deleted_at: string | null;
}): boolean {
  return equipment.deleted_at === null;
}

/**
 * EQ-6 (уточнение 2026-12-22): Recipe существует, не tombstone и
 * status = ACTIVE. Предикат для repository-слоя (см. выше); recipe.version
 * и RecipeSnapshot изменение связи не затрагивают (О-10).
 */
export function recipeActiveForLink(recipe: {
  status: string;
  deleted_at: string | null;
}): boolean {
  return recipe.deleted_at === null && recipe.status === 'ACTIVE';
}
