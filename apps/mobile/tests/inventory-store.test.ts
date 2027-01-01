/**
 * Тесты zustand-стора Inventory (RB-UI3).
 *
 * Стор тестируется поверх полного стека Database Layer + InventoryRepository
 * на реальном SQLite (node:sqlite) — тот же подход, что и в
 * inventory-repository.test.ts / recipes-store.test.ts. Проверяются:
 * состояние по умолчанию, список + тумблер tombstone (И-7), создание
 * партии с MOVEMENT_PURCHASE (Q1=(a), И-2), переименование (N-12),
 * корректировки ± и обязательная заметка (§1.4.3), компенсации
 * MOVEMENT_VOID (И-4/И-6), удаление-tombstone (И-7), остаток только из
 * журнала (И-1), Б-12 (op_id один раз на отправку; конфликт
 * MOVEMENT_OP_ID_CONFLICT) и маппинг ошибок в безопасные сообщения.
 *
 * UI-компоненты (primitives, экраны, lot-form) в этих тестах не
 * рендерятся: компонентные тесты требуют react-test-renderer/
 * @testing-library — отдельное согласование зависимости (открыто в
 * отчёте RB-UI1).
 */
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import { InventoryValidationError } from '../src/domain/inventory/validation';
import type {
  CoffeeLot,
  NewCoffeeLotInput,
} from '../src/domain/inventory/types';
import { formatUuidV7, type RandomSource } from '../src/domain/recipe/uuid';
import type { RawSqlExecutor, SQLiteBindParams, SQLiteRunResult } from '../src/db/types';
import {
  InventoryRepository,
  InventoryRepositoryError,
} from '../src/repositories/inventory-repository';
import {
  createInventoryStore,
  describeError,
} from '../src/state/inventory-store';
import {
  DEVICE_ID_STORE_ITEM,
  createDeviceIdSource,
} from '../src/state/device-identity';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';

const NOW_ISO = '2026-12-26T10:00:00.000Z';
const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440000';
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Фиксированная метка времени и байты для детерминированного op_id
// (тест конфликта Б-12): Date.now мокируется, randomSource фиксирован.
const FIXED_MS = 1704067200000;

function makeLotInput(overrides: Partial<NewCoffeeLotInput> = {}): NewCoffeeLotInput {
  return {
    name: 'Партия Бразилия',
    purchase_weight_g: 1000,
    purchase_price: 120000,
    currency: 'RUB',
    purchased_at: NOW_ISO,
    ...overrides,
  };
}

/**
 * Обёртка реального SQLite: бросает ошибку ровно один раз на первое
 * совпадение по подстроке SQL (проверка Б-12: повторная отправка формы
 * использует тот же op_id).
 */
class FailOnceSqlExecutor implements RawSqlExecutor {
  private readonly delegate: NodeSqliteExecutor;
  private readonly pattern: string;
  private failed = false;

  constructor(delegate: NodeSqliteExecutor, pattern: string) {
    this.delegate = delegate;
    this.pattern = pattern;
  }

  private maybeFail(sql: string): void {
    if (!this.failed && sql.includes(this.pattern)) {
      this.failed = true;
      throw new Error(`deliberate failure on SQL: ${this.pattern}`);
    }
  }

  async execAsync(sql: string): Promise<void> {
    this.maybeFail(sql);
    return this.delegate.execAsync(sql);
  }

  async runAsync(sql: string, params?: SQLiteBindParams): Promise<SQLiteRunResult> {
    this.maybeFail(sql);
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

interface TestContext {
  db: CoffeeCalendarDatabase;
  repo: InventoryRepository;
  store: ReturnType<typeof createInventoryStore>;
  deviceIdStore: FakeSecureStore;
  now: { iso: string };
}

interface TestContextOptions {
  /** Внедрённый источник случайных байтов (по умолчанию FakeCsprng). */
  randomSource?: RandomSource;
  /**
   * Отдельный источник для стора (тест Б-12-конфликта): детерминированный
   * op_id предсказуем, пока repo и device-id используют уникальные байты.
   */
  storeRandomSource?: RandomSource;
  /** Обёртка исполнителя для тестов отказов (по умолчанию чистый executor). */
  createExecutor?: () => RawSqlExecutor;
}

async function createTestContext(options: TestContextOptions = {}): Promise<TestContext> {
  const secureStore = new FakeSecureStore();
  const keyProvider = new SecureStoreKeyProvider(secureStore, new FakeCsprng());
  const db = new CoffeeCalendarDatabase({
    databaseName: 'inventory-store-test.db',
    keyProvider,
    migrations: BUILT_IN_MIGRATIONS,
    createExecutor: async () => new ScriptedExecutor(
      options.createExecutor !== undefined
        ? options.createExecutor()
        : new NodeSqliteExecutor(),
      { cipherVersion: '4.5.7', probes: ['readable', 'readable'] },
    ),
    lockTimeoutMs: 1000,
  });
  await db.initialize();
  const now = { iso: NOW_ISO };
  const randomSource = options.randomSource ?? new FakeCsprng();
  const repo = new InventoryRepository({ db, randomSource, nowIso: () => now.iso });
  const deviceIdStore = new FakeSecureStore();
  const deviceIdSource = createDeviceIdSource(deviceIdStore, randomSource);
  const store = createInventoryStore(
    repo,
    deviceIdSource,
    options.storeRandomSource ?? randomSource,
  );
  return { db, repo, store, deviceIdStore, now };
}

async function countRows(db: CoffeeCalendarDatabase, table: string): Promise<number> {
  const row = await db.getFirst<Record<string, unknown>>(`SELECT COUNT(*) AS cnt FROM ${table}`);
  return Number(row === null ? -1 : row['cnt']);
}

describe('inventory-store (RB-UI3) — состояние, список, создание', () => {
  it('начальное состояние: пустые списки, ошибок нет, tombstone-тумблер выключен', async () => {
    const { store } = await createTestContext();
    const state = store.getState();
    expect(state.lots).toEqual([]);
    expect(state.deletedLots).toEqual([]);
    expect(state.balances).toEqual({});
    expect(state.detail).toBeNull();
    expect(state.movements).toEqual([]);
    expect(state.detailBalance).toBeNull();
    expect(state.loading).toBe(false);
    expect(state.error).toBeNull();
    expect(state.showDeleted).toBe(false);
    expect(state.pendingOpIds).toEqual({});
  });

  it('create: партия + MOVEMENT_PURCHASE одной транзакцией (Q1=(a), И-2)', async () => {
    const { db, repo, store, deviceIdStore } = await createTestContext();
    const ok = await store.getState().create(makeLotInput({ name: 'Эфиопия Иргачефф' }));
    expect(ok).toBe(true);

    expect(store.getState().error).toBeNull();
    expect(await countRows(db, 'coffee_lot')).toBe(1);
    expect(await countRows(db, 'inventory_movement')).toBe(1);

    const lot = store.getState().lots[0];
    expect(lot.name).toBe('Эфиопия Иргачефф');
    expect(store.getState().balances[lot.id]).toBe(1000);

    const movements = await repo.listMovements(lot.id);
    expect(movements).toHaveLength(1);
    const purchase = movements[0];
    expect(purchase.type).toBe('MOVEMENT_PURCHASE');
    expect(purchase.quantity_grams).toBe(1000);
    expect(purchase.occurred_at).toBe(NOW_ISO);
    expect(purchase.brew_session_id).toBeNull();
    expect(purchase.correction_of).toBeNull();
    expect(purchase.note).toBeNull();
    expect(UUID_V7_RE.test(purchase.op_id)).toBe(true);
    // device_id — из ячейки SecureStore (B-11), генерация ровно одна.
    const deviceId = deviceIdStore.raw(DEVICE_ID_STORE_ITEM);
    expect(deviceId).toBeDefined();
    expect(purchase.device_id).toBe(deviceId);
  });

  it('create: доменная ошибка — false, безопасное сообщение, ничего не остаётся (И-2)', async () => {
    const { db, store } = await createTestContext();
    const ok = await store.getState().create(makeLotInput({ name: '' }));
    expect(ok).toBe(false);
    expect(store.getState().error).toContain('LOT_NAME_INVALID');
    expect(await countRows(db, 'coffee_lot')).toBe(0);
    expect(await countRows(db, 'inventory_movement')).toBe(0);
  });

  it('loadList: tombstone исключены; остаток — сумма журнала (И-1)', async () => {
    const { repo, store } = await createTestContext();
    await store.getState().create(makeLotInput({ name: 'Первая' }));
    await store.getState().create(makeLotInput({ name: 'Вторая' }));
    const doomed = store.getState().lots.find((lot) => lot.name === 'Вторая');
    expect(doomed).toBeDefined();
    await repo.deleteLot((doomed as { id: string }).id);

    await store.getState().loadList();
    const state = store.getState();
    expect(state.error).toBeNull();
    expect(state.lots.map((lot) => lot.name)).toEqual(['Первая']);
    expect(state.deletedLots).toEqual([]);
    // Остаток первой партии = MOVEMENT_PURCHASE +1000 (И-1).
    expect(state.balances[state.lots[0].id]).toBe(1000);
  });

  it('setShowDeleted: tombstone read-only виден при включённом тумблере (И-7)', async () => {
    const { repo, store } = await createTestContext();
    await store.getState().create(makeLotInput({ name: 'Активная' }));
    const active = store.getState().lots[0];
    await repo.deleteLot(active.id);

    await store.getState().setShowDeleted(true);
    let state = store.getState();
    expect(state.showDeleted).toBe(true);
    expect(state.lots).toHaveLength(0);
    expect(state.deletedLots).toHaveLength(1);
    expect(state.deletedLots[0].deleted_at).not.toBeNull();

    await store.getState().setShowDeleted(false);
    state = store.getState();
    expect(state.showDeleted).toBe(false);
    expect(state.deletedLots).toEqual([]);
  });
});

describe('inventory-store — переименование (N-12)', () => {
  it('rename: меняется только name; version + 1; purchase-факты immutable', async () => {
    const { repo, store } = await createTestContext();
    await store.getState().create(makeLotInput({ name: 'Старое название' }));
    const lotId = store.getState().lots[0].id;
    const loaded = await store.getState().loadDetail(lotId);
    const lot = loaded as CoffeeLot;
    expect(lot).not.toBeNull();

    const ok = await store.getState().rename(lot, 'Новое название');
    expect(ok).toBe(true);
    expect(store.getState().error).toBeNull();

    const updated = await repo.getLot(lotId);
    expect(updated.name).toBe('Новое название');
    expect(updated.version).toBe(2);
    // N-12: purchase-факты не изменились.
    expect(updated.purchase_weight_g).toBe(1000);
    expect(updated.purchase_price).toBe(120000);
    expect(updated.currency).toBe('RUB');
    expect(updated.purchased_at).toBe(NOW_ISO);
    expect(store.getState().detail?.name).toBe('Новое название');
  });

  it('rename: tombstone → LOT_ALREADY_DELETED (И-7: удаление необратимо)', async () => {
    const { repo, store } = await createTestContext();
    await store.getState().create(makeLotInput());
    const lotId = store.getState().lots[0].id;
    await repo.deleteLot(lotId);
    const loaded = await store.getState().loadDetail(lotId);
    const lot = loaded as CoffeeLot;
    expect(lot).not.toBeNull();

    const ok = await store.getState().rename(lot, 'Новое имя');
    expect(ok).toBe(false);
    expect(store.getState().error).toContain('LOT_ALREADY_DELETED');
  });
});

describe('inventory-store — корректировки (И-1, §1.4.3, Б-12)', () => {
  it('recordAdjustment: остаток меняется только через журнал (И-1)', async () => {
    const { repo, store } = await createTestContext();
    await store.getState().create(makeLotInput());
    const lotId = store.getState().lots[0].id;

    const ok = await store.getState().recordAdjustment({
      lotId,
      quantityGrams: -200,
      note: 'Пролив через фильтр',
    });
    expect(ok).toBe(true);
    expect(store.getState().error).toBeNull();
    expect(store.getState().balances[lotId]).toBe(800);

    const detail = await store.getState().loadDetail(lotId);
    expect(store.getState().detailBalance).toBe(800);
    const movements = await repo.listMovements(lotId);
    expect(movements).toHaveLength(2);
    const adjustment = movements.find((movement) => movement.type === 'MOVEMENT_ADJUSTMENT');
    expect(adjustment?.quantity_grams).toBe(-200);
    expect(adjustment?.note).toBe('Пролив через фильтр');
    void detail;
  });

  it('recordAdjustment: заметка обязательна (§1.4.3) — MOVEMENT_NOTE_REQUIRED', async () => {
    const { db, store } = await createTestContext();
    await store.getState().create(makeLotInput());
    const lotId = store.getState().lots[0].id;

    const ok = await store.getState().recordAdjustment({
      lotId,
      quantityGrams: -100,
      note: '',
    });
    expect(ok).toBe(false);
    expect(store.getState().error).toContain('MOVEMENT_NOTE_REQUIRED');
    // Движение не записано: журнал содержит только PURCHASE.
    expect(await countRows(db, 'inventory_movement')).toBe(1);
  });

  it('recordAdjustment: количество ≠ целые граммы → MOVEMENT_QUANTITY_INVALID (UP-1)', async () => {
    const { db, store } = await createTestContext();
    await store.getState().create(makeLotInput());
    const lotId = store.getState().lots[0].id;

    const ok = await store.getState().recordAdjustment({
      lotId,
      quantityGrams: 0,
      note: 'Ноль',
    });
    expect(ok).toBe(false);
    expect(store.getState().error).toContain('MOVEMENT_QUANTITY_INVALID');
    expect(await countRows(db, 'inventory_movement')).toBe(1);
  });

  it('Б-12: сбой первой отправки — повторная использует тот же op_id', async () => {
    const { db, repo, store } = await createTestContext({
      createExecutor: () => new FailOnceSqlExecutor(
        new NodeSqliteExecutor(),
        'INSERT INTO inventory_movement (',
      ),
    });
    // Партия без движения: композитный create здесь не используется.
    const lot = await repo.createLot(makeLotInput());
    const slot = `adjust:${lot.id}`;

    // Первая отправка: INSERT движения падает → ошибка, слот хранит op_id.
    const first = await store.getState().recordAdjustment({
      lotId: lot.id,
      quantityGrams: -100,
      note: 'Первая отправка',
    });
    expect(first).toBe(false);
    expect(store.getState().error).toBe('Непредвиденная ошибка; повторите попытку.');
    const opId = store.getState().pendingOpIds[slot];
    expect(opId).toBeDefined();
    expect(UUID_V7_RE.test(opId as string)).toBe(true);

    // Повторная отправка той же формы: тот же op_id (Б-12), движение
    // записано ровно один раз.
    const retry = await store.getState().recordAdjustment({
      lotId: lot.id,
      quantityGrams: -100,
      note: 'Первая отправка',
    });
    expect(retry).toBe(true);
    expect(store.getState().pendingOpIds[slot]).toBeUndefined();

    const movements = await repo.listMovements(lot.id);
    expect(movements).toHaveLength(1);
    expect(movements[0].op_id).toBe(opId);
    expect(await countRows(db, 'inventory_movement')).toBe(1);
  });

  it('Б-12: op_id занят другим движением → MOVEMENT_OP_ID_CONFLICT, слот освобождён', async () => {
    const dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(FIXED_MS);
    try {
      // У стора — собственный детерминированный источник: фиксированные
      // байты + заморозка Date.now → предсказуемый op_id. repo и
      // device-id получают уникальные байты (FakeCsprng), поэтому
      // подготовленные партии не коллидируют по id.
      const fixedRandom: RandomSource = {
        getRandomBytes: async (length: number) => new Uint8Array(length).fill(7),
      };
      const { repo, store } = await createTestContext({ storeRandomSource: fixedRandom });
      const lotA = await repo.createLot(makeLotInput({ name: 'Партия A' }));
      const lotB = await repo.createLot(makeLotInput({ name: 'Партия B' }));

      // op_id, который стор сгенерирует для корректировки lotB, заранее
      // занят движением партии A → конфликт при другой партии/данных.
      const occupiedOpId = formatUuidV7(FIXED_MS, new Uint8Array(16).fill(7));
      await repo.recordMovement({
        lot_id: lotA.id,
        type: 'MOVEMENT_ADJUSTMENT',
        quantity_grams: -100,
        occurred_at: NOW_ISO,
        device_id: DEVICE_ID,
        op_id: occupiedOpId,
        note: 'Занятый op_id',
      });

      const ok = await store.getState().recordAdjustment({
        lotId: lotB.id,
        quantityGrams: -50,
        note: 'Конфликт',
      });
      expect(ok).toBe(false);
      expect(store.getState().error).toContain('MOVEMENT_OP_ID_CONFLICT');
      // Слот формы освобождён (конфликт — не «неотправленная» форма).
      expect(store.getState().pendingOpIds[`adjust:${lotB.id}`]).toBeUndefined();
      // Движение партии B не записано.
      expect(await repo.listMovements(lotB.id)).toHaveLength(0);
    } finally {
      dateNowSpy.mockRestore();
    }
  });
});

describe('inventory-store — компенсации MOVEMENT_VOID (И-4/И-6)', () => {
  it('voidMovement: новое движение с correction_of; исходное не изменяется', async () => {
    const { repo, store } = await createTestContext();
    await store.getState().create(makeLotInput());
    const lotId = store.getState().lots[0].id;
    await store.getState().loadDetail(lotId);
    const purchase = store.getState().movements[0];
    expect(purchase.type).toBe('MOVEMENT_PURCHASE');

    const ok = await store.getState().voidMovement({
      sourceOpId: purchase.op_id,
      quantityGrams: -1000,
    });
    expect(ok).toBe(true);
    expect(store.getState().error).toBeNull();

    // Остаток: +1000 (PURCHASE) - 1000 (VOID) = 0 — только из журнала (И-1).
    expect(store.getState().detailBalance).toBe(0);
    const movements = await repo.listMovements(lotId);
    expect(movements).toHaveLength(2);
    const voidMovement = movements.find((movement) => movement.type === 'MOVEMENT_VOID');
    expect(voidMovement?.correction_of).toBe(purchase.op_id);
    expect(voidMovement?.quantity_grams).toBe(-1000);
    // Исходное движение не изменилось (append-only, И-4/И-6).
    const untouched = movements.find((movement) => movement.op_id === purchase.op_id);
    expect(untouched?.quantity_grams).toBe(1000);
    expect(untouched?.correction_of).toBeNull();
  });

  it('voidMovement: повторная компенсация → ALREADY_VOIDED', async () => {
    const { store } = await createTestContext();
    await store.getState().create(makeLotInput());
    const lotId = store.getState().lots[0].id;
    await store.getState().loadDetail(lotId);
    const purchaseOpId = store.getState().movements[0].op_id;

    const first = await store.getState().voidMovement({
      sourceOpId: purchaseOpId,
      quantityGrams: -1000,
    });
    expect(first).toBe(true);

    const second = await store.getState().voidMovement({
      sourceOpId: purchaseOpId,
      quantityGrams: -1000,
    });
    expect(second).toBe(false);
    expect(store.getState().error).toContain('ALREADY_VOIDED');
  });

  it('voidMovement: знак не обратен исходному → MOVEMENT_VOID_SIGN_MUST_INVERT', async () => {
    const { db, store } = await createTestContext();
    await store.getState().create(makeLotInput());
    const lotId = store.getState().lots[0].id;
    await store.getState().loadDetail(lotId);
    const purchaseOpId = store.getState().movements[0].op_id;

    const ok = await store.getState().voidMovement({
      sourceOpId: purchaseOpId,
      quantityGrams: 1000,
    });
    expect(ok).toBe(false);
    expect(store.getState().error).toContain('MOVEMENT_VOID_SIGN_MUST_INVERT');
    expect(await countRows(db, 'inventory_movement')).toBe(1);
  });
});

describe('inventory-store — удаление-tombstone и детали (И-7)', () => {
  it('remove: партия скрыта, журнал переживает удаление, детали read-only', async () => {
    const { repo, store } = await createTestContext();
    await store.getState().create(makeLotInput());
    const lotId = store.getState().lots[0].id;

    const ok = await store.getState().remove(lotId);
    expect(ok).toBe(true);
    expect(store.getState().error).toBeNull();
    expect(store.getState().lots).toHaveLength(0);

    // Журнал движений переживает удаление (И-7).
    expect(await repo.listMovements(lotId)).toHaveLength(1);

    // Детали tombstone доступны read-only: purchase-факты и журнал.
    const detail = await store.getState().loadDetail(lotId);
    expect(detail).not.toBeNull();
    expect(detail?.deleted_at).not.toBeNull();
    expect(store.getState().movements).toHaveLength(1);

    await store.getState().setShowDeleted(true);
    expect(store.getState().deletedLots).toHaveLength(1);
  });

  it('loadDetail: журнал + остаток открытой партии (И-1)', async () => {
    const { store } = await createTestContext();
    await store.getState().create(makeLotInput());
    const lotId = store.getState().lots[0].id;
    await store.getState().recordAdjustment({
      lotId,
      quantityGrams: 500,
      note: 'Дозакупка',
    });

    const detail = await store.getState().loadDetail(lotId);
    expect(detail?.id).toBe(lotId);
    expect(store.getState().movements).toHaveLength(2);
    expect(store.getState().detailBalance).toBe(1500);
  });

  it('loadDetail: отсутствующая партия → detail null + LOT_NOT_FOUND', async () => {
    const { store } = await createTestContext();
    const detail = await store.getState().loadDetail('no-such-id');
    expect(detail).toBeNull();
    expect(store.getState().detail).toBeNull();
    expect(store.getState().error).toContain('LOT_NOT_FOUND');
  });
});

describe('inventory-store — describeError (§8 брифа)', () => {
  it('доменная ошибка: код + сообщение валидации', () => {
    const error = new InventoryValidationError('LOT_NAME_INVALID', 'название пустое');
    expect(describeError(error)).toBe('LOT_NAME_INVALID: название пустое');
  });

  it('repository-ошибка: код + сообщение', () => {
    const error = new InventoryRepositoryError('LOT_NOT_FOUND', 'партия не найдена');
    expect(describeError(error)).toBe('LOT_NOT_FOUND: партия не найдена');
  });

  it('неизвестная ошибка: обобщённое сообщение без утечки деталей', () => {
    expect(describeError(new Error('secret internals'))).toBe(
      'Непредвиденная ошибка; повторите попытку.',
    );
    expect(describeError('строка')).toBe('Непредвиденная ошибка; повторите попытку.');
    expect(describeError(null)).toBe('Непредвиденная ошибка; повторите попытку.');
  });
});