/**
 * Repository-слой Equipment (RB-EQ1, план /tmp/coffee-calendar-rb-eq1-plan.md
 * §3.3): единственная точка доступа к таблице equipment (миграция 005) и к
 * связям приготовления ↔ equipment (brew_session_equipment, миграция 006 —
 * RB-EQ3, только чтение listByBrewSession; запись связей — в
 * BrewSessionRepository.create).
 *
 * Мутации — в одной транзакции db.transaction() (образец
 * inventory/recipe repository): проверка состояния и запись атомарны.
 * UUIDv7 и время задаёт repository-слой (домен получает готовый
 * контекст). Физическое удаление не предоставляется — триггер 005
 * equipment_no_physical_delete блокирует DELETE на уровне БД (О-1/EQ-10);
 * единственный способ «удаления» — tombstone deleted_at, восстановление
 * tombstone не поддерживается (EQ-10).
 *
 * type_code неизменяем (О-14/EQ-12): UPDATE-SQL не содержит type_code,
 * вход обновления не принимает type_code (compile-time + runtime).
 * Чтения — direct read (образец inventory: getFirst/getAll); порядок
 * listActiveEquipment детерминирован: type_code ASC, name ASC, id ASC.
 */

import type { CoffeeCalendarDatabase } from '../db/database-layer';
import type { SQLiteBindParams } from '../db/types';
import type {
  BrewSessionEquipmentLinkView,
  Equipment,
  EquipmentSettings,
  EquipmentTypeCode,
  EquipmentUpdateInput,
  NewEquipmentInput,
} from '../domain/equipment/types';
import {
  validateEquipment,
  validateEquipmentCreationContext,
  validateEquipmentMutationContext,
  validateEquipmentUpdateInput,
  validateNewEquipmentInput,
} from '../domain/equipment/validation';
import { generateUuidV7, type RandomSource } from '../domain/recipe/uuid';

/** Коды ошибок repository-слоя Equipment (конвенция errors.ts). */
export type EquipmentRepositoryErrorCode =
  | 'EQUIPMENT_NOT_FOUND'
  | 'EQUIPMENT_ALREADY_DELETED'
  /** Повреждённый JSON settings в строке БД (целостность данных). */
  | 'EQUIPMENT_SETTINGS_CORRUPT';

/** Типизированная ошибка repository-слоя Equipment (образец InventoryRepositoryError). */
export class EquipmentRepositoryError extends Error {
  readonly code: EquipmentRepositoryErrorCode;

  constructor(code: EquipmentRepositoryErrorCode, message: string) {
    super(message);
    this.name = 'EquipmentRepositoryError';
    this.code = code;
  }
}

export interface EquipmentRepositoryOptions {
  readonly db: CoffeeCalendarDatabase;
  readonly randomSource: RandomSource;
  /** Источник текущего времени (UTC ISO 8601); по умолчанию new Date(). */
  readonly nowIso?: () => string;
}

/** Колонки equipment в доменном порядке (единый список для SELECT/INSERT). */
const EQUIPMENT_COLUMNS =
  'id, type_code, name, manufacturer, model, purchased_at, notes, settings,'
  + ' version, created_at, updated_at, deleted_at';

const SELECT_EQUIPMENT_BY_ID_SQL =
  `SELECT ${EQUIPMENT_COLUMNS} FROM equipment WHERE id = ?`;

const SELECT_EQUIPMENT_ACTIVE_BY_ID_SQL =
  `SELECT ${EQUIPMENT_COLUMNS} FROM equipment WHERE id = ? AND deleted_at IS NULL`;

/**
 * Детерминированный порядок активных записей (план §3.3):
 * type_code ASC, name ASC, id ASC — id как тай-брейкер гарантирует
 * тотальность порядка при равных type_code/name.
 */
const SELECT_EQUIPMENT_ACTIVE_SQL =
  `SELECT ${EQUIPMENT_COLUMNS} FROM equipment`
  + ' WHERE deleted_at IS NULL ORDER BY type_code ASC, name ASC, id ASC';

/**
 * Tombstone-записи (deleted_at IS NOT NULL) для read-only отображения
 * (RB-EQ2 §8.2; прецедент inventory-repository.listDeletedLots): порядок
 * deleted_at DESC, id ASC — свежие удаления сверху, id как тай-брейкер.
 */
const SELECT_EQUIPMENT_DELETED_SQL =
  `SELECT ${EQUIPMENT_COLUMNS} FROM equipment`
  + ' WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC, id ASC';

/**
 * Связи приготовления ↔ equipment для сессии (RB-EQ3, EQ-9):
 * JOIN equipment БЕЗ фильтра deleted_at — tombstone-оборудование видно
 * (карточка «Удалено»). Порядок — ORDER BY bse.id ASC (UUIDv7 = порядок
 * вставки). equipment_id — из связи; атрибуты — из equipment.
 */
const SELECT_BREW_SESSION_EQUIPMENT_LINKS_SQL = `
  SELECT
    bse.equipment_id AS equipment_id,
    e.name AS name,
    e.type_code AS type_code,
    e.manufacturer AS manufacturer,
    e.model AS model,
    e.deleted_at AS deleted_at
  FROM brew_session_equipment bse
  JOIN equipment e ON e.id = bse.equipment_id
  WHERE bse.brew_session_id = ?
  ORDER BY bse.id ASC`;

const INSERT_EQUIPMENT_SQL =
  'INSERT INTO equipment'
  + ' (id, type_code, name, manufacturer, model, purchased_at, notes, settings,'
  + ' version, created_at, updated_at, deleted_at)'
  + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

/**
 * UPDATE equipment: type_code НЕ включён (О-14/EQ-12 — неизменяем с
 * момента создания; неизменяемость обеспечена и SQL-поверхностью).
 */
const UPDATE_EQUIPMENT_SQL =
  'UPDATE equipment SET name = ?, manufacturer = ?, model = ?,'
  + ' purchased_at = ?, notes = ?, settings = ?, version = ?, updated_at = ?,'
  + ' deleted_at = ? WHERE id = ?';

/** Строка equipment из SQLite: settings — JSON-текст (или NULL). */
type EquipmentRow = Omit<Equipment, 'settings'> & { settings: string | null };

/**
 * Разбор JSON settings из колонки БД: null — absence; иначе — объект
 * (не массив, не примитив). Повреждённый JSON — ошибка целостности
 * (запись валидирована перед INSERT; повреждение возможно только при
 * внешнем вмешательстве). UUID id в сообщении безопасен для
 * диагностики (не пользовательский текст, Stage 4.1 §8).
 */
export function parseEquipmentSettings(
  json: string | null,
  id: string,
): EquipmentSettings | null {
  if (json === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new EquipmentRepositoryError(
      'EQUIPMENT_SETTINGS_CORRUPT',
      `settings: повреждённый JSON (id: ${id})`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new EquipmentRepositoryError(
      'EQUIPMENT_SETTINGS_CORRUPT',
      `settings: JSON не является объектом (id: ${id})`,
    );
  }
  return parsed as EquipmentSettings;
}

/** Гидратация строки equipment с полной доменной валидацией (§1.3.1). */
function rowToEquipment(row: EquipmentRow): Equipment {
  const equipment: Equipment = {
    ...row,
    settings: parseEquipmentSettings(row.settings, row.id),
  };
  validateEquipment(equipment);
  return equipment;
}

/**
 * Строка связи brew_session_equipment ↔ equipment из JOIN-SELECT (RB-EQ3).
 * type_code — TEXT в БД, кастуется в EquipmentTypeCode (каталог валиден по
 * инвариантам миграции 005 + доменной валидации equipment).
 */
interface BrewSessionEquipmentLinkRow {
  equipment_id: string;
  name: string;
  type_code: string;
  manufacturer: string | null;
  model: string | null;
  deleted_at: string | null;
}

/** Строка JOIN-SELECT → view-тип BrewSessionEquipmentLinkView (EQ-9). */
function rowToBrewSessionEquipmentLinkView(
  row: BrewSessionEquipmentLinkRow,
): BrewSessionEquipmentLinkView {
  return {
    equipment_id: row.equipment_id,
    name: row.name,
    type_code: row.type_code as EquipmentTypeCode,
    manufacturer: row.manufacturer,
    model: row.model,
    deleted_at: row.deleted_at,
  };
}

/** settings → JSON-текст колонки (null — absence). */
function settingsToJson(settings: EquipmentSettings | null): string | null {
  return settings === null ? null : JSON.stringify(settings);
}

/** Параметры INSERT equipment. */
function equipmentInsertParams(equipment: Equipment): SQLiteBindParams {
  return [
    equipment.id,
    equipment.type_code,
    equipment.name,
    equipment.manufacturer,
    equipment.model,
    equipment.purchased_at,
    equipment.notes,
    settingsToJson(equipment.settings),
    equipment.version,
    equipment.created_at,
    equipment.updated_at,
    equipment.deleted_at,
  ];
}

/** Параметры UPDATE equipment (используется update и tombstone). */
function equipmentUpdateParams(equipment: Equipment): SQLiteBindParams {
  return [
    equipment.name,
    equipment.manufacturer,
    equipment.model,
    equipment.purchased_at,
    equipment.notes,
    settingsToJson(equipment.settings),
    equipment.version,
    equipment.updated_at,
    equipment.deleted_at,
    equipment.id,
  ];
}

/**
 * Repository-слой Equipment: единицы оборудования (класс A). Все
 * мутации атомарны; UUIDv7 и время задаёт repository-слой (доменный
 * слой получает готовый контекст). Физическое удаление невозможно
 * (триггер 005); tombstone — единственный способ «удаления» (О-1/EQ-10).
 */
export class EquipmentRepository {
  private readonly db: CoffeeCalendarDatabase;

  private readonly randomSource: RandomSource;

  private readonly nowIso: () => string;

  constructor(options: EquipmentRepositoryOptions) {
    this.db = options.db;
    this.randomSource = options.randomSource;
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
  }

  /**
   * Создание Equipment: UUIDv7 id и время — до обращения к БД;
   * version = 1, created_at = updated_at, deleted_at = NULL (класс A);
   * INSERT — в транзакции. Вход валидируется доменом (О-2/О-3/Q4/Q5).
   */
  async createEquipment(input: NewEquipmentInput): Promise<Equipment> {
    const equipmentId = await generateUuidV7(this.randomSource);
    const nowIso = this.nowIso();
    validateEquipmentCreationContext({ equipmentId, nowIso });
    validateNewEquipmentInput(input);

    const equipment: Equipment = {
      id: equipmentId,
      type_code: input.type_code,
      name: input.name,
      manufacturer: input.manufacturer ?? null,
      model: input.model ?? null,
      purchased_at: input.purchased_at ?? null,
      notes: input.notes ?? null,
      settings: input.settings ?? null,
      version: 1,
      created_at: nowIso,
      updated_at: nowIso,
      deleted_at: null,
    };
    validateEquipment(equipment);

    await this.db.transaction(async (scope) => {
      await scope.runAsync(INSERT_EQUIPMENT_SQL, equipmentInsertParams(equipment));
    });

    return equipment;
  }

  /**
   * Обновление Equipment: изменяются только name/manufacturer/model/
   * purchased_at/notes/settings (план §3.3); type_code НЕ принимается
   * (О-14/EQ-12). undefined — поле не изменяется; null — очистить
   * nullable-поле. version инкрементируется, updated_at — текущее
   * время. Tombstone-запись — EQUIPMENT_ALREADY_DELETED (EQ-10).
   */
  async updateEquipment(id: string, input: EquipmentUpdateInput): Promise<Equipment> {
    return this.db.transaction(async (scope) => {
      const row = await scope.getFirstAsync<EquipmentRow>(
        SELECT_EQUIPMENT_BY_ID_SQL,
        [id],
      );
      if (row === null) {
        throw new EquipmentRepositoryError(
          'EQUIPMENT_NOT_FOUND',
          `equipment '${id}' не найдено`,
        );
      }
      const current = rowToEquipment(row);
      if (current.deleted_at !== null) {
        throw new EquipmentRepositoryError(
          'EQUIPMENT_ALREADY_DELETED',
          'equipment: tombstone-запись не изменяется (О-1/EQ-10)',
        );
      }
      validateEquipmentUpdateInput(input, current.type_code);
      const nowIso = this.nowIso();
      validateEquipmentMutationContext({ nowIso });

      const updated: Equipment = {
        ...current,
        name: input.name !== undefined ? input.name : current.name,
        manufacturer: input.manufacturer !== undefined
          ? input.manufacturer ?? null
          : current.manufacturer,
        model: input.model !== undefined ? input.model ?? null : current.model,
        purchased_at: input.purchased_at !== undefined
          ? input.purchased_at ?? null
          : current.purchased_at,
        notes: input.notes !== undefined ? input.notes ?? null : current.notes,
        settings: input.settings !== undefined
          ? input.settings ?? null
          : current.settings,
        version: current.version + 1,
        updated_at: nowIso,
      };
      validateEquipment(updated);
      await scope.runAsync(UPDATE_EQUIPMENT_SQL, equipmentUpdateParams(updated));
      return updated;
    });
  }

  /**
   * Tombstone Equipment (deleted_at = текущее время): единственный
   * способ «удаления» (О-1/EQ-10). Физический DELETE невозможен —
   * триггер 005 equipment_no_physical_delete. Tombstone окончателен:
   * повторный tombstone — EQUIPMENT_ALREADY_DELETED; восстановление
   * не поддерживается (метода restore нет). version инкрементируется.
   */
  async tombstoneEquipment(id: string): Promise<Equipment> {
    return this.db.transaction(async (scope) => {
      const row = await scope.getFirstAsync<EquipmentRow>(
        SELECT_EQUIPMENT_BY_ID_SQL,
        [id],
      );
      if (row === null) {
        throw new EquipmentRepositoryError(
          'EQUIPMENT_NOT_FOUND',
          `equipment '${id}' не найдено`,
        );
      }
      const current = rowToEquipment(row);
      if (current.deleted_at !== null) {
        throw new EquipmentRepositoryError(
          'EQUIPMENT_ALREADY_DELETED',
          'equipment: tombstone уже установлен (О-1/EQ-10, восстановление не поддерживается)',
        );
      }
      const nowIso = this.nowIso();
      validateEquipmentMutationContext({ nowIso });
      const deleted: Equipment = {
        ...current,
        version: current.version + 1,
        updated_at: nowIso,
        deleted_at: nowIso,
      };
      validateEquipment(deleted);
      await scope.runAsync(UPDATE_EQUIPMENT_SQL, equipmentUpdateParams(deleted));
      return deleted;
    });
  }

  /**
   * Активный Equipment по id (deleted_at IS NULL): EQ-6 — связь
   * создаётся только с активным Equipment. Tombstone —
   * EQUIPMENT_NOT_FOUND (для чтения tombstone — getEquipmentByIdIncludingTombstone,
   * EQ-9).
   */
  async getActiveEquipment(id: string): Promise<Equipment> {
    const row = await this.db.getFirst<EquipmentRow>(
      SELECT_EQUIPMENT_ACTIVE_BY_ID_SQL,
      [id],
    );
    if (row === null) {
      throw new EquipmentRepositoryError(
        'EQUIPMENT_NOT_FOUND',
        `активное equipment '${id}' не найдено`,
      );
    }
    return rowToEquipment(row);
  }

  /**
   * Список активных Equipment (deleted_at IS NULL) в детерминированном
   * порядке type_code ASC, name ASC, id ASC (план §3.3).
   */
  async listActiveEquipment(): Promise<Equipment[]> {
    const rows = await this.db.getAll<EquipmentRow>(SELECT_EQUIPMENT_ACTIVE_SQL);
    return rows.map(rowToEquipment);
  }

  /**
   * Список tombstone-оборудования (deleted_at IS NOT NULL) в порядке
   * deleted_at DESC, id ASC (RB-EQ2; прецедент listDeletedLots).
   * Read-only: гидратация тем же row-mapper'ом, что и listActiveEquipment.
   */
  async listDeletedEquipment(): Promise<Equipment[]> {
    const rows = await this.db.getAll<EquipmentRow>(SELECT_EQUIPMENT_DELETED_SQL);
    return rows.map(rowToEquipment);
  }

  /**
   * Equipment по id INCLUDING tombstone (EQ-9 — данные для
   * отображения tombstone-оборудования; UI — RB-EQ2). Отсутствующий
   * id — EQUIPMENT_NOT_FOUND.
   */
  async getEquipmentByIdIncludingTombstone(id: string): Promise<Equipment> {
    const row = await this.db.getFirst<EquipmentRow>(
      SELECT_EQUIPMENT_BY_ID_SQL,
      [id],
    );
    if (row === null) {
      throw new EquipmentRepositoryError(
        'EQUIPMENT_NOT_FOUND',
        `equipment '${id}' не найдено`,
      );
    }
    return rowToEquipment(row);
  }

  /**
   * Связи equipment для приготовления (brew_session_id) — RB-EQ3, EQ-9.
   * JOIN equipment без фильтра deleted_at: tombstone-оборудование видно
   * (deleted_at !== null → бейдж «Удалено» в UI). Порядок — ORDER BY
   * bse.id ASC (UUIDv7 = порядок вставки связи). Неизвестная сессия →
   * пустой массив (связей нет). settings_snapshot в view не включается
   * (UI показывает текущие атрибуты equipment, EQ-8).
   */
  async listByBrewSession(brewSessionId: string): Promise<BrewSessionEquipmentLinkView[]> {
    const rows = await this.db.getAll<BrewSessionEquipmentLinkRow>(
      SELECT_BREW_SESSION_EQUIPMENT_LINKS_SQL,
      [brewSessionId],
    );
    return rows.map(rowToBrewSessionEquipmentLinkView);
  }
}