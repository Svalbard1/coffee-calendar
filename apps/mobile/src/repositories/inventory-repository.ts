/**
 * Repository-слой Inventory (RB-INV1, план §4): единственная точка
 * доступа к таблицам coffee_lot / inventory_movement (миграция 004).
 *
 * Мутации — в одной транзакции db.transaction() (образец
 * brew-session/recipe repository): проверка состояния и запись
 * атомарны. Идемпотентность (И-10/Б-12): повторная доставка того же
 * op_id не создаёт второе движение; если op_id уже занят другим запросом
 * — MOVEMENT_OP_ID_CONFLICT (молчаливый возврат чужого движения
 * недопустим). Остаток (И-1) вычисляется SQL SUM по журналу и не
 * хранится. Чтения — direct read (образец 003: getById/getFirst).
 *
 * Границы среза: MOVEMENT_CONSUMPTION / списание при чашке (RD-B4 →
 * D-3), stock_conflict (И-8/И-9 → D-3), производная себестоимость
 * (RD-B2) — вне объёма; отрицательный остаток — факт журнала,
 * возвращается как есть (Q3а).
 */

import type { CoffeeCalendarDatabase } from '../db/database-layer';
import type { SQLiteBindParams } from '../db/types';
import {
  createCoffeeLot,
  createInventoryMovement,
  deleteCoffeeLot,
  updateCoffeeLot,
  voidInventoryMovement,
} from '../domain/inventory/inventory-lifecycle';
import type {
  CoffeeLot,
  CoffeeLotUpdateInput,
  InventoryMovement,
  NewCoffeeLotInput,
  NewInventoryMovementInput,
  NewInventoryVoidInput,
} from '../domain/inventory/types';
import {
  validateCoffeeLot,
  validateInventoryMovement,
} from '../domain/inventory/validation';
import { generateUuidV7, type RandomSource } from '../domain/recipe/uuid';

/** Коды ошибок repository-слоя Inventory. */
export type InventoryRepositoryErrorCode =
  | 'LOT_NOT_FOUND'
  | 'LOT_ALREADY_DELETED'
  | 'MOVEMENT_NOT_FOUND'
  | 'ALREADY_VOIDED'
  | 'MOVEMENT_OP_ID_CONFLICT';

/** Типизированная ошибка repository-слоя Inventory (образец BrewSessionRepositoryError). */
export class InventoryRepositoryError extends Error {
  readonly code: InventoryRepositoryErrorCode;

  constructor(code: InventoryRepositoryErrorCode, message: string) {
    super(message);
    this.name = 'InventoryRepositoryError';
    this.code = code;
  }
}

/** Зависимости repository-слоя Inventory. */
export interface InventoryRepositoryOptions {
  readonly db: CoffeeCalendarDatabase;
  readonly randomSource: RandomSource;
  /** Источник текущего времени (UTC ISO 8601); по умолчанию new Date(). */
  readonly nowIso?: () => string;
}

/**
 * Вход атомарного создания партии + движения MOVEMENT_PURCHASE (RB-UI3,
 * Q1=(a)): purchase-факты партии и device_id движения. op_id PURCHASE-движения
 * генерируется ровно один раз внутри метода (Б-12); повторный вызов
 * создаёт новую партию и новое движение (идемпотентность на уровне
 * op_id movements обеспечивает recordMovement, не этот метод).
 */
export interface NewLotWithPurchaseInput {
  readonly lot: NewCoffeeLotInput;
  readonly deviceId: string;
}

/** Результат атомарного создания партии + MOVEMENT_PURCHASE (RB-UI3). */
export interface CreatedLotWithPurchase {
  readonly lot: CoffeeLot;
  readonly movement: InventoryMovement;
}

const SELECT_LOT_COLUMNS =
  'id, name, purchase_weight_g, purchase_price, discount, shipping, currency,'
  + ' purchased_at, version, updated_at, deleted_at';

const SELECT_LOT_BY_ID_SQL =
  `SELECT ${SELECT_LOT_COLUMNS} FROM coffee_lot WHERE id = ?`;

const SELECT_LOT_ACTIVE_SQL =
  `SELECT ${SELECT_LOT_COLUMNS} FROM coffee_lot WHERE deleted_at IS NULL`
  + ' ORDER BY purchased_at DESC, id ASC';

const SELECT_LOT_DELETED_SQL =
  `SELECT ${SELECT_LOT_COLUMNS} FROM coffee_lot WHERE deleted_at IS NOT NULL`
  + ' ORDER BY deleted_at DESC, id ASC';

const INSERT_LOT_SQL =
  'INSERT INTO coffee_lot'
  + ' (id, name, purchase_weight_g, purchase_price, discount, shipping, currency,'
  + ' purchased_at, version, updated_at, deleted_at)'
  + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

const UPDATE_LOT_SQL =
  'UPDATE coffee_lot SET name = ?, version = ?, updated_at = ?, deleted_at = ? WHERE id = ?';

const SELECT_MOVEMENT_COLUMNS =
  'op_id, lot_id, type, quantity_grams, occurred_at, brew_session_id,'
  + ' correction_of, device_id, note';

const SELECT_MOVEMENT_BY_OP_ID_SQL =
  `SELECT ${SELECT_MOVEMENT_COLUMNS} FROM inventory_movement WHERE op_id = ?`;

const SELECT_MOVEMENTS_BY_LOT_SQL =
  `SELECT ${SELECT_MOVEMENT_COLUMNS} FROM inventory_movement WHERE lot_id = ?`
  + ' ORDER BY occurred_at ASC, op_id ASC';

const SELECT_VOID_BY_CORRECTION_SQL =
  'SELECT op_id FROM inventory_movement WHERE correction_of = ?';

const SELECT_BALANCE_SQL =
  'SELECT COALESCE(SUM(quantity_grams), 0) AS balance FROM inventory_movement WHERE lot_id = ?';

const INSERT_MOVEMENT_SQL =
  'INSERT INTO inventory_movement'
  + ' (op_id, lot_id, type, quantity_grams, occurred_at, brew_session_id,'
  + ' correction_of, device_id, note)'
  + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)';

/** Строка coffee_lot из SQLite — структурно совпадает с CoffeeLot. */
type CoffeeLotRow = CoffeeLot;

/** Строка inventory_movement из SQLite — структурно совпадает с InventoryMovement. */
type InventoryMovementRow = InventoryMovement;

/** Гидратация строки партии с полной доменной валидацией (§1.3.1). */
function rowToCoffeeLot(row: CoffeeLotRow): CoffeeLot {
  validateCoffeeLot(row);
  return row;
}

/** Гидратация строки движения с полной доменной валидацией (§1.3.2/§1.4). */
function rowToInventoryMovement(row: InventoryMovementRow): InventoryMovement {
  validateInventoryMovement(row);
  return row;
}

/** Параметры INSERT coffee_lot. */
function lotInsertParams(lot: CoffeeLot): SQLiteBindParams {
  return [
    lot.id,
    lot.name,
    lot.purchase_weight_g,
    lot.purchase_price,
    lot.discount,
    lot.shipping,
    lot.currency,
    lot.purchased_at,
    lot.version,
    lot.updated_at,
    lot.deleted_at,
  ];
}

/** Параметры UPDATE coffee_lot (используется update и tombstone). */
function lotUpdateParams(lot: CoffeeLot): SQLiteBindParams {
  return [lot.name, lot.version, lot.updated_at, lot.deleted_at, lot.id];
}

/** Параметры INSERT inventory_movement. */
function movementInsertParams(movement: InventoryMovement): SQLiteBindParams {
  return [
    movement.op_id,
    movement.lot_id,
    movement.type,
    movement.quantity_grams,
    movement.occurred_at,
    movement.brew_session_id,
    movement.correction_of,
    movement.device_id,
    movement.note,
  ];
}

/**
 * Истекает ли повторный запрос тому же op_id существующему движению
 * (Б-12): идемпотентность требует идентичного запроса; оп_id, занятый
 * другим движением, — конфликт, а не тихий возврат чужого результата.
 */
function isSameMovementRequest(
  existing: InventoryMovement,
  input: NewInventoryMovementInput,
): boolean {
  return (
    existing.lot_id === input.lot_id
    && existing.type === input.type
    && existing.quantity_grams === input.quantity_grams
    && existing.occurred_at === input.occurred_at
    && existing.device_id === input.device_id
    && existing.note === (input.note ?? null)
  );
}

/** То же для запроса компенсации: correction_of + идентичные поля входа. */
function isSameVoidRequest(
  existing: InventoryMovement,
  sourceOpId: string,
  input: NewInventoryVoidInput,
): boolean {
  return (
    existing.type === 'MOVEMENT_VOID'
    && existing.correction_of === sourceOpId
    && existing.quantity_grams === input.quantity_grams
    && existing.occurred_at === input.occurred_at
    && existing.device_id === input.device_id
    && existing.note === (input.note ?? null)
  );
}

/**
 * Repository-слой Inventory: партии (класс A) и журнал движений
 * (класс B, append-only). Все мутации атомарны; UUIDv7 и время задаёт
 * repository-слой (domain-слой получает готовый контекст).
 */
export class InventoryRepository {
  private readonly db: CoffeeCalendarDatabase;

  private readonly randomSource: RandomSource;

  private readonly nowIso: () => string;

  constructor(options: InventoryRepositoryOptions) {
    this.db = options.db;
    this.randomSource = options.randomSource;
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
  }

  /**
   * Создание партии: UUIDv7 id и время — до обращения к БД; INSERT —
   * в транзакции. Purchase-факты фиксируются immutable (N-12/И-13).
   */
  async createLot(input: NewCoffeeLotInput): Promise<CoffeeLot> {
    const lot = createCoffeeLot(input, {
      lotId: await generateUuidV7(this.randomSource),
      nowIso: this.nowIso(),
    });

    await this.db.transaction(async (scope) => {
      await scope.runAsync(INSERT_LOT_SQL, lotInsertParams(lot));
    });

    return lot;
  }

  /**
   * Атомарное создание партии + первого движения MOVEMENT_PURCHASE
   * (RB-UI3, Q1=(a)): одна транзакция db.transaction(); op_id PURCHASE-движения
   * генерируется ровно один раз внутри метода (Б-12); occurred_at =
   * lot.purchased_at (время события покупки), количество = purchase_weight_g.
   * При сбое — полный откат: ни партия, ни движение не остаются
   * (И-2: журнал и партия создаются как единое целое).
   */
  async createLotWithPurchase(input: NewLotWithPurchaseInput): Promise<CreatedLotWithPurchase> {
    const lot = createCoffeeLot(input.lot, {
      lotId: await generateUuidV7(this.randomSource),
      nowIso: this.nowIso(),
    });
    const opId = await generateUuidV7(this.randomSource);
    const movement = createInventoryMovement(
      {
        lot_id: lot.id,
        type: 'MOVEMENT_PURCHASE',
        quantity_grams: lot.purchase_weight_g,
        occurred_at: lot.purchased_at,
        device_id: input.deviceId,
        op_id: opId,
      },
      { opId },
    );

    await this.db.transaction(async (scope) => {
      await scope.runAsync(INSERT_LOT_SQL, lotInsertParams(lot));
      await scope.runAsync(INSERT_MOVEMENT_SQL, movementInsertParams(movement));
    });

    return { lot, movement };
  }

  /** Чтение партии по id (включая tombstone — И-7). LOT_NOT_FOUND, если нет. */
  async getLot(id: string): Promise<CoffeeLot> {
    const row = await this.db.getFirst<CoffeeLotRow>(SELECT_LOT_BY_ID_SQL, [id]);
    if (row === null) {
      throw new InventoryRepositoryError('LOT_NOT_FOUND', `партия '${id}' не найдена`);
    }
    return rowToCoffeeLot(row);
  }

  /**
   * Список активных партий (deleted_at IS NULL), упорядоченный по
   * purchased_at DESC, id ASC. Tombstone-партии не входят.
   */
  async listLots(): Promise<CoffeeLot[]> {
    const rows = await this.db.getAll<CoffeeLotRow>(SELECT_LOT_ACTIVE_SQL);
    return rows.map(rowToCoffeeLot);
  }

  /**
   * Список tombstone-партий (deleted_at IS NOT NULL), свежие сверху
   * (deleted_at DESC, id ASC). Read-only: tombstone сохраняет purchase-факты
   * и журнал движений (И-7).
   */
  async listDeletedLots(): Promise<CoffeeLot[]> {
    const rows = await this.db.getAll<CoffeeLotRow>(SELECT_LOT_DELETED_SQL);
    return rows.map(rowToCoffeeLot);
  }

  /**
   * Обновление партии: изменяется только name (purchase-факты
   * immutable, N-12); version инкрементируется. Tombstone-партия —
   * LOT_ALREADY_DELETED (И-7: удаление необратимо).
   */
  async updateLot(id: string, input: CoffeeLotUpdateInput): Promise<CoffeeLot> {
    return this.db.transaction(async (scope) => {
      const row = await scope.getFirstAsync<CoffeeLotRow>(SELECT_LOT_BY_ID_SQL, [id]);
      if (row === null) {
        throw new InventoryRepositoryError('LOT_NOT_FOUND', `партия '${id}' не найдена`);
      }
      const lot = rowToCoffeeLot(row);
      if (lot.deleted_at !== null) {
        throw new InventoryRepositoryError(
          'LOT_ALREADY_DELETED',
          `партия '${id}' удалена (tombstone, И-7)`,
        );
      }

      const updated = updateCoffeeLot(lot, input, { nowIso: this.nowIso() });
      await scope.runAsync(UPDATE_LOT_SQL, lotUpdateParams(updated));
      return updated;
    });
  }

  /**
   * Tombstone партии (И-7/P-3): физическое удаление запрещено триггером
   * 004; deleted_at = время удаления, version инкрементируется. Журнал
   * движений не затрагивается. Повторное удаление — LOT_ALREADY_DELETED.
   */
  async deleteLot(id: string): Promise<CoffeeLot> {
    return this.db.transaction(async (scope) => {
      const row = await scope.getFirstAsync<CoffeeLotRow>(SELECT_LOT_BY_ID_SQL, [id]);
      if (row === null) {
        throw new InventoryRepositoryError('LOT_NOT_FOUND', `партия '${id}' не найдена`);
      }
      const lot = rowToCoffeeLot(row);
      if (lot.deleted_at !== null) {
        throw new InventoryRepositoryError(
          'LOT_ALREADY_DELETED',
          `партия '${id}' уже удалена (tombstone, И-7)`,
        );
      }

      const deleted = deleteCoffeeLot(lot, { nowIso: this.nowIso() });
      await scope.runAsync(UPDATE_LOT_SQL, lotUpdateParams(deleted));
      return deleted;
    });
  }

  /**
   * Запись движения (append-only, И-4/И-6). Идемпотентность (И-10/Б-12):
   * повторная доставка того же op_id с тем же запросом возвращает
   * существующее движение; op_id, занятый другим запросом —
   * MOVEMENT_OP_ID_CONFLICT. Партия должна существовать (И-2):
   * LOT_NOT_FOUND, если нет.
   */
  async recordMovement(input: NewInventoryMovementInput): Promise<InventoryMovement> {
    // Ключ идемпотентности и UUIDv7 — до обращения к БД (образец 003).
    const opId = input.op_id !== undefined ? input.op_id : await generateUuidV7(this.randomSource);

    return this.db.transaction(async (scope) => {
      // И-10/Б-12: повторная доставка — существующее движение при
      // идентичном запросе; чужой op_id — конфликт.
      const existingRow = await scope.getFirstAsync<InventoryMovementRow>(
        SELECT_MOVEMENT_BY_OP_ID_SQL,
        [opId],
      );
      if (existingRow !== null) {
        const existing = rowToInventoryMovement(existingRow);
        if (!isSameMovementRequest(existing, input)) {
          throw new InventoryRepositoryError(
            'MOVEMENT_OP_ID_CONFLICT',
            `op_id '${opId}' уже занят другим движением (Б-12: идемпотентность требует идентичного запроса)`,
          );
        }
        return existing;
      }

      // И-2: движение принадлежит ровно одной партии; партия должна
      // существовать (tombstone партии движение записывать нельзя —
      // партия удалена, И-7).
      const lotRow = await scope.getFirstAsync<CoffeeLotRow>(SELECT_LOT_BY_ID_SQL, [input.lot_id]);
      if (lotRow === null) {
        throw new InventoryRepositoryError(
          'LOT_NOT_FOUND',
          `партия '${input.lot_id}' не найдена`,
        );
      }
      if (lotRow.deleted_at !== null) {
        throw new InventoryRepositoryError(
          'LOT_ALREADY_DELETED',
          `партия '${input.lot_id}' удалена (tombstone, И-7)`,
        );
      }

      const movement = createInventoryMovement(input, { opId });
      await scope.runAsync(INSERT_MOVEMENT_SQL, movementInsertParams(movement));
      return movement;
    });
  }

  /**
   * Журнал движений партии в хронологическом порядке (occurred_at ASC,
   * op_id ASC — детерминированный порядок при равных временах).
   * Журнал переживает tombstone партии (И-7). LOT_NOT_FOUND, если
   * партии нет.
   */
  async listMovements(lotId: string): Promise<InventoryMovement[]> {
    const lotRow = await this.db.getFirst<CoffeeLotRow>(SELECT_LOT_BY_ID_SQL, [lotId]);
    if (lotRow === null) {
      throw new InventoryRepositoryError('LOT_NOT_FOUND', `партия '${lotId}' не найдена`);
    }
    const rows = await this.db.getAll<InventoryMovementRow>(
      SELECT_MOVEMENTS_BY_LOT_SQL,
      [lotId],
    );
    return rows.map(rowToInventoryMovement);
  }

  /**
   * Остаток партии (И-1/§1.6.1): SUM знаковых quantity_grams журнала —
   * вычисляется, не хранится. Отрицательный результат — факт журнала
   * (D-3/И-8 вне среза), возвращается как есть (Q3а). LOT_NOT_FOUND,
   * если партии нет.
   */
  async getBalance(lotId: string): Promise<number> {
    const lotRow = await this.db.getFirst<CoffeeLotRow>(SELECT_LOT_BY_ID_SQL, [lotId]);
    if (lotRow === null) {
      throw new InventoryRepositoryError('LOT_NOT_FOUND', `партия '${lotId}' не найдена`);
    }
    const row = await this.db.getFirst<{ balance: number }>(SELECT_BALANCE_SQL, [lotId]);
    // SUM без GROUP BY всегда возвращает одну строку (COALESCE → 0 для
    // пустого журнала); row === null практически невозможен, 0 —
    // защитное значение.
    return row?.balance ?? 0;
  }

  /**
   * Компенсирующее движение (MOVEMENT_VOID, §1.4.4/§1.8): знак
   * quantity_grams обязан быть обратен знаку исходного движения (проверяет
   * домен); correction_of = op_id исходного движения; исходное движение
   * не изменяется (И-4/И-6).
   *
   * Ошибки: MOVEMENT_NOT_FOUND — исходное движение отсутствует;
   * ALREADY_VOIDED — исходное движение уже компенсировано (не более
   * одной компенсации на движение); MOVEMENT_OP_ID_CONFLICT — op_id
   * занят другим запросом (Б-12).
   */
  async voidMovement(
    sourceOpId: string,
    input: NewInventoryVoidInput,
  ): Promise<InventoryMovement> {
    return this.db.transaction(async (scope) => {
      const sourceRow = await scope.getFirstAsync<InventoryMovementRow>(
        SELECT_MOVEMENT_BY_OP_ID_SQL,
        [sourceOpId],
      );
      if (sourceRow === null) {
        throw new InventoryRepositoryError(
          'MOVEMENT_NOT_FOUND',
          `движение '${sourceOpId}' не найдено`,
        );
      }
      const source = rowToInventoryMovement(sourceRow);

      // Б-12: повторная доставка — существующее движение при
      // идентичном запросе; чужой op_id — конфликт.
      if (input.op_id !== undefined) {
        const existingRow = await scope.getFirstAsync<InventoryMovementRow>(
          SELECT_MOVEMENT_BY_OP_ID_SQL,
          [input.op_id],
        );
        if (existingRow !== null) {
          const existing = rowToInventoryMovement(existingRow);
          if (!isSameVoidRequest(existing, sourceOpId, input)) {
            throw new InventoryRepositoryError(
              'MOVEMENT_OP_ID_CONFLICT',
              `op_id '${input.op_id}' уже занят другим движением (Б-12: идемпотентность требует идентичного запроса)`,
            );
          }
          return existing;
        }
      }

      // Не более одной компенсации на исходное движение (образец
      // ALREADY_VOIDED из 003).
      const existingVoid = await scope.getFirstAsync<{ op_id: string }>(
        SELECT_VOID_BY_CORRECTION_SQL,
        [sourceOpId],
      );
      if (existingVoid !== null) {
        throw new InventoryRepositoryError(
          'ALREADY_VOIDED',
          `движение '${sourceOpId}' уже скомпенсировано (MOVEMENT_VOID '${existingVoid.op_id}')`,
        );
      }

      const voidOpId = input.op_id !== undefined ? input.op_id : await generateUuidV7(this.randomSource);
      const voidMovement = voidInventoryMovement(source, input, { opId: voidOpId });
      await scope.runAsync(INSERT_MOVEMENT_SQL, movementInsertParams(voidMovement));
      return voidMovement;
    });
  }
}