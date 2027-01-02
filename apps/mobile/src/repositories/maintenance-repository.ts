/**
 * MaintenanceRepository (RB-MNT1, бриф §6): правила обслуживания,
 * события выполнения (append-only) и их отмены (зеркало maintenance_void).
 *
 * Инварианты слоя:
 * - все идентификаторы — UUIDv7 (N-9), генерирует randomSource;
 * - created_at/updated_at/occurred_at проставляет repository из
 *   внедрённых часов (nowIso, по умолчанию new Date().toISOString());
 * - authoritative-источник последнего выполнения — последнее
 *   НЕ отменённое событие (LEFT JOIN maintenance_void IS NULL /
 *   NOT EXISTS, прецедент VOIDED-исключения RB-FIN2); mirror-колонки
 *   на правиле нет (бриф §4.1/§6);
 * - equipment_id и rule_type неизменяемы после создания (прецедент
 *   EQ-12/type_code): отклоняются на уровне входа updateRule;
 * - tombstone Equipment правило не каскадирует (EQ-15): связь
 *   сохраняется, view помечает equipment_deleted;
 * - физическое удаление запрещено триггерами миграции 009 — только
 *   tombstone правила и зеркальная отмена события.
 *
 * Конвенция ошибок — BrewSessionRepositoryError/EquipmentRepositoryError:
 * типизированные коды состояния (не валидация входа; валидация —
 * domain/maintenance/validation.ts).
 */
import { CoffeeCalendarDatabase } from '../db/database-layer';
import type { TransactionScope } from '../db/database-layer';
import { generateUuidV7 } from '../domain/recipe/uuid';
import type { RandomSource } from '../domain/recipe/uuid';
import { equipmentActiveForLink } from '../domain/equipment/validation';
import { nextDueAt, ruleStatus } from '../domain/maintenance/schedule';
import {
  MaintenanceValidationError,
  validateMaintenanceEventCreationContext,
  validateMaintenanceEvent,
  validateMaintenanceRule,
  validateMaintenanceRuleCreationContext,
  validateMaintenanceRuleMutationContext,
  validateMaintenanceRuleUpdateInput,
  validateMaintenanceVoid,
  validateNewMaintenanceEventInput,
  validateNewMaintenanceRuleInput,
  validateNewMaintenanceVoidInput,
} from '../domain/maintenance/validation';
import type {
  MaintenanceEvent,
  MaintenanceEventView,
  MaintenanceRule,
  MaintenanceRuleUpdateInput,
  MaintenanceRuleView,
  MaintenanceVoid,
  NewMaintenanceEventInput,
  NewMaintenanceRuleInput,
  NewMaintenanceVoidInput,
} from '../domain/maintenance/types';

/** Типизированные коды ошибок состояния MaintenanceRepository. */
export type MaintenanceRepositoryErrorCode =
  | 'EQUIPMENT_NOT_FOUND'
  | 'EQUIPMENT_NOT_ACTIVE'
  | 'MAINTENANCE_RULE_NOT_FOUND'
  | 'MAINTENANCE_RULE_ARCHIVED'
  | 'MAINTENANCE_RULE_ALREADY_ARCHIVED'
  | 'MAINTENANCE_EVENT_NOT_FOUND'
  | 'MAINTENANCE_EVENT_ALREADY_VOIDED';

export type MaintenanceRepositoryErrorDetails = Record<
  string,
  string | number | boolean | null
>;

/** Ошибка repository-слоя Maintenance (состояние записей, не валидация входа). */
export class MaintenanceRepositoryError extends Error {
  readonly code: MaintenanceRepositoryErrorCode;

  readonly details: MaintenanceRepositoryErrorDetails | undefined;

  constructor(
    code: MaintenanceRepositoryErrorCode,
    message: string,
    details?: MaintenanceRepositoryErrorDetails,
  ) {
    super(message);
    this.name = 'MaintenanceRepositoryError';
    this.code = code;
    this.details = details;
  }
}

/** Зависимости repository: фасад БД, источник случайных байт, часы. */
export interface MaintenanceRepositoryOptions {
  /** Фасад Database Layer (единое соединение, миграции, транзакции). */
  readonly db: CoffeeCalendarDatabase;
  /** Источник UUIDv7 (N-9). */
  readonly randomSource: RandomSource;
  /** Источник текущего времени (UTC ISO 8601); по умолчанию new Date(). */
  readonly nowIso?: () => string;
}

/** Колонки maintenance_rule в доменном порядке (единый список SELECT). */
const RULE_COLUMNS =
  'r.id, r.equipment_id, r.rule_type, r.interval_days, r.created_at, r.updated_at, r.deleted_at';

/** Колонки maintenance_event в доменном порядке. */
const EVENT_COLUMNS =
  'ev.id, ev.maintenance_rule_id, ev.equipment_id, ev.performed_at, ev.notes, ev.created_at';

/**
 * Correlated-подзапрос последнего НЕ отменённого выполнения правила:
 * ORDER BY performed_at DESC, id DESC (детерминированный tie-break),
 * NOT EXISTS по maintenance_void (прецедент VOIDED-исключения RB-FIN2).
 */
const LAST_PERFORMED_SUBQUERY =
  '(SELECT ev.performed_at FROM maintenance_event ev'
  + ' WHERE ev.maintenance_rule_id = r.id'
  + ' AND NOT EXISTS (SELECT 1 FROM maintenance_void v WHERE v.maintenance_event_id = ev.id)'
  + ' ORDER BY ev.performed_at DESC, ev.id DESC LIMIT 1)';

const SELECT_ACTIVE_RULE_VIEWS_SQL =
  `SELECT ${RULE_COLUMNS}, e.name AS equipment_name, e.deleted_at AS equipment_deleted_at,`
  + ` ${LAST_PERFORMED_SUBQUERY} AS last_performed_at`
  + ' FROM maintenance_rule r JOIN equipment e ON e.id = r.equipment_id'
  + ' WHERE r.deleted_at IS NULL'
  + ' ORDER BY r.created_at ASC, r.id ASC';

const SELECT_ACTIVE_RULE_VIEW_BY_ID_SQL =
  `SELECT ${RULE_COLUMNS}, e.name AS equipment_name, e.deleted_at AS equipment_deleted_at,`
  + ` ${LAST_PERFORMED_SUBQUERY} AS last_performed_at`
  + ' FROM maintenance_rule r JOIN equipment e ON e.id = r.equipment_id'
  + ' WHERE r.id = ? AND r.deleted_at IS NULL';

const SELECT_RULE_BY_ID_SQL =
  `SELECT ${RULE_COLUMNS} FROM maintenance_rule r WHERE r.id = ?`;

const SELECT_EVENT_BY_ID_SQL =
  `SELECT ${EVENT_COLUMNS} FROM maintenance_event ev WHERE ev.id = ?`;

const SELECT_VOID_BY_EVENT_SQL =
  'SELECT op_id FROM maintenance_void WHERE maintenance_event_id = ?';

const SELECT_EVENT_VIEWS_BY_RULE_SQL =
  `SELECT ${EVENT_COLUMNS}, v.op_id AS void_op_id`
  + ' FROM maintenance_event ev'
  + ' LEFT JOIN maintenance_void v ON v.maintenance_event_id = ev.id'
  + ' WHERE ev.maintenance_rule_id = ?'
  + ' ORDER BY ev.performed_at DESC, ev.id DESC';

const SELECT_EVENT_VIEWS_BY_EQUIPMENT_SQL =
  `SELECT ${EVENT_COLUMNS}, v.op_id AS void_op_id`
  + ' FROM maintenance_event ev'
  + ' LEFT JOIN maintenance_void v ON v.maintenance_event_id = ev.id'
  + ' WHERE ev.equipment_id = ?'
  + ' ORDER BY ev.performed_at DESC, ev.id DESC';

const SELECT_EQUIPMENT_DELETED_AT_SQL =
  'SELECT deleted_at FROM equipment WHERE id = ?';

const INSERT_RULE_SQL =
  'INSERT INTO maintenance_rule (id, equipment_id, rule_type, interval_days, created_at, updated_at, deleted_at)'
  + ' VALUES (?, ?, ?, ?, ?, ?, NULL)';

const INSERT_EVENT_SQL =
  'INSERT INTO maintenance_event (id, maintenance_rule_id, equipment_id, performed_at, notes, created_at)'
  + ' VALUES (?, ?, ?, ?, ?, ?)';

const INSERT_VOID_SQL =
  'INSERT INTO maintenance_void (op_id, correction_of, maintenance_event_id, occurred_at, device_id, reason)'
  + ' VALUES (?, ?, ?, ?, ?, ?)';

const UPDATE_RULE_INTERVAL_SQL =
  'UPDATE maintenance_rule SET interval_days = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL';

const TOMBSTONE_RULE_SQL =
  'UPDATE maintenance_rule SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL';

/** Строка таблицы maintenance_rule (доменный порядок колонок). */
interface MaintenanceRuleRow {
  id: string;
  equipment_id: string;
  rule_type: string;
  interval_days: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

/** Строка view правила: rule + equipment + последнее не-отменённое выполнение. */
interface MaintenanceRuleViewRow extends MaintenanceRuleRow {
  equipment_name: string;
  equipment_deleted_at: string | null;
  last_performed_at: string | null;
}

/** Строка таблицы maintenance_event. */
interface MaintenanceEventRow {
  id: string;
  maintenance_rule_id: string;
  equipment_id: string;
  performed_at: string;
  notes: string | null;
  created_at: string;
}

/** Строка view события: событие + флаг отмены (void_op_id). */
interface MaintenanceEventViewRow extends MaintenanceEventRow {
  void_op_id: string | null;
}

/** Строка таблицы maintenance_void. */
interface MaintenanceVoidRow {
  op_id: string;
  correction_of: string;
  maintenance_event_id: string;
  occurred_at: string;
  device_id: string;
  reason: string | null;
}

/** Гидратация maintenance_rule из строки БД (валидация + доменный тип). */
function rowToMaintenanceRule(row: MaintenanceRuleRow): MaintenanceRule {
  const rule: MaintenanceRule = {
    id: row.id,
    equipment_id: row.equipment_id,
    rule_type: row.rule_type as MaintenanceRule['rule_type'],
    interval_days: row.interval_days,
    created_at: row.created_at,
    updated_at: row.updated_at,
    deleted_at: row.deleted_at,
  };
  validateMaintenanceRule(rule);
  return rule;
}

/** Гидратация maintenance_event из строки БД (валидация + доменный тип). */
function rowToMaintenanceEvent(row: MaintenanceEventRow): MaintenanceEvent {
  const event: MaintenanceEvent = {
    id: row.id,
    maintenance_rule_id: row.maintenance_rule_id,
    equipment_id: row.equipment_id,
    performed_at: row.performed_at,
    notes: row.notes,
    created_at: row.created_at,
  };
  validateMaintenanceEvent(event);
  return event;
}

/** Гидратация maintenance_void из строки БД (валидация + доменный тип). */
function rowToMaintenanceVoid(row: MaintenanceVoidRow): MaintenanceVoid {
  const voidRow: MaintenanceVoid = {
    op_id: row.op_id,
    correction_of: row.correction_of,
    maintenance_event_id: row.maintenance_event_id,
    occurred_at: row.occurred_at,
    device_id: row.device_id,
    reason: row.reason,
  };
  validateMaintenanceVoid(voidRow);
  return voidRow;
}

/**
 * Расчёт view правила: статус и next_due из последнего не-отменённого
 * выполнения и интервала (injected clock — nowIso вызывающего слоя).
 */
function toRuleView(
  row: MaintenanceRuleViewRow,
  nowIso: string,
): MaintenanceRuleView {
  const rule = rowToMaintenanceRule(row);
  return {
    rule,
    equipment_name: row.equipment_name,
    equipment_deleted: row.equipment_deleted_at !== null,
    last_performed_at: row.last_performed_at,
    next_due_at: nextDueAt(row.last_performed_at, rule.interval_days, nowIso),
    status: ruleStatus(row.last_performed_at, rule.interval_days, nowIso),
  };
}

/** MaintenanceRepository: правила обслуживания, события и их отмены. */
export class MaintenanceRepository {
  private readonly db: CoffeeCalendarDatabase;
  private readonly randomSource: RandomSource;
  private readonly nowIso: () => string;

  constructor(options: MaintenanceRepositoryOptions) {
    this.db = options.db;
    this.randomSource = options.randomSource;
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
  }

  /**
   * Создание правила (бриф §6): UUIDv7, транзакция, валидация контекста —
   * Equipment должен существовать и быть активным (deleted_at IS NULL,
   * EQ-6/EQ-15: tombstone Equipment не каскадирует, но новое правило на
   * tombstone создать нельзя).
   */
  async createRule(input: NewMaintenanceRuleInput): Promise<MaintenanceRule> {
    validateNewMaintenanceRuleInput(input);
    return this.db.transaction(async (scope) => {
      const equipmentRow = await scope.getFirstAsync<{ deleted_at: string | null }>(
        SELECT_EQUIPMENT_DELETED_AT_SQL,
        [input.equipment_id],
      );
      if (equipmentRow === null) {
        throw new MaintenanceRepositoryError(
          'EQUIPMENT_NOT_FOUND',
          `equipment '${input.equipment_id}' не найдено`,
        );
      }
      if (!equipmentActiveForLink(equipmentRow)) {
        throw new MaintenanceRepositoryError(
          'EQUIPMENT_NOT_ACTIVE',
          `equipment '${input.equipment_id}' помечено удалённым (EQ-15): правило на tombstone создать нельзя`,
        );
      }

      const ruleId = await generateUuidV7(this.randomSource);
      const createdAt = this.nowIso();
      validateMaintenanceRuleCreationContext({
        ruleId,
        equipmentId: input.equipment_id,
        nowIso: createdAt,
      });

      const rule: MaintenanceRule = {
        id: ruleId,
        equipment_id: input.equipment_id,
        rule_type: input.rule_type,
        interval_days: input.interval_days,
        created_at: createdAt,
        updated_at: createdAt,
        deleted_at: null,
      };

      await scope.runAsync(INSERT_RULE_SQL, [
        rule.id,
        rule.equipment_id,
        rule.rule_type,
        rule.interval_days,
        rule.created_at,
        rule.updated_at,
      ]);
      return rule;
    });
  }

  /**
   * Изменение правила (бриф §6): только interval_days (в схеме нет
   * редактируемых текстовых полей — finding F-2); equipment_id и
   * rule_type неизменяемы (EQ-12); updated_at проставляется. Правило
   * с tombstone не изменяется.
   */
  async updateRule(id: string, input: MaintenanceRuleUpdateInput): Promise<MaintenanceRule> {
    validateMaintenanceRuleUpdateInput(input);
    if (!Object.prototype.hasOwnProperty.call(input, 'interval_days')) {
      throw new MaintenanceValidationError(
        'MAINTENANCE_INTERVAL_INVALID',
        'update: требуется interval_days (единственное редактируемое поле правила в срезе)',
      );
    }
    return this.db.transaction(async (scope) => {
      const row = await scope.getFirstAsync<MaintenanceRuleRow>(
        SELECT_RULE_BY_ID_SQL,
        [id],
      );
      if (row === null) {
        throw new MaintenanceRepositoryError(
          'MAINTENANCE_RULE_NOT_FOUND',
          `maintenance_rule '${id}' не найдено`,
        );
      }
      const current = rowToMaintenanceRule(row);
      if (current.deleted_at !== null) {
        throw new MaintenanceRepositoryError(
          'MAINTENANCE_RULE_ARCHIVED',
          `maintenance_rule '${id}' архивировано (tombstone): изменение не поддерживается`,
        );
      }
      validateMaintenanceRuleMutationContext({ nowIso: this.nowIso() });

      if (current.interval_days !== input.interval_days) {
        const updatedAt = this.nowIso();
        await scope.runAsync(UPDATE_RULE_INTERVAL_SQL, [
          input.interval_days as number,
          updatedAt,
          id,
        ]);
        return { ...current, interval_days: input.interval_days as number, updated_at: updatedAt };
      }
      // Интервал не изменился — запись не трогаем (updated_at сохраняется).
      return current;
    });
  }

  /**
   * Архивирование правила (tombstone, бриф §6): deleted_at проставляется;
   * физическое удаление запрещено триггером maintenance_rule_no_physical_delete.
   * Повторная архивация отклоняется (прецедент EQUIPMENT_ALREADY_DELETED).
   */
  async tombstoneRule(id: string): Promise<MaintenanceRule> {
    return this.db.transaction(async (scope) => {
      const row = await scope.getFirstAsync<MaintenanceRuleRow>(
        SELECT_RULE_BY_ID_SQL,
        [id],
      );
      if (row === null) {
        throw new MaintenanceRepositoryError(
          'MAINTENANCE_RULE_NOT_FOUND',
          `maintenance_rule '${id}' не найдено`,
        );
      }
      const current = rowToMaintenanceRule(row);
      if (current.deleted_at !== null) {
        throw new MaintenanceRepositoryError(
          'MAINTENANCE_RULE_ALREADY_ARCHIVED',
          `maintenance_rule '${id}': tombstone уже установлен (О-1/EQ-10)`,
        );
      }
      const deletedAt = this.nowIso();
      await scope.runAsync(TOMBSTONE_RULE_SQL, [deletedAt, id]);
      return { ...current, deleted_at: deletedAt };
    });
  }

  /**
   * Активные правила (deleted_at IS NULL) с расчётным состоянием:
   * последнее не-отменённое выполнение, next_due, статус (бриф §6).
   * Tombstone equipment правило не скрывает (EQ-15): view приходит с
   * equipment_deleted = true.
   */
  async listActiveRules(): Promise<MaintenanceRuleView[]> {
    const nowIso = this.nowIso();
    const rows = await this.db.getAll<MaintenanceRuleViewRow>(
      SELECT_ACTIVE_RULE_VIEWS_SQL,
    );
    return rows.map((row) => toRuleView(row, nowIso));
  }

  /** Активное правило по id с расчётным состоянием; иначе MAINTENANCE_RULE_NOT_FOUND. */
  async getActiveRule(id: string): Promise<MaintenanceRuleView> {
    const nowIso = this.nowIso();
    const row = await this.db.getFirst<MaintenanceRuleViewRow>(
      SELECT_ACTIVE_RULE_VIEW_BY_ID_SQL,
      [id],
    );
    if (row === null) {
      throw new MaintenanceRepositoryError(
        'MAINTENANCE_RULE_NOT_FOUND',
        `активное maintenance_rule '${id}' не найдено`,
      );
    }
    return toRuleView(row, nowIso);
  }

  /**
   * Событие выполнения (бриф §6): транзакция, append-only вставка;
   * equipment_id денормализуется из правила; состояние правила не
   * mirror-копируется — пересчитывается из событий при чтении.
   * Архивированное правило нового события не принимает (finding F-3).
   */
  async createEvent(input: NewMaintenanceEventInput): Promise<MaintenanceEvent> {
    validateNewMaintenanceEventInput(input);
    return this.db.transaction(async (scope) => {
      const row = await scope.getFirstAsync<MaintenanceRuleRow>(
        SELECT_RULE_BY_ID_SQL,
        [input.maintenance_rule_id],
      );
      if (row === null) {
        throw new MaintenanceRepositoryError(
          'MAINTENANCE_RULE_NOT_FOUND',
          `maintenance_rule '${input.maintenance_rule_id}' не найдено`,
        );
      }
      if (row.deleted_at !== null) {
        throw new MaintenanceRepositoryError(
          'MAINTENANCE_RULE_ARCHIVED',
          `maintenance_rule '${input.maintenance_rule_id}' архивировано: событие не фиксируется`,
        );
      }

      const eventId = await generateUuidV7(this.randomSource);
      const createdAt = this.nowIso();
      validateMaintenanceEventCreationContext({ eventId, nowIso: createdAt });

      const event: MaintenanceEvent = {
        id: eventId,
        maintenance_rule_id: row.id,
        equipment_id: row.equipment_id,
        performed_at: input.performed_at,
        notes: input.notes ?? null,
        created_at: createdAt,
      };

      await scope.runAsync(INSERT_EVENT_SQL, [
        event.id,
        event.maintenance_rule_id,
        event.equipment_id,
        event.performed_at,
        event.notes,
        event.created_at,
      ]);
      return event;
    });
  }

  /**
   * Отмена события (бриф §6): вставка строки maintenance_void (UNIQUE на
   * событие — повторная отмена отклоняется, MAINTENANCE_EVENT_ALREADY_VOIDED);
   * событие НЕ изменяется и НЕ удаляется (append-only, Q2=(a)); device_id
   * и occurred_at входят во вход (B-11, finding F-1).
   */
  async voidEvent(eventId: string, input: NewMaintenanceVoidInput): Promise<MaintenanceVoid> {
    validateNewMaintenanceVoidInput(input);
    return this.db.transaction(async (scope) => {
      const eventRow = await scope.getFirstAsync<MaintenanceEventRow>(
        SELECT_EVENT_BY_ID_SQL,
        [eventId],
      );
      if (eventRow === null) {
        throw new MaintenanceRepositoryError(
          'MAINTENANCE_EVENT_NOT_FOUND',
          `maintenance_event '${eventId}' не найдено`,
        );
      }
      const existingVoid = await scope.getFirstAsync<{ op_id: string }>(
        SELECT_VOID_BY_EVENT_SQL,
        [eventId],
      );
      if (existingVoid !== null) {
        throw new MaintenanceRepositoryError(
          'MAINTENANCE_EVENT_ALREADY_VOIDED',
          `maintenance_event '${eventId}' уже отменено (maintenance_void '${existingVoid.op_id}')`,
        );
      }

      const opId = await generateUuidV7(this.randomSource);
      const voidRow: MaintenanceVoid = {
        op_id: opId,
        correction_of: eventId,
        maintenance_event_id: eventId,
        occurred_at: input.occurred_at,
        device_id: input.device_id,
        reason: input.reason ?? null,
      };

      await scope.runAsync(INSERT_VOID_SQL, [
        voidRow.op_id,
        voidRow.correction_of,
        voidRow.maintenance_event_id,
        voidRow.occurred_at,
        voidRow.device_id,
        voidRow.reason,
      ]);
      return voidRow;
    });
  }

  /** События правила + флаг отмены (новые первыми). */
  async listEventsByRule(ruleId: string): Promise<MaintenanceEventView[]> {
    const rows = await this.db.getAll<MaintenanceEventViewRow>(
      SELECT_EVENT_VIEWS_BY_RULE_SQL,
      [ruleId],
    );
    return rows.map(rowToEventView);
  }

  /** События оборудования + флаг отмены (новые первыми). */
  async listEventsByEquipment(equipmentId: string): Promise<MaintenanceEventView[]> {
    const rows = await this.db.getAll<MaintenanceEventViewRow>(
      SELECT_EVENT_VIEWS_BY_EQUIPMENT_SQL,
      [equipmentId],
    );
    return rows.map(rowToEventView);
  }
}

/** Гидратация view события: доменное событие + флаг отмены. */
function rowToEventView(row: MaintenanceEventViewRow): MaintenanceEventView {
  return {
    event: rowToMaintenanceEvent(row),
    voided: row.void_op_id !== null,
  };
}