/**
 * Доменные типы Maintenance (RB-MNT1, Q1–Q5 = вариант (a),
 * 2027-01-02; бриф §5).
 *
 * Классы сущностей (конвенция доменов проекта):
 * - maintenance_rule — класс A: tombstone deleted_at (прецедент
 *   equipment, О-1/EQ-10); версия не ведётся (минимальный срез Q1=(a));
 *   колонки last_completed_at НЕТ — источник истины о последнем
 *   выполнении только события (бриф §4.1/§5.2).
 * - maintenance_event — класс B, append-only (Q2=(a)): отмена не
 *   переписывает событие, а фиксируется строкой maintenance_void.
 * - maintenance_void — зеркало отмены (прецедент brew_void, B-8):
 *   не более одной отмены на событие (UNIQUE-индекс миграции 009).
 *
 * Время — ISO-8601 UTC (И-14); идентификаторы — UUIDv7 (N-9),
 * генерирует repository-слой.
 */

/**
 * Каталог типов правил (Q1=(a)): в срезе реализован только
 * временной интервал; расширение другими типами триггеров (P-7/N-14)
 * — новая миграция + новый элемент каталога.
 */
export type MaintenanceRuleType = 'interval_days';

/** Закрытый seed-каталог rule_type (зеркало CHECK миграции 009). */
export const MAINTENANCE_RULE_TYPES: readonly MaintenanceRuleType[] = [
  'interval_days',
];

/** Проверка принадлежности rule_type каталогу (закрытый seed, Q1=(a)). */
export function isMaintenanceRuleType(value: unknown): value is MaintenanceRuleType {
  return value === 'interval_days';
}

/** Правило обслуживания оборудования (класс A, tombstone). */
export interface MaintenanceRule {
  /** UUIDv7, задаётся клиентом (N-9). */
  readonly id: string;
  /** Equipment правила; неизменяем после создания (прецедент EQ-12). */
  readonly equipment_id: string;
  /** Тип правила из закрытого каталога; неизменяем после создания. */
  readonly rule_type: MaintenanceRuleType;
  /** Интервал обслуживания в календарных днях (> 0, Q1=(a)). */
  readonly interval_days: number;
  /** Момент создания правила (UTC ISO-8601, И-14). */
  readonly created_at: string;
  /** Момент последнего изменения правила (UTC ISO-8601, И-14). */
  readonly updated_at: string;
  /** Tombstone (deleted_at): null = правило активно (О-1/EQ-10). */
  readonly deleted_at: string | null;
}

/** Вход создания правила: оборудование, тип и интервал (Q1=(a)). */
export interface NewMaintenanceRuleInput {
  readonly equipment_id: string;
  readonly rule_type: MaintenanceRuleType;
  readonly interval_days: number;
}

/**
 * Вход изменения правила (прецедент EQ-12/type_code): equipment_id и
 * rule_type НЕ входят — неизменяемы после создания. В срезе
 * изменяется только interval_days (в схеме maintenance_rule нет
 * текстовых редактируемых полей; заметки события живут в
 * maintenance_event.notes).
 */
export interface MaintenanceRuleUpdateInput {
  readonly interval_days?: number | undefined;
}

/** Контекст создания правила: идентификаторы и время задаёт repository. */
export interface MaintenanceRuleCreationContext {
  readonly ruleId: string;
  readonly equipmentId: string;
  readonly nowIso: string;
}

/** Контекст мутации правила (update/tombstone): время задаёт repository. */
export interface MaintenanceRuleMutationContext {
  readonly nowIso: string;
}

/** Событие выполнения обслуживания (класс B, append-only, Q2=(a)). */
export interface MaintenanceEvent {
  /** UUIDv7, задаётся клиентом (N-9). */
  readonly id: string;
  /** Правило, выполнение которого зафиксировано. */
  readonly maintenance_rule_id: string;
  /** Equipment правила (денормализация для запросов, миграция 009). */
  readonly equipment_id: string;
  /** Момент выполнения обслуживания (UTC ISO-8601, И-14; B-11). */
  readonly performed_at: string;
  /** Заметка выполнения (nullable). */
  readonly notes: string | null;
  /** Момент записи события (UTC ISO-8601, И-14). */
  readonly created_at: string;
}

/** Вход создания события выполнения. */
export interface NewMaintenanceEventInput {
  readonly maintenance_rule_id: string;
  readonly performed_at: string;
  readonly notes?: string | null | undefined;
}

/** Контекст создания события: идентификатор и время задаёт repository. */
export interface MaintenanceEventCreationContext {
  readonly eventId: string;
  readonly nowIso: string;
}

/** Зеркальная отмена события (maintenance_void, прецедент brew_void). */
export interface MaintenanceVoid {
  /** UUIDv7 — собственный идентификатор отмены (N-9). */
  readonly op_id: string;
  /** Id отменяемого события (correction_of, прецедент brew_void). */
  readonly correction_of: string;
  /** FK на отменяемое событие (UNIQUE — не более одной отмены, B-8). */
  readonly maintenance_event_id: string;
  /** Момент записи отмены (UTC ISO-8601, И-14; B-11). */
  readonly occurred_at: string;
  /** UUID устройства, создавшего отмену (B-11). */
  readonly device_id: string;
  /** Причина отмены (nullable). */
  readonly reason: string | null;
}

/**
 * Вход отмены события: время и устройство задаёт вызывающий слой
 * (прецедент NewBrewVoidInput); op_id генерирует repository.
 */
export interface NewMaintenanceVoidInput {
  readonly occurred_at: string;
  readonly device_id: string;
  readonly reason?: string | null | undefined;
}

/** Статус правила относительно срока следующего выполнения. */
export type MaintenanceRuleStatus = 'never' | 'ok' | 'due_soon' | 'overdue';

/**
 * Read-модель правила для UI (бриф §6/§7): правило + equipment +
 * расчётное состояние. last_performed_at — последнее НЕ отменённое
 * событие (authoritative-источник, бриф §6); next_due_at — null при
 * статусе 'never' (правило ни разу не выполнялось).
 */
export interface MaintenanceRuleView {
  readonly rule: MaintenanceRule;
  /** Имя equipment (JOIN; tombstone equipment не каскадирует, EQ-15). */
  readonly equipment_name: string;
  /** Equipment помечен удалённым (tombstone) — UI показывает «Удалено». */
  readonly equipment_deleted: boolean;
  /** Последнее не-отменённое выполнение (UTC ISO-8601) или null. */
  readonly last_performed_at: string | null;
  /** Следующий срок (UTC ISO-8601) или null при статусе 'never'. */
  readonly next_due_at: string | null;
  readonly status: MaintenanceRuleStatus;
}

/** Событие + флаг отмены (listEventsByRule/listEventsByEquipment). */
export interface MaintenanceEventView {
  readonly event: MaintenanceEvent;
  /** Событие отменено (существует строка maintenance_void). */
  readonly voided: boolean;
}