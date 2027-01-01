/**
 * Тесты InventoryRepository (RB-INV1): партия (класс A) и журнал
 * движений (класс B, append-only) через полный стек Database Layer
 * (CoffeeCalendarDatabase + Migration Runner + реальный SQLite):
 * createLot/updateLot/deleteLot (tombstone И-7), recordMovement
 * (идемпотентность Б-12, И-2), listMovements, getBalance (И-1),
 * voidMovement (ALREADY_VOIDED, компенсация §1.4.4), атомарность.
 *
 * Используется реальный SQLite (node:sqlite) — это НЕ проверка native
 * SQLCipher (подход соответствует тестам DB-слоя проекта).
 */
import { InventoryValidationError } from '../src/domain/inventory/validation';
import type {
  NewCoffeeLotInput,
  NewInventoryMovementInput,
  NewInventoryVoidInput,
} from '../src/domain/inventory/types';
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import type { RawSqlExecutor, SQLiteBindParams, SQLiteRunResult } from '../src/db/types';
import {
  InventoryRepository,
  InventoryRepositoryError,
} from '../src/repositories/inventory-repository';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';

const NOW_ISO = '2026-12-26T10:00:00.000Z';
const LATER_ISO = '2026-12-26T11:00:00.000Z';
// B-11: device_id — UUID любой версии (устройство не генерирует UUIDv7).
const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440000';
const OP_1 = '018f3b2e-7c4a-7abc-8cde-f01234567891';
const OP_2 = '018f3b2e-7c4a-7abc-8cde-f01234567892';
const OP_3 = '018f3b2e-7c4a-7abc-8cde-f01234567893';
const OP_4 = '018f3b2e-7c4a-7abc-8cde-f01234567894';
const OP_5 = '018f3b2e-7c4a-7abc-8cde-f01234567895';
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function makeLotInput(overrides: Partial<NewCoffeeLotInput> = {}): NewCoffeeLotInput {
  return {
    name: 'Партия Эфиопия',
    purchase_weight_g: 1000,
    purchase_price: 120000,
    currency: 'RUB',
    purchased_at: NOW_ISO,
    ...overrides,
  };
}

function makeMovementInput(
  lotId: string,
  overrides: Partial<NewInventoryMovementInput> = {},
): NewInventoryMovementInput {
  return {
    lot_id: lotId,
    type: 'MOVEMENT_PURCHASE',
    quantity_grams: 1000,
    occurred_at: NOW_ISO,
    device_id: DEVICE_ID,
    ...overrides,
  };
}

function makeVoidInput(overrides: Partial<NewInventoryVoidInput> = {}): NewInventoryVoidInput {
  return {
    quantity_grams: -1000,
    occurred_at: LATER_ISO,
    device_id: DEVICE_ID,
    ...overrides,
  };
}

/**
 * Обёртка реального SQLite: делегирует всё NodeSqliteExecutor, но
 * бросает ошибку на N-м совпадении по подстроке SQL (атомарность записи).
 */
class FailOnSqlExecutor implements RawSqlExecutor {
  private readonly delegate: NodeSqliteExecutor;
  private readonly pattern: string;
  private readonly failAt: number;
  private seen = 0;

  constructor(delegate: NodeSqliteExecutor, pattern: string, failAt: number) {
    this.delegate = delegate;
    this.pattern = pattern;
    this.failAt = failAt;
  }

  private shouldFail(sql: string): void {
    if (sql.includes(this.pattern)) {
      this.seen += 1;
      if (this.seen >= this.failAt) {
        throw new Error(`deliberate failure on SQL #${this.seen}: ${this.pattern}`);
      }
    }
  }

  async execAsync(sql: string): Promise<void> {
    this.shouldFail(sql);
    return this.delegate.execAsync(sql);
  }

  async runAsync(sql: string, params?: SQLiteBindParams): Promise<SQLiteRunResult> {
    this.shouldFail(sql);
    return this.delegate.runAsync(sql, params);
  }

  async getFirstAsync<T>(sql: string, params?: SQLiteBindParams): Promise<T | null> {
    return this.delegate.getFirstAsync<T>(sql, params);
  }

  async getAllAsync<T>(sql: string, params?: SQLiteBindParams): Promise<T[]> {
    return this.delegate.getAllAsync<T>(sql, params);
  }

  async closeAsync(): Promise<void> {
    return this.delegate.closeAsync();
  }
}

interface TestRepo {
  db: CoffeeCalendarDatabase;
  repo: InventoryRepository;
  now: { iso: string };
}

async function createTestRepo(): Promise<TestRepo> {
  const secureStore = new FakeSecureStore();
  const keyProvider = new SecureStoreKeyProvider(secureStore, new FakeCsprng());
  const db = new CoffeeCalendarDatabase({
    databaseName: 'inventory-test.db',
    keyProvider,
    migrations: BUILT_IN_MIGRATIONS,
    createExecutor: async () => new ScriptedExecutor(
      new NodeSqliteExecutor(),
      { cipherVersion: '4.5.7', probes: ['readable', 'readable'] },
    ),
    lockTimeoutMs: 1000,
  });
  await db.initialize();
  const now = { iso: NOW_ISO };
  const repo = new InventoryRepository({ db, randomSource: new FakeCsprng(), nowIso: () => now.iso });
  return { db, repo, now };
}

async function countRows(db: CoffeeCalendarDatabase, table: string): Promise<number> {
  const row = await db.getFirst<Record<string, unknown>>(`SELECT COUNT(*) AS cnt FROM ${table}`);
  return Number(row === null ? -1 : row['cnt']);
}

/** Ожидает InventoryRepositoryError с ожидаемым кодом. */
async function expectRepoErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(InventoryRepositoryError);
  expect((error as InventoryRepositoryError).code).toBe(code);
}

/** Ожидает InventoryValidationError с ожидаемым кодом. */
async function expectValidationCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(InventoryValidationError);
  expect((error as InventoryValidationError).code).toBe(code);
}

describe('InventoryRepository.createLot/updateLot/deleteLot (класс A, N-12, И-7)', () => {
  it('создаёт партию; getLot — round-trip; version = 1; deleted_at = null', async () => {
    const { repo, now } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    expect(lot.version).toBe(1);
    expect(lot.deleted_at).toBeNull();
    expect(lot.updated_at).toBe(NOW_ISO);
    expect(UUID_V7_RE.test(lot.id)).toBe(true);

    const read = await repo.getLot(lot.id);
    expect(read.name).toBe('Партия Эфиопия');
    expect(read.purchase_weight_g).toBe(1000);
    expect(read.purchase_price).toBe(120000);
    expect(read.discount).toBe(0);
    expect(read.shipping).toBe(0);
    expect(read.currency).toBe('RUB');
    expect(read.purchased_at).toBe(NOW_ISO);
    expect(now.iso).toBe(NOW_ISO);
  });

  it('listLots: purchased_at DESC; tombstone-партии исключены (И-7)', async () => {
    const { repo, now } = await createTestRepo();
    const lotA = await repo.createLot(makeLotInput({ name: 'A', purchased_at: '2026-12-24T10:00:00.000Z' }));
    const lotB = await repo.createLot(makeLotInput({ name: 'B', purchased_at: '2026-12-25T10:00:00.000Z' }));
    const lotC = await repo.createLot(makeLotInput({ name: 'C', purchased_at: LATER_ISO }));
    expect((await repo.listLots()).map((lot) => lot.name)).toEqual(['C', 'B', 'A']);

    now.iso = '2026-12-26T12:00:00.000Z';
    await repo.deleteLot(lotC.id);
    expect((await repo.listLots()).map((lot) => lot.name)).toEqual(['B', 'A']);
  });

  it('updateLot: name изменён; version инкрементирован; purchase-факты неизменны (N-12)', async () => {
    const { repo, now } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput({ purchase_price: 120000, discount: 500, shipping: 300 }));
    now.iso = LATER_ISO;
    const updated = await repo.updateLot(lot.id, { name: 'Новое имя' });
    expect(updated.name).toBe('Новое имя');
    expect(updated.version).toBe(2);
    expect(updated.updated_at).toBe(LATER_ISO);
    expect(updated.purchase_price).toBe(120000);
    expect(updated.discount).toBe(500);
    expect(updated.shipping).toBe(300);
    expect(updated.purchase_weight_g).toBe(1000);
    expect(updated.purchased_at).toBe(NOW_ISO);
  });

  it('updateLot/deleteLot неизвестной партии → LOT_NOT_FOUND', async () => {
    const { repo } = await createTestRepo();
    await expectRepoErrorCode(repo.updateLot(OP_1, { name: 'X' }), 'LOT_NOT_FOUND');
    await expectRepoErrorCode(repo.deleteLot(OP_1), 'LOT_NOT_FOUND');
  });

  it('updateLot tombstone-партии → LOT_ALREADY_DELETED (И-7: удаление необратимо)', async () => {
    const { repo } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    await repo.deleteLot(lot.id);
    await expectRepoErrorCode(repo.updateLot(lot.id, { name: 'X' }), 'LOT_ALREADY_DELETED');
  });

  it('deleteLot: tombstone; журнал движений партии не затронут (И-7)', async () => {
    const { repo, now } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    await repo.recordMovement(makeMovementInput(lot.id, { op_id: OP_1 }));
    now.iso = LATER_ISO;
    const deleted = await repo.deleteLot(lot.id);
    expect(deleted.deleted_at).toBe(LATER_ISO);
    expect(deleted.version).toBe(2);

    // Журнал переживает tombstone (И-7).
    expect(await repo.listMovements(lot.id)).toHaveLength(1);
    expect(await repo.getBalance(lot.id)).toBe(1000);
  });

  it('deleteLot повторно → LOT_ALREADY_DELETED', async () => {
    const { repo } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    await repo.deleteLot(lot.id);
    await expectRepoErrorCode(repo.deleteLot(lot.id), 'LOT_ALREADY_DELETED');
  });
});

describe('InventoryRepository.recordMovement (§1.3.2, Б-12, И-2)', () => {
  it('записывает MOVEMENT_PURCHASE; getBalance = quantity', async () => {
    const { repo } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    const movement = await repo.recordMovement(makeMovementInput(lot.id, { op_id: OP_1 }));
    expect(movement.op_id).toBe(OP_1);
    expect(movement.lot_id).toBe(lot.id);
    expect(movement.type).toBe('MOVEMENT_PURCHASE');
    expect(movement.quantity_grams).toBe(1000);
    expect(movement.brew_session_id).toBeNull();
    expect(movement.correction_of).toBeNull();
    expect(await repo.getBalance(lot.id)).toBe(1000);
  });

  it('MOVEMENT_CONSUMPTION участвует в SUM-остатке; перерасход → отрицательный остаток (RB-CONS1, И-9)', async () => {
    const { db, repo } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    await repo.recordMovement(makeMovementInput(lot.id, { op_id: OP_1 })); // +1000

    // CONSUMPTION пишется напрямую (NewInventoryMovementInput не несёт
    // brew_session_id), поэтому сеем сессию-родителя и вставку SQL.
    await db.run(
      'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status, created_at, updated_at, version)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ['018f3b2e-7c4a-7abc-8cde-f01234567821', 'Рецепт', 'V60', 18, 'ACTIVE', NOW_ISO, NOW_ISO, 1],
    );
    await db.run(
      'INSERT INTO brew_session (id, op_id, recipe_id, method_code, servings_count, total_dose, occurred_at, created_at, device_id)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['018f3b2e-7c4a-7abc-8cde-f01234567820', 'op-seed-session', '018f3b2e-7c4a-7abc-8cde-f01234567821', 'V60', 1, 18, NOW_ISO, NOW_ISO, DEVICE_ID],
    );
    const insertConsumption = async (opId: string, grams: number): Promise<void> => {
      await db.run(
        'INSERT INTO inventory_movement (op_id, lot_id, type, quantity_grams, occurred_at,'
          + ' brew_session_id, correction_of, device_id, note)'
          + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [opId, lot.id, 'MOVEMENT_CONSUMPTION', grams, NOW_ISO, '018f3b2e-7c4a-7abc-8cde-f01234567820', null, DEVICE_ID, null],
      );
    };
    await insertConsumption(OP_2, -18);
    expect(await repo.getBalance(lot.id)).toBe(982);

    // Перерасход: журнал фиксирует факт — остаток уходит в минус (И-9).
    await insertConsumption(OP_3, -1200);
    expect(await repo.getBalance(lot.id)).toBe(-218);

    const movements = await repo.listMovements(lot.id);
    expect(movements.map((movement) => movement.type)).toContain('MOVEMENT_CONSUMPTION');
  });

  it('идемпотентность Б-12: повтор с тем же op_id и тем же запросом → то же движение, COUNT = 1', async () => {
    const { db, repo } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    const input = makeMovementInput(lot.id, { op_id: OP_1 });
    const first = await repo.recordMovement(input);
    const retry = await repo.recordMovement(input);
    expect(retry.op_id).toBe(first.op_id);
    expect(await countRows(db, 'inventory_movement')).toBe(1);
  });

  it('тот же op_id с другим запросом → MOVEMENT_OP_ID_CONFLICT', async () => {
    const { repo } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    await repo.recordMovement(makeMovementInput(lot.id, { op_id: OP_1 }));
    await expectRepoErrorCode(
      repo.recordMovement(makeMovementInput(lot.id, { op_id: OP_1, quantity_grams: 500 })),
      'MOVEMENT_OP_ID_CONFLICT',
    );
  });

  it('неизвестная партия → LOT_NOT_FOUND (И-2)', async () => {
    const { repo } = await createTestRepo();
    await expectRepoErrorCode(
      repo.recordMovement(makeMovementInput(OP_1, { op_id: OP_2 })),
      'LOT_NOT_FOUND',
    );
  });

  it('tombstone-партия → LOT_ALREADY_DELETED (И-7)', async () => {
    const { repo } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    await repo.deleteLot(lot.id);
    await expectRepoErrorCode(
      repo.recordMovement(makeMovementInput(lot.id, { op_id: OP_2 })),
      'LOT_ALREADY_DELETED',
    );
  });

  it('op_id генерируется (UUIDv7), если не задан', async () => {
    const { repo } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    const movement = await repo.recordMovement(makeMovementInput(lot.id));
    expect(UUID_V7_RE.test(movement.op_id)).toBe(true);
  });

  it('MOVEMENT_ADJUSTMENT с note: отрицательное количество допустимо; баланс уменьшается', async () => {
    const { repo } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    await repo.recordMovement(makeMovementInput(lot.id, { op_id: OP_1, quantity_grams: 1000 }));
    const adjustment = await repo.recordMovement(
      makeMovementInput(lot.id, {
        op_id: OP_2,
        type: 'MOVEMENT_ADJUSTMENT',
        quantity_grams: -250,
        occurred_at: LATER_ISO,
        note: 'пересчёт',
      }),
    );
    expect(adjustment.note).toBe('пересчёт');
    expect(await repo.getBalance(lot.id)).toBe(750);
  });

  it('атомарность: сбой INSERT → движение не записано, партия целая', async () => {
    const secureStore = new FakeSecureStore();
    const keyProvider = new SecureStoreKeyProvider(secureStore, new FakeCsprng());
    const db = new CoffeeCalendarDatabase({
      databaseName: 'inventory-fail.db',
      keyProvider,
      migrations: BUILT_IN_MIGRATIONS,
      // Cipher-пробы обслуживает ScriptedExecutor; FailOnSqlExecutor ловит
      // реальный INSERT.
      createExecutor: async () => new ScriptedExecutor(
        new FailOnSqlExecutor(new NodeSqliteExecutor(), 'INSERT INTO inventory_movement (', 1),
        { cipherVersion: '4.5.7', probes: ['readable', 'readable'] },
      ),
      lockTimeoutMs: 1000,
    });
    await db.initialize();
    const repo = new InventoryRepository({ db, randomSource: new FakeCsprng(), nowIso: () => NOW_ISO });

    const lot = await repo.createLot(makeLotInput());
    await expect(repo.recordMovement(makeMovementInput(lot.id, { op_id: OP_1 }))).rejects.toThrow(
      /deliberate failure/,
    );
    expect(await countRows(db, 'inventory_movement')).toBe(0);
    expect(await countRows(db, 'coffee_lot')).toBe(1);
  });
});

describe('InventoryRepository.listMovements/getBalance (И-1, И-2)', () => {
  it('listMovements: хронологический порядок (occurred_at ASC); журнал tombstone-партии читается (И-7)', async () => {
    const { repo } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    await repo.recordMovement(makeMovementInput(lot.id, { op_id: OP_1, occurred_at: '2026-12-26T09:00:00.000Z' }));
    await repo.recordMovement(makeMovementInput(lot.id, { op_id: OP_2, occurred_at: LATER_ISO }));
    await repo.deleteLot(lot.id);

    const movements = await repo.listMovements(lot.id);
    expect(movements.map((movement) => movement.op_id)).toEqual([OP_1, OP_2]);
  });

  it('listMovements/getBalance неизвестной партии → LOT_NOT_FOUND', async () => {
    const { repo } = await createTestRepo();
    await expectRepoErrorCode(repo.listMovements(OP_1), 'LOT_NOT_FOUND');
    await expectRepoErrorCode(repo.getBalance(OP_1), 'LOT_NOT_FOUND');
  });

  it('getBalance пустой партии → 0', async () => {
    const { repo } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    expect(await repo.getBalance(lot.id)).toBe(0);
  });

  it('отрицательный остаток — факт журнала, а не ошибка (Q3а/D-3 вне среза)', async () => {
    const { repo } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    await repo.recordMovement(makeMovementInput(lot.id, { op_id: OP_1, quantity_grams: 1000 }));
    await repo.recordMovement(makeMovementInput(lot.id, {
      op_id: OP_2,
      type: 'MOVEMENT_ADJUSTMENT',
      quantity_grams: -1500,
      occurred_at: LATER_ISO,
      note: 'списание брака',
    }));
    expect(await repo.getBalance(lot.id)).toBe(-500);
  });
});

describe('InventoryRepository.voidMovement (§1.4.4/§1.8, Б-12)', () => {
  it('создаёт компенсацию; баланс восстановлен до исходного', async () => {
    const { repo } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    await repo.recordMovement(makeMovementInput(lot.id, { op_id: OP_1, quantity_grams: 1000 }));
    const voidMovement = await repo.voidMovement(
      OP_1,
      makeVoidInput({ quantity_grams: -1000, op_id: OP_2 }),
    );
    expect(voidMovement.type).toBe('MOVEMENT_VOID');
    expect(voidMovement.correction_of).toBe(OP_1);
    expect(voidMovement.lot_id).toBe(lot.id);
    expect(await repo.getBalance(lot.id)).toBe(0);
  });

  it('исходное движение неизвестно → MOVEMENT_NOT_FOUND', async () => {
    const { repo } = await createTestRepo();
    await expectRepoErrorCode(
      repo.voidMovement(OP_1, makeVoidInput({ quantity_grams: -1000, op_id: OP_2 })),
      'MOVEMENT_NOT_FOUND',
    );
  });

  it('повторная отмена того же источника другим op_id → ALREADY_VOIDED', async () => {
    const { repo } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    await repo.recordMovement(makeMovementInput(lot.id, { op_id: OP_1, quantity_grams: 1000 }));
    await repo.voidMovement(OP_1, makeVoidInput({ quantity_grams: -1000, op_id: OP_2 }));
    await expectRepoErrorCode(
      repo.voidMovement(OP_1, makeVoidInput({ quantity_grams: -1000, op_id: OP_3 })),
      'ALREADY_VOIDED',
    );
  });

  it('идемпотентность Б-12: повтор компенсации с тем же op_id → то же движение, COUNT не растёт', async () => {
    const { db, repo } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    await repo.recordMovement(makeMovementInput(lot.id, { op_id: OP_1, quantity_grams: 1000 }));
    const input = makeVoidInput({ quantity_grams: -1000, op_id: OP_2 });
    const first = await repo.voidMovement(OP_1, input);
    const retry = await repo.voidMovement(OP_1, input);
    expect(retry.op_id).toBe(first.op_id);
    expect(await countRows(db, 'inventory_movement')).toBe(2);
  });

  it('op_id компенсации занят другим движением → MOVEMENT_OP_ID_CONFLICT', async () => {
    const { repo } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    await repo.recordMovement(makeMovementInput(lot.id, { op_id: OP_1, quantity_grams: 1000 }));
    await repo.recordMovement(makeMovementInput(lot.id, { op_id: OP_2, quantity_grams: 500 }));
    await expectRepoErrorCode(
      repo.voidMovement(OP_1, makeVoidInput({ quantity_grams: -1000, op_id: OP_2 })),
      'MOVEMENT_OP_ID_CONFLICT',
    );
  });

  it('знак не обратен исходному → InventoryValidationError (доменный контроль)', async () => {
    const { repo } = await createTestRepo();
    const lot = await repo.createLot(makeLotInput());
    await repo.recordMovement(makeMovementInput(lot.id, { op_id: OP_1, quantity_grams: 1000 }));
    await expectValidationCode(
      repo.voidMovement(OP_1, makeVoidInput({ quantity_grams: 500, op_id: OP_2 })),
      'MOVEMENT_VOID_SIGN_MUST_INVERT',
    );
  });
});

/**
 * RB-UI3 (additive): композитное создание партии с MOVEMENT_PURCHASE
 * (Q1=(a), И-2) и tombstone-выборка списка удалённых партий (И-7).
 * Существующие тесты выше не изменяются.
 */
describe('InventoryRepository.createLotWithPurchase (RB-UI3, Q1=(a))', () => {
  it('одна транзакция: партия + MOVEMENT_PURCHASE из purchase-фактов', async () => {
    const { db, repo } = await createTestRepo();
    const result = await repo.createLotWithPurchase({
      lot: makeLotInput({ purchase_weight_g: 250 }),
      deviceId: DEVICE_ID,
    });

    expect(result.lot.purchase_weight_g).toBe(250);
    expect(await countRows(db, 'coffee_lot')).toBe(1);
    expect(await countRows(db, 'inventory_movement')).toBe(1);

    const movements = await repo.listMovements(result.lot.id);
    expect(movements).toHaveLength(1);
    const purchase = movements[0];
    expect(purchase.type).toBe('MOVEMENT_PURCHASE');
    expect(purchase.quantity_grams).toBe(250);
    expect(purchase.occurred_at).toBe(NOW_ISO);
    expect(purchase.device_id).toBe(DEVICE_ID);
    expect(purchase.brew_session_id).toBeNull();
    expect(purchase.correction_of).toBeNull();
    expect(purchase.note).toBeNull();
    expect(UUID_V7_RE.test(purchase.op_id)).toBe(true);
    // Остаток открытой партии = PURCHASE (И-1).
    expect(await repo.getBalance(result.lot.id)).toBe(250);
  });

  it('И-2: сбой записи движения откатывает партию целиком', async () => {
    const secureStore = new FakeSecureStore();
    const keyProvider = new SecureStoreKeyProvider(secureStore, new FakeCsprng());
    const db = new CoffeeCalendarDatabase({
      databaseName: 'inventory-fail.db',
      keyProvider,
      migrations: BUILT_IN_MIGRATIONS,
      // Cipher-пробы обслуживает ScriptedExecutor; FailOnSqlExecutor ловит
      // реальный INSERT движения внутри композитной транзакции.
      createExecutor: async () => new ScriptedExecutor(
        new FailOnSqlExecutor(new NodeSqliteExecutor(), 'INSERT INTO inventory_movement (', 1),
        { cipherVersion: '4.5.7', probes: ['readable', 'readable'] },
      ),
      lockTimeoutMs: 1000,
    });
    await db.initialize();
    const repo = new InventoryRepository({
      db,
      randomSource: new FakeCsprng(),
      nowIso: () => NOW_ISO,
    });

    await expect(
      repo.createLotWithPurchase({ lot: makeLotInput(), deviceId: DEVICE_ID }),
    ).rejects.toThrow(/deliberate failure/);
    // Ни партия, ни движение не остаются (И-2).
    expect(await countRows(db, 'coffee_lot')).toBe(0);
    expect(await countRows(db, 'inventory_movement')).toBe(0);
  });

  it('доменная ошибка входа — валидация до записи, ничего не создаётся', async () => {
    const { db, repo } = await createTestRepo();
    await expectValidationCode(
      repo.createLotWithPurchase({
        lot: makeLotInput({ purchase_weight_g: 0 }),
        deviceId: DEVICE_ID,
      }),
      'LOT_WEIGHT_INVALID',
    );
    expect(await countRows(db, 'coffee_lot')).toBe(0);
    expect(await countRows(db, 'inventory_movement')).toBe(0);
  });
});

describe('InventoryRepository.listDeletedLots (RB-UI3, И-7)', () => {
  it('возвращает tombstone (deleted_at DESC, id ASC), активные исключены', async () => {
    const { repo } = await createTestRepo();
    const first = await repo.createLot(makeLotInput({ name: 'Первая' }));
    const second = await repo.createLot(makeLotInput({ name: 'Вторая' }));
    await repo.createLot(makeLotInput({ name: 'Третья' }));
    // nowIso заморожена: deleted_at совпадает → сортировка по id ASC.
    await repo.deleteLot(second.id);
    await repo.deleteLot(first.id);

    const deleted = await repo.listDeletedLots();
    expect(deleted.map((lot) => lot.id)).toEqual([first.id, second.id]);
    for (const lot of deleted) {
      expect(lot.deleted_at).not.toBeNull();
    }
  });

  it('пустой список, когда tombstone нет', async () => {
    const { repo } = await createTestRepo();
    await repo.createLot(makeLotInput());
    expect(await repo.listDeletedLots()).toEqual([]);
  });
});