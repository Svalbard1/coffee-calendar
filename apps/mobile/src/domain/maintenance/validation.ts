/**
 * Валидация Maintenance-домена (RB-MNT1, бриф §5): входные формы,
 * контексты создания/мутации и гидратация агрегатов из строк БД.
 * Конвенция — domain/equipment/validation.ts: типизированные коды,
 * безопасная диагностика (поле, числа), UUIDv7 (N-9), UTC ISO-8601
 * round-trip (И-14, isUtcIsoTimestamp домена recipe).
 *
 * Контекст Equipment при создании правила: predicate
 * equipmentActiveForLink домена equipment (домен не знает БД —
 * проверку выполняет repository и бросает свою типизированную ошибку
 * при нарушении условия; tombstone Equipment правило не каскадирует,
 * EQ-15).
 */
import { isUtcIsoTimestamp } from '../recipe/validation';
import type {
  MaintenanceEvent,
  MaintenanceEventCreationContext,
  MaintenanceRule,
  MaintenanceRuleCreationContext,
  MaintenanceRuleMutationContext,
  MaintenanceRuleUpdateInput,
  MaintenanceVoid,
  NewMaintenanceEventInput,
  NewMaintenanceRuleInput,
  NewMaintenanceVoidInput,
} from './types';
import { isMaintenanceRuleType } from './types';

/** Типизированные коды ошибок валидации Maintenance (конвенция errors.ts). */
export type MaintenanceValidationErrorCode =
  | 'MAINTENANCE_RULE_ID_INVALID'
  | 'MAINTENANCE_RULE_EQUIPMENT_ID_INVALID'
  | 'MAINTENANCE_RULE_TYPE_INVALID'
  | 'MAINTENANCE_INTERVAL_INVALID'
  | 'MAINTENANCE_RULE_TIMESTAMP_INVALID'
  | 'MAINTENANCE_EVENT_ID_INVALID'
  | 'MAINTENANCE_EVENT_RULE_ID_INVALID'
  | 'MAINTENANCE_EVENT_EQUIPMENT_ID_INVALID'
  | 'MAINTENANCE_EVENT_NOTES_INVALID'
  | 'MAINTENANCE_EVENT_TIMESTAMP_INVALID'
  | 'MAINTENANCE_VOID_OP_ID_INVALID'
  | 'MAINTENANCE_VOID_TIMESTAMP_INVALID'
  | 'MAINTENANCE_VOID_DEVICE_ID_INVALID'
  | 'MAINTENANCE_VOID_REASON_INVALID';

export type MaintenanceValidationErrorDetails = Record<
  string,
  string | number | boolean | null
>;

/** Ошибка валидации Maintenance: код + безопасная диагностика. */
export class MaintenanceValidationError extends Error {
  readonly code: MaintenanceValidationErrorCode;

  readonly details: MaintenanceValidationErrorDetails;

  constructor(
    code: MaintenanceValidationErrorCode,
    message: string,
    details: MaintenanceValidationErrorDetails = {},
  ) {
    super(message);
    this.name = 'MaintenanceValidationError';
    this.code = code;
    this.details = details;
  }
}

/**
 * UUIDv7: формат UUID + version nibble '7' (13-й hex-символ).
 * Протокольная константа; совпадает с UUID_V7_RE доменов equipment/
 * inventory/brew-session (N-9).
 */
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** UUIDv7-идентификатор или типизированная ошибка (N-9). */
function assertUuidV7(
  value: unknown,
  field: string,
  code: MaintenanceValidationErrorCode,
): void {
  if (typeof value !== 'string' || !UUID_V7_RE.test(value)) {
    throw new MaintenanceValidationError(code, `${field}: требуется UUIDv7 (N-9)`, { field });
  }
}

/**
 * interval_days (Q1=(a)): безопасное целое число > 0 — календарные дни
 * интервала обслуживания; зеркалирует CHECK миграции 009.
 */
function assertIntervalDays(value: unknown, field: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new MaintenanceValidationError(
      'MAINTENANCE_INTERVAL_INVALID',
      `${field}: требуется целое число > 0 (календарные дни, Q1=(a))`,
      { field, value: typeof value === 'number' ? value : null },
    );
  }
}

/** UTC ISO 8601 (round-trip Y/M/D) или типизированная ошибка (И-14). */
function assertTimestamp(
  value: unknown,
  field: string,
  code: MaintenanceValidationErrorCode,
): void {
  if (!isUtcIsoTimestamp(value)) {
    throw new MaintenanceValidationError(code, `${field}: требуется UTC ISO 8601 (И-14)`, { field });
  }
}

/** Nullable UTC ISO 8601 (deleted_at: null = запись активна). */
function assertNullableTimestamp(
  value: unknown,
  field: string,
  code: MaintenanceValidationErrorCode,
): void {
  if (value === null) return;
  assertTimestamp(value, field, code);
}

/** Nullable строка (notes/reason: строка или null). */
function assertNullableText(
  value: unknown,
  field: string,
  code: MaintenanceValidationErrorCode,
): void {
  if (value === null || value === undefined) return;
  if (typeof value !== 'string') {
    throw new MaintenanceValidationError(code, `${field}: требуется строка или null`, { field });
  }
}

/**
 * device_id (B-11): непустая строка без обрамляющих пробелов —
 * идентификатор устройства из ячейки SecureStore (device-identity).
 */
function assertDeviceId(value: unknown, field: string): void {
  if (typeof value !== 'string' || value.trim() === '' || value.trim() !== value) {
    throw new MaintenanceValidationError(
      'MAINTENANCE_VOID_DEVICE_ID_INVALID',
      `${field}: требуется непустая строка device_id (B-11)`,
      { field },
    );
  }
}

/**
 * Вход создания правила: equipment_id — UUIDv7 (N-9); rule_type —
 * закрытый каталог (Q1=(a)); interval_days — целое > 0.
 */
export function validateNewMaintenanceRuleInput(input: NewMaintenanceRuleInput): void {
  assertUuidV7(input.equipment_id, 'equipment_id', 'MAINTENANCE_RULE_EQUIPMENT_ID_INVALID');
  if (!isMaintenanceRuleType(input.rule_type)) {
    throw new MaintenanceValidationError(
      'MAINTENANCE_RULE_TYPE_INVALID',
      'rule_type: требуется значение из закрытого каталога (Q1=(a))',
      { field: 'rule_type' },
    );
  }
  assertIntervalDays(input.interval_days, 'interval_days');
}

/**
 * Вход изменения правила (прецедент EQ-12/type_code): equipment_id и
 * rule_type неизменяемы после создания — их наличие во входе
 * отклоняется на уровне домена (защита от JS-вызова мимо TS-типов);
 * interval_days валидируется, если задан.
 */
export function validateMaintenanceRuleUpdateInput(input: MaintenanceRuleUpdateInput): void {
  if (Object.prototype.hasOwnProperty.call(input, 'equipment_id')) {
    throw new MaintenanceValidationError(
      'MAINTENANCE_RULE_EQUIPMENT_ID_INVALID',
      'equipment_id: неизменяем после создания правила (прецедент EQ-12)',
      { field: 'equipment_id' },
    );
  }
  if (Object.prototype.hasOwnProperty.call(input, 'rule_type')) {
    throw new MaintenanceValidationError(
      'MAINTENANCE_RULE_TYPE_INVALID',
      'rule_type: неизменяем после создания правила (прецедент EQ-12)',
      { field: 'rule_type' },
    );
  }
  if (input.interval_days !== undefined) {
    assertIntervalDays(input.interval_days, 'interval_days');
  }
}

/**
 * Валидация контекста создания правила: ruleId/equipmentId — UUIDv7,
 * nowIso — И-14. Активность Equipment проверяет repository
 * (equipmentActiveForLink, EQ-15: tombstone не каскадирует).
 */
export function validateMaintenanceRuleCreationContext(
  context: MaintenanceRuleCreationContext,
): void {
  assertUuidV7(context.ruleId, 'ruleId', 'MAINTENANCE_RULE_ID_INVALID');
  assertUuidV7(context.equipmentId, 'equipmentId', 'MAINTENANCE_RULE_EQUIPMENT_ID_INVALID');
  assertTimestamp(context.nowIso, 'nowIso', 'MAINTENANCE_RULE_TIMESTAMP_INVALID');
}

/** Валидация контекста мутации правила (update/tombstone): nowIso — И-14. */
export function validateMaintenanceRuleMutationContext(
  context: MaintenanceRuleMutationContext,
): void {
  assertTimestamp(context.nowIso, 'nowIso', 'MAINTENANCE_RULE_TIMESTAMP_INVALID');
}

/**
 * Валидация агрегата MaintenanceRule (гидратация из строки БД):
 * id/equipment_id — UUIDv7 (N-9); rule_type — каталог; interval_days —
 * целое > 0; created_at/updated_at — И-14; deleted_at — null или И-14.
 */
export function validateMaintenanceRule(rule: MaintenanceRule): void {
  assertUuidV7(rule.id, 'id', 'MAINTENANCE_RULE_ID_INVALID');
  assertUuidV7(rule.equipment_id, 'equipment_id', 'MAINTENANCE_RULE_EQUIPMENT_ID_INVALID');
  if (!isMaintenanceRuleType(rule.rule_type)) {
    throw new MaintenanceValidationError(
      'MAINTENANCE_RULE_TYPE_INVALID',
      'rule_type: требуется значение из закрытого каталога (Q1=(a))',
      { field: 'rule_type' },
    );
  }
  assertIntervalDays(rule.interval_days, 'interval_days');
  assertTimestamp(rule.created_at, 'created_at', 'MAINTENANCE_RULE_TIMESTAMP_INVALID');
  assertTimestamp(rule.updated_at, 'updated_at', 'MAINTENANCE_RULE_TIMESTAMP_INVALID');
  assertNullableTimestamp(rule.deleted_at, 'deleted_at', 'MAINTENANCE_RULE_TIMESTAMP_INVALID');
}

/** Вход создания события: rule_id — UUIDv7, performed_at — И-14, notes — nullable. */
export function validateNewMaintenanceEventInput(input: NewMaintenanceEventInput): void {
  assertUuidV7(input.maintenance_rule_id, 'maintenance_rule_id', 'MAINTENANCE_EVENT_RULE_ID_INVALID');
  assertTimestamp(input.performed_at, 'performed_at', 'MAINTENANCE_EVENT_TIMESTAMP_INVALID');
  assertNullableText(input.notes, 'notes', 'MAINTENANCE_EVENT_NOTES_INVALID');
}

/** Валидация контекста создания события: eventId — UUIDv7, nowIso — И-14. */
export function validateMaintenanceEventCreationContext(
  context: MaintenanceEventCreationContext,
): void {
  assertUuidV7(context.eventId, 'eventId', 'MAINTENANCE_EVENT_ID_INVALID');
  assertTimestamp(context.nowIso, 'nowIso', 'MAINTENANCE_EVENT_TIMESTAMP_INVALID');
}

/** Валидация агрегата MaintenanceEvent (гидратация из строки БД). */
export function validateMaintenanceEvent(event: MaintenanceEvent): void {
  assertUuidV7(event.id, 'id', 'MAINTENANCE_EVENT_ID_INVALID');
  assertUuidV7(event.maintenance_rule_id, 'maintenance_rule_id', 'MAINTENANCE_EVENT_RULE_ID_INVALID');
  assertUuidV7(event.equipment_id, 'equipment_id', 'MAINTENANCE_EVENT_EQUIPMENT_ID_INVALID');
  assertTimestamp(event.performed_at, 'performed_at', 'MAINTENANCE_EVENT_TIMESTAMP_INVALID');
  assertNullableText(event.notes, 'notes', 'MAINTENANCE_EVENT_NOTES_INVALID');
  assertTimestamp(event.created_at, 'created_at', 'MAINTENANCE_EVENT_TIMESTAMP_INVALID');
}

/**
 * Вход отмены события: occurred_at/device_id — И-14/B-11; reason —
 * nullable. op_id генерирует repository (UUIDv7).
 */
export function validateNewMaintenanceVoidInput(input: NewMaintenanceVoidInput): void {
  assertTimestamp(input.occurred_at, 'occurred_at', 'MAINTENANCE_VOID_TIMESTAMP_INVALID');
  assertDeviceId(input.device_id, 'device_id');
  assertNullableText(input.reason, 'reason', 'MAINTENANCE_VOID_REASON_INVALID');
}

/** Валидация агрегата MaintenanceVoid (гидратация из строки БД). */
export function validateMaintenanceVoid(voidRow: MaintenanceVoid): void {
  assertUuidV7(voidRow.op_id, 'op_id', 'MAINTENANCE_VOID_OP_ID_INVALID');
  assertUuidV7(voidRow.correction_of, 'correction_of', 'MAINTENANCE_VOID_OP_ID_INVALID');
  assertUuidV7(voidRow.maintenance_event_id, 'maintenance_event_id', 'MAINTENANCE_VOID_OP_ID_INVALID');
  assertTimestamp(voidRow.occurred_at, 'occurred_at', 'MAINTENANCE_VOID_TIMESTAMP_INVALID');
  assertDeviceId(voidRow.device_id, 'device_id');
  assertNullableText(voidRow.reason, 'reason', 'MAINTENANCE_VOID_REASON_INVALID');
}