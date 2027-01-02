/**
 * Тесты zustand-стора BrewSession (RB-UI4).
 *
 * Стор тестируется поверх полного стека Database Layer +
 * BrewSessionRepository + RecipeRepository на реальном SQLite
 * (node:sqlite) — тот же подход, что и в inventory-store.test.ts /
 * brew-session-repository.test.ts. Проверяются: состояние по умолчанию,
 * создание сессии (Q2=(a) occurred_at ≈ время отправки, Q3=(a) рейтинг,
 * Q4=(a) total_dose: рассчитанное/ручное), порядок списка (occurred_at
 * DESC, id DESC), детали + независимый снимок (D1/RD-B3), отмена
 * (BREW_VOID, B-8: одна строка на сессию; повторная — ALREADY_VOIDED) и
 * Б-12 (op_id один раз на отправку; повторная доставка с тем же op_id
 * не создаёт вторую сессию).
 *
 * UI-компоненты (primitives, экраны brew/*) в этих тестах не
 * рендерятся: компонентные тесты требуют react-test-renderer/
 * @testing-library — отдельное согласование зависимости (открыто в
 * отчёте RB-UI1).
 */
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import { BrewSessionValidationError } from '../src/domain/brew-session/validation';
import type { NewRecipeInput } from '../src/domain/recipe/types';
import type { NewEquipmentInput } from '../src/domain/equipment/types';
import { formatUuidV7, type RandomSource } from '../src/domain/recipe/uuid';
import type { RawSqlExecutor, SQLiteBindParams, SQLiteRunResult } from '../src/db/types';
import { RecipeRepository } from '../src/repositories/recipe-repository';
import { EquipmentRepository } from '../src/repositories/equipment-repository';
import {
  BrewSessionRepository,
  BrewSessionRepositoryError,
} from '../src/repositories/brew-session-repository';
import type { AnalyticsPresetId } from '../src/domain/brew-session/analytics';
import {
  createBrewSessionStore,
  describeBrewSessionError,
} from '../src/state/brew-session-store';
import {
  DEVICE_ID_STORE_ITEM,
  createDeviceIdSource,
} from '../src/state/device-identity';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';

const NOW_ISO = '2026-12-26T10:00:00.000Z';
const LATER_ISO = '2026-12-26T11:00:00.000Z';
const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440000';
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Фиксированная метка времени и байты для детерминированного op_id
// (тест конфликта Б-12): Date.now мокируется, randomSource фиксирован.
const FIXED_MS = 1704067200000;

function makeRecipeInput(overrides: Partial<NewRecipeInput> = {}): NewRecipeInput {
  return {
    name: 'Эфиопия натуральная',
    method_code: 'brew_method_v60',
    dose_per_serving_g: 18,
    ingredients: [
      { ingredient_type: 'COFFEE', share_bps: 10000, position: 1, label: 'Эфиопия натуральная' },
    ],
    ...overrides,
  };
}

function makeEquipmentInput(overrides: Partial<NewEquipmentInput> = {}): NewEquipmentInput {
  return {
    type_code: 'coffee_machine',
    name: 'Кофемашина',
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
    this.maybeFail(sql);
    return this.delegate.getFirstAsync<T>(sql, params);
  }

  async getAllAsync<T>(sql: string, params?: SQLiteBindParams): Promise<T[]> {
    this.maybeFail(sql);
    return this.delegate.getAllAsync<T>(sql, params);
  }

  async closeAsync(): Promise<void> {
    return this.delegate.closeAsync();
  }
}

interface TestContext {
  db: CoffeeCalendarDatabase;
  recipes: RecipeRepository;
  equipment: EquipmentRepository;
  repo: BrewSessionRepository;
  store: ReturnType<typeof createBrewSessionStore>;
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
    databaseName: 'brew-session-store-test.db',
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
  const recipes = new RecipeRepository({ db, randomSource, nowIso: () => now.iso });
  const equipment = new EquipmentRepository({ db, randomSource, nowIso: () => now.iso });
  const repo = new BrewSessionRepository({ db, recipes, equipment, randomSource, nowIso: () => now.iso });
  const deviceIdStore = new FakeSecureStore();
  const deviceIdSource = createDeviceIdSource(deviceIdStore, randomSource);
  const store = createBrewSessionStore(
    repo,
    deviceIdSource,
    options.storeRandomSource ?? randomSource,
  );
  return { db, recipes, equipment, repo, store, deviceIdStore, now };
}

async function countRows(db: CoffeeCalendarDatabase, table: string): Promise<number> {
  const row = await db.getFirst<Record<string, unknown>>(`SELECT COUNT(*) AS cnt FROM ${table}`);
  return Number(row === null ? -1 : row['cnt']);
}

const COFFEE_LOT_ID = '018f3b2e-7c4a-7abc-8cde-f01234567810';

/**
 * RB-CONS1: сеет партию с покупкой — аллокации COFFEE-компонентов требуют
 * существующую партию с остатком (И-9).
 */
async function seedCoffeeLot(db: CoffeeCalendarDatabase, lotId: string = COFFEE_LOT_ID): Promise<void> {
  await db.run(
    'INSERT INTO coffee_lot (id, name, purchase_weight_g, purchase_price, discount, shipping,'
      + ' currency, purchased_at, version, updated_at, deleted_at)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [lotId, 'Тестовая партия', 1000, 0, 0, 0, 'RUB', NOW_ISO, 1, NOW_ISO, null],
  );
  await db.run(
    'INSERT INTO inventory_movement (op_id, lot_id, type, quantity_grams, occurred_at,'
      + ' brew_session_id, correction_of, device_id, note)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [`op-seed-${lotId}`, lotId, 'MOVEMENT_PURCHASE', 1000, NOW_ISO, null, null, DEVICE_ID, null],
  );
}


describe('brew-session-store — состояние, создание сессии', () => {
  it('начальное состояние: пустые список/детали, ошибок нет, слотов нет', async () => {
    const { store } = await createTestContext();
    const state = store.getState();
    expect(state.sessions).toEqual([]);
    expect(state.detail).toBeNull();
    expect(state.snapshot).toBeNull();
    expect(state.loading).toBe(false);
    expect(state.error).toBeNull();
    expect(state.pendingOpIds).toEqual({});
  });

  it('createSession: сессия + снимок одной транзакцией; Q2=(a) occurred_at ≈ время отправки', async () => {
    const { db, recipes, store, deviceIdStore } = await createTestContext();
    const recipe = await recipes.create(makeRecipeInput());
    await seedCoffeeLot(db);

    const beforeMs = Date.now();
    const view = await store.getState().createSession({
      recipeId: recipe.id,
      servingsCount: 2,
      lotAllocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });
    const afterMs = Date.now();

    expect(view).not.toBeNull();
    expect(store.getState().error).toBeNull();
    expect(await countRows(db, 'brew_session')).toBe(1);
    expect(await countRows(db, 'recipe_snapshot')).toBe(1);

    const created = view as NonNullable<typeof view>;
    expect(created.recipe_id).toBe(recipe.id);
    expect(created.method_code).toBe('brew_method_v60');
    expect(UUID_V7_RE.test(created.id)).toBe(true);
    expect(UUID_V7_RE.test(created.op_id)).toBe(true);
    // Q2=(a): occurred_at фиксируется текущим временем устройства при
    // отправке формы (B-11), а не часами репозитория.
    const occurredMs = Date.parse(created.occurred_at);
    expect(occurredMs).toBeGreaterThanOrEqual(beforeMs - 1000);
    expect(occurredMs).toBeLessThanOrEqual(afterMs + 1000);
    // Q3=(a): рейтинг по умолчанию — null (без оценки).
    expect(created.rating).toBeNull();
    // Q4=(a): рассчитанная масса = dose_per_serving_g × порции (N-13).
    expect(created.total_dose).toBe(36);
    // device_id — из ячейки SecureStore (B-11), генерация ровно одна.
    const deviceId = deviceIdStore.raw(DEVICE_ID_STORE_ITEM);
    expect(deviceId).toBeDefined();
    expect(created.device_id).toBe(deviceId);
    // Список перезагружен после успеха.
    expect(store.getState().sessions).toHaveLength(1);
    expect(store.getState().pendingOpIds).toEqual({});
  });

  it('createSession: ручная масса (Q4=(a)), рейтинг, фактические поля, заметка', async () => {
    const { db, recipes, store } = await createTestContext();
    const recipe = await recipes.create(makeRecipeInput());
    await seedCoffeeLot(db);

    const view = await store.getState().createSession({
      recipeId: recipe.id,
      servingsCount: 3,
      rating: 4,
      actualBrewTimeS: 180,
      actualYieldG: 500,
      totalDoseOverride: 55,
      notes: 'Зерно вышло на последнюю треть',
      lotAllocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });

    expect(view).not.toBeNull();
    const created = view as NonNullable<typeof view>;
    // Ручная масса отличается от произведения (18 × 3 = 54).
    expect(created.total_dose).toBe(55);
    expect(created.rating).toBe(4);
    expect(created.actual_brew_time_s).toBe(180);
    expect(created.actual_yield_g).toBe(500);
    expect(created.notes).toBe('Зерно вышло на последнюю треть');
    expect(await countRows(db, 'brew_session')).toBe(1);
  });

  it('createSession: equipmentIds пробрасываются в связи (RB-EQ3)', async () => {
    const { db, recipes, equipment, store } = await createTestContext();
    const recipe = await recipes.create(makeRecipeInput());
    await seedCoffeeLot(db);
    const eq = await equipment.createEquipment(makeEquipmentInput());

    const view = await store.getState().createSession({
      recipeId: recipe.id,
      servingsCount: 1,
      equipmentIds: [eq.id],
      lotAllocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });

    expect(view).not.toBeNull();
    expect(store.getState().error).toBeNull();
    expect(await countRows(db, 'brew_session_equipment')).toBe(1);
  });

  it('createSession: tombstone equipment → EQUIPMENT_NOT_ACTIVE, сессия не создана', async () => {
    const { db, recipes, equipment, store } = await createTestContext();
    const recipe = await recipes.create(makeRecipeInput());
    const eq = await equipment.createEquipment(makeEquipmentInput());
    await equipment.tombstoneEquipment(eq.id);

    const view = await store.getState().createSession({
      recipeId: recipe.id,
      servingsCount: 1,
      equipmentIds: [eq.id],
      lotAllocations: [],
    });

    expect(view).toBeNull();
    expect(store.getState().error).toContain('EQUIPMENT_NOT_ACTIVE');
    expect(await countRows(db, 'brew_session')).toBe(0);
    expect(await countRows(db, 'brew_session_equipment')).toBe(0);
  });

  it('createSession: доменная ошибка — null, безопасное сообщение, сессий нет', async () => {
    const { db, recipes, store } = await createTestContext();
    const recipe = await recipes.create(makeRecipeInput());
    // Рецепт существует (RECIPE_NOT_FOUND не срабатывает) — невалидное
    // число порций отклоняется доменной валидацией.
    const view = await store.getState().createSession({
      recipeId: recipe.id,
      servingsCount: 0,
      lotAllocations: [],
    });
    expect(view).toBeNull();
    expect(store.getState().error).toContain('SERVINGS_COUNT_INVALID');
    expect(await countRows(db, 'brew_session')).toBe(0);
  });

  it('Б-12: сбой первой отправки — повторная использует тот же op_id', async () => {
    const { db, recipes, store } = await createTestContext({
      createExecutor: () => new FailOnceSqlExecutor(
        new NodeSqliteExecutor(),
        'INSERT INTO brew_session',
      ),
    });
    const recipe = await recipes.create(makeRecipeInput());
    await seedCoffeeLot(db);
    const slot = `create:${recipe.id}`;

    // Первая отправка: INSERT сессии падает → null, слот хранит op_id.
    const first = await store.getState().createSession({
      recipeId: recipe.id,
      servingsCount: 1,
      lotAllocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });
    expect(first).toBeNull();
    expect(store.getState().error).toBe('Непредвиденная ошибка; повторите попытку.');
    const opId = store.getState().pendingOpIds[slot];
    expect(opId).toBeDefined();
    expect(UUID_V7_RE.test(opId as string)).toBe(true);

    // Повторная отправка той же формы: тот же op_id (Б-12), сессия
    // записана ровно один раз.
    const retry = await store.getState().createSession({
      recipeId: recipe.id,
      servingsCount: 1,
      lotAllocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });
    expect(retry).not.toBeNull();
    expect(store.getState().pendingOpIds[slot]).toBeUndefined();
    expect((retry as NonNullable<typeof retry>).op_id).toBe(opId);
    expect(await countRows(db, 'brew_session')).toBe(1);
    expect(await countRows(db, 'recipe_snapshot')).toBe(1);
  });

  it('Б-12: повторная доставка с тем же op_id не создаёт вторую сессию', async () => {
    const dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(FIXED_MS);
    try {
      // У стора — собственный детерминированный источник: фиксированные
      // байты + заморозка Date.now → предсказуемый op_id.
      const fixedRandom: RandomSource = {
        getRandomBytes: async (length: number) => new Uint8Array(length).fill(7),
      };
      const { db, recipes, repo, store } = await createTestContext({
        storeRandomSource: fixedRandom,
      });
      const recipe = await recipes.create(makeRecipeInput());
      await seedCoffeeLot(db);

      // Сессия, созданная напрямую с op_id стора (занята «другой
      // отправкой» с теми же данными) — повторная доставка стора не
      // создаёт вторую сессию (B-12: возвращается существующая).
      const occupiedOpId = formatUuidV7(FIXED_MS, new Uint8Array(16).fill(7));
      await repo.create({
        recipe_id: recipe.id,
        servings_count: 1,
        occurred_at: NOW_ISO,
        device_id: DEVICE_ID,
        op_id: occupiedOpId,
        lot_allocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
      });

      const view = await store.getState().createSession({
        recipeId: recipe.id,
        servingsCount: 1,
        lotAllocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
      });
      expect(view).not.toBeNull();
      expect((view as NonNullable<typeof view>).id).toBeDefined();
      // Вторая сессия не создана: ровно одна строка brew_session.
      expect(await countRows(db, 'brew_session')).toBe(1);
    } finally {
      dateNowSpy.mockRestore();
    }
  });
});

describe('brew-session-store — список и детали', () => {
  it('loadList: порядок occurred_at DESC, id DESC (repository.list())', async () => {
    const { db, recipes, repo, store } = await createTestContext();
    const recipe = await recipes.create(makeRecipeInput());
    await seedCoffeeLot(db);

    await repo.create({
      recipe_id: recipe.id,
      servings_count: 1,
      occurred_at: '2026-12-24T08:00:00.000Z',
      device_id: DEVICE_ID,
      lot_allocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });
    await repo.create({
      recipe_id: recipe.id,
      servings_count: 1,
      occurred_at: '2026-12-26T08:00:00.000Z',
      device_id: DEVICE_ID,
      lot_allocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });
    await repo.create({
      recipe_id: recipe.id,
      servings_count: 1,
      occurred_at: '2026-12-25T08:00:00.000Z',
      device_id: DEVICE_ID,
      lot_allocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });

    await store.getState().loadList();
    expect(store.getState().error).toBeNull();
    expect(store.getState().sessions.map((session) => session.occurred_at)).toEqual([
      '2026-12-26T08:00:00.000Z',
      '2026-12-25T08:00:00.000Z',
      '2026-12-24T08:00:00.000Z',
    ]);
  });

  it('loadList: равные occurred_at → id DESC', async () => {
    const { db, recipes, repo, store } = await createTestContext();
    const recipe = await recipes.create(makeRecipeInput());
    await seedCoffeeLot(db);

    const first = await repo.create({
      recipe_id: recipe.id,
      servings_count: 1,
      occurred_at: NOW_ISO,
      device_id: DEVICE_ID,
      lot_allocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });
    const second = await repo.create({
      recipe_id: recipe.id,
      servings_count: 1,
      occurred_at: NOW_ISO,
      device_id: DEVICE_ID,
      lot_allocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });

    await store.getState().loadList();
    // Ожидаемый порядок — лексикографический DESC по id (UUIDv7 hex).
    const expectedIds = [first.id, second.id].sort().reverse();
    expect(store.getState().sessions.map((session) => session.id)).toEqual(expectedIds);
  });

  it('loadDetail: детали + снимок; снимок независим от правки рецепта (D1/RD-B3)', async () => {
    const { db, recipes, store } = await createTestContext();
    const recipe = await recipes.create(makeRecipeInput());
    await seedCoffeeLot(db);
    const view = await store.getState().createSession({
      recipeId: recipe.id,
      servingsCount: 2,
      lotAllocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });
    const sessionId = (view as NonNullable<typeof view>).id;

    await store.getState().loadDetail(sessionId);
    expect(store.getState().error).toBeNull();
    expect(store.getState().detail?.id).toBe(sessionId);
    const snapshotBefore = store.getState().snapshot;
    expect(snapshotBefore).not.toBeNull();
    expect(snapshotBefore?.name).toBe('Эфиопия натуральная');
    expect(snapshotBefore?.dose_per_serving_g).toBe(18);
    expect(snapshotBefore?.recipe_version).toBe(1);

    // Правка рецепта НЕ меняет снимок сессии (D1: снимок неизменяем).
    await recipes.update(recipe.id, {
      attributes: { name: 'Эфиопия изменённая', dose_per_serving_g: 22 },
    });

    await store.getState().loadDetail(sessionId);
    expect(store.getState().snapshot?.name).toBe('Эфиопия натуральная');
    expect(store.getState().snapshot?.dose_per_serving_g).toBe(18);
    expect(store.getState().snapshot?.recipe_version).toBe(1);
  });

  it('loadDetail: отсутствующая сессия → detail null, ошибок нет', async () => {
    const { store } = await createTestContext();
    await store.getState().loadDetail('550e8400-e29b-41d4-a716-446655440099');
    expect(store.getState().detail).toBeNull();
    expect(store.getState().snapshot).toBeNull();
    expect(store.getState().error).toBeNull();
  });
});

describe('brew-session-store — отмена (BREW_VOID, B-8)', () => {
  it('voidSession: voided=true, void_occurred_at зафиксирован, reason сохранён', async () => {
    const { db, recipes, store } = await createTestContext();
    const recipe = await recipes.create(makeRecipeInput());
    await seedCoffeeLot(db);
    const view = await store.getState().createSession({
      recipeId: recipe.id,
      servingsCount: 1,
      lotAllocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });
    const sessionId = (view as NonNullable<typeof view>).id;
    await store.getState().loadDetail(sessionId);

    const beforeMs = Date.now();
    const ok = await store.getState().voidSession(sessionId, 'Пролитая порция');
    const afterMs = Date.now();

    expect(ok).toBe(true);
    expect(store.getState().error).toBeNull();
    expect(store.getState().detail?.voided).toBe(true);
    const voidedAt = Date.parse(store.getState().detail?.void_occurred_at ?? '');
    expect(voidedAt).toBeGreaterThanOrEqual(beforeMs - 1000);
    expect(voidedAt).toBeLessThanOrEqual(afterMs + 1000);
    // Список перезагружен: бейдж «ОТМЕНЕНА» (Q5=(a)).
    expect(store.getState().sessions[0]?.voided).toBe(true);
    // Одна строка brew_void (B-8), reason сохранён.
    expect(await countRows(db, 'brew_void')).toBe(1);
    const voidRow = await db.getFirst<Record<string, unknown>>(
      'SELECT reason FROM brew_void WHERE brew_session_id = ?',
      [sessionId],
    );
    expect(voidRow?.['reason']).toBe('Пролитая порция');
  });

  it('voidSession: пустая причина → reason null (опциональность)', async () => {
    const { db, recipes, store } = await createTestContext();
    const recipe = await recipes.create(makeRecipeInput());
    await seedCoffeeLot(db);
    const view = await store.getState().createSession({
      recipeId: recipe.id,
      servingsCount: 1,
      lotAllocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });
    const sessionId = (view as NonNullable<typeof view>).id;

    const ok = await store.getState().voidSession(sessionId, '   ');
    expect(ok).toBe(true);
    const voidRow = await db.getFirst<Record<string, unknown>>(
      'SELECT reason FROM brew_void WHERE brew_session_id = ?',
      [sessionId],
    );
    expect(voidRow?.['reason']).toBeNull();
  });

  it('voidSession: повторная отмена → ALREADY_VOIDED, строка brew_void одна (B-8)', async () => {
    const { db, recipes, store } = await createTestContext();
    const recipe = await recipes.create(makeRecipeInput());
    await seedCoffeeLot(db);
    const view = await store.getState().createSession({
      recipeId: recipe.id,
      servingsCount: 1,
      lotAllocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });
    const sessionId = (view as NonNullable<typeof view>).id;

    const first = await store.getState().voidSession(sessionId, 'Первая отмена');
    expect(first).toBe(true);

    const second = await store.getState().voidSession(sessionId, 'Вторая отмена');
    expect(second).toBe(false);
    expect(store.getState().error).toContain('ALREADY_VOIDED');
    // B-8: не более одного BREW_VOID на сессию.
    expect(await countRows(db, 'brew_void')).toBe(1);
  });

  it('Б-12: сбой первой отмены отправки — повторная использует тот же op_id', async () => {
    const { db, recipes, store } = await createTestContext({
      createExecutor: () => new FailOnceSqlExecutor(
        new NodeSqliteExecutor(),
        'INSERT INTO brew_void',
      ),
    });
    const recipe = await recipes.create(makeRecipeInput());
    await seedCoffeeLot(db);
    const view = await store.getState().createSession({
      recipeId: recipe.id,
      servingsCount: 1,
      lotAllocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });
    const sessionId = (view as NonNullable<typeof view>).id;
    const slot = `void:${sessionId}`;

    // Первая отправка: INSERT brew_void падает → false, слот хранит op_id.
    const first = await store.getState().voidSession(sessionId, 'Первая отправка');
    expect(first).toBe(false);
    expect(store.getState().error).toBe('Непредвиденная ошибка; повторите попытку.');
    const opId = store.getState().pendingOpIds[slot];
    expect(opId).toBeDefined();
    expect(UUID_V7_RE.test(opId as string)).toBe(true);

    // Повторная отправка: тот же op_id (Б-12), brew_void записан ровно
    // один раз.
    const retry = await store.getState().voidSession(sessionId, 'Первая отправка');
    expect(retry).toBe(true);
    expect(store.getState().pendingOpIds[slot]).toBeUndefined();
    expect(await countRows(db, 'brew_void')).toBe(1);
  });
});

describe('brew-session-store — describeBrewSessionError (§8 брифа)', () => {
  it('доменная ошибка: код + сообщение валидации', () => {
    const error = new BrewSessionValidationError('SERVINGS_COUNT_INVALID', 'порции должны быть целыми');
    expect(describeBrewSessionError(error)).toBe('SERVINGS_COUNT_INVALID: порции должны быть целыми');
  });

  it('repository-ошибка: код + сообщение', () => {
    const error = new BrewSessionRepositoryError('ALREADY_VOIDED', 'сессия уже отменена');
    expect(describeBrewSessionError(error)).toBe('ALREADY_VOIDED: сессия уже отменена');
  });

  it('RB-EQ3: новые коды оборудования дают человекочитаемый текст', () => {
    expect(
      describeBrewSessionError(new BrewSessionValidationError('EQUIPMENT_IDS_INVALID', 'id оборудования не UUID')),
    ).toBe('EQUIPMENT_IDS_INVALID: id оборудования не UUID');
    expect(
      describeBrewSessionError(new BrewSessionValidationError('EQUIPMENT_IDS_DUPLICATE', 'дубли id оборудования')),
    ).toBe('EQUIPMENT_IDS_DUPLICATE: дубли id оборудования');
    expect(
      describeBrewSessionError(new BrewSessionRepositoryError('EQUIPMENT_NOT_ACTIVE', 'оборудование не активно')),
    ).toBe('EQUIPMENT_NOT_ACTIVE: оборудование не активно');
  });

  it('неизвестная ошибка: обобщённое сообщение без утечки деталей', () => {
    expect(describeBrewSessionError(new Error('secret internals'))).toBe(
      'Непредвиденная ошибка; повторите попытку.',
    );
    expect(describeBrewSessionError('строка')).toBe('Непредвиденная ошибка; повторите попытку.');
    expect(describeBrewSessionError(null)).toBe('Непредвиденная ошибка; повторите попытку.');
  });
});
describe('brew-session-store — detailCost (RB-FIN1)', () => {
  const LOT_USD = '018f3b2e-7c4a-7abc-8cde-f01234567811';

  /** Партия USD: seedCoffeeLot захардкожен на RUB, свой сид. */
  async function seedUsdLot(db: CoffeeCalendarDatabase): Promise<void> {
    await db.run(
      'INSERT INTO coffee_lot (id, name, purchase_weight_g, purchase_price, discount,'
        + ' shipping, currency, purchased_at, version, updated_at, deleted_at)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)',
      [LOT_USD, 'USD-партия', 1000, 6000, 0, 0, 'USD', NOW_ISO, NOW_ISO, null],
    );
    await db.run(
      'INSERT INTO inventory_movement (op_id, lot_id, type, quantity_grams, occurred_at,'
        + ' brew_session_id, correction_of, device_id, note)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [`op-seed-${LOT_USD}`, LOT_USD, 'MOVEMENT_PURCHASE', 1000, NOW_ISO, null, null, DEVICE_ID, null],
    );
  }

  it('одна валюта: detailCost — валюта из партий строк расхода', async () => {
    const { db, recipes, store } = await createTestContext();
    const recipe = await recipes.create(makeRecipeInput());
    await seedCoffeeLot(db);

    expect(store.getState().detailCost).toBeNull();

    const view = await store.getState().createSession({
      recipeId: recipe.id,
      servingsCount: 2,
      lotAllocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });
    const created = view as NonNullable<typeof view>;
    await store.getState().loadConsumptionLinks(created.id);

    expect(store.getState().detailCost).toEqual({
      sessionId: created.id,
      currency: 'RUB',
      reason: 'OK',
    });
  });

  it('смешанные валюты: detailCost — валюта null, MIXED_CURRENCY', async () => {
    const { db, recipes, store } = await createTestContext();
    await seedCoffeeLot(db);
    await seedUsdLot(db);
    const recipe = await recipes.create(makeRecipeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 5000, position: 1, label: 'Компонент 1' },
        { ingredient_type: 'COFFEE', share_bps: 5000, position: 2, label: 'Компонент 2' },
      ],
    }));

    const view = await store.getState().createSession({
      recipeId: recipe.id,
      servingsCount: 2,
      lotAllocations: [
        { ingredient_position: 1, lot_id: COFFEE_LOT_ID },
        { ingredient_position: 2, lot_id: LOT_USD },
      ],
    });
    const created = view as NonNullable<typeof view>;
    await store.getState().loadConsumptionLinks(created.id);

    expect(store.getState().detailCost).toEqual({
      sessionId: created.id,
      currency: null,
      reason: 'MIXED_CURRENCY',
    });
  });
});

describe('brew-session-store — аналитика (RB-FIN2)', () => {
  const ANALYTICS_LOT_RUB = '018f3b2e-7c4a-7abc-8cde-f01234567820';
  const ANALYTICS_LOT_USD = '018f3b2e-7c4a-7abc-8cde-f01234567821';
  const DAY_MS = 24 * 60 * 60 * 1000;

  /** Партия с ненулевой ценой: seedCoffeeLot захардкожен на цену 0. */
  async function seedPricedLot(
    db: CoffeeCalendarDatabase,
    lotId: string,
    name: string,
    weightG: number,
    priceMinor: number,
    currency: string,
  ): Promise<void> {
    await db.run(
      'INSERT INTO coffee_lot (id, name, purchase_weight_g, purchase_price, discount,'
        + ' shipping, currency, purchased_at, version, updated_at, deleted_at)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [lotId, name, weightG, priceMinor, 0, 0, currency, NOW_ISO, 1, NOW_ISO, null],
    );
    await db.run(
      'INSERT INTO inventory_movement (op_id, lot_id, type, quantity_grams, occurred_at,'
        + ' brew_session_id, correction_of, device_id, note)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [`op-seed-${lotId}`, lotId, 'MOVEMENT_PURCHASE', weightG, NOW_ISO, null, null, DEVICE_ID, null],
    );
  }

  it('начальное состояние: аналитика не загружена, пресет 30d', async () => {
    const { store } = await createTestContext();
    const state = store.getState();
    expect(state.analytics).toBeNull();
    expect(state.analyticsPreset).toBe('30d');
    expect(state.analyticsLoading).toBe(false);
    expect(state.analyticsError).toBeNull();
  });

  it('loadAnalytics("all"): сверочный расчёт по ручным числам', async () => {
    const { db, recipes, store } = await createTestContext();
    // RUB-партия: 1200.00 / 500 g → 240 minor/g; USD-партия: 60.00 / 1000 g
    // → 6 minor/g. Сессия 2×18 g = 36 g → 8640 RUB / 216 USD.
    await seedPricedLot(db, ANALYTICS_LOT_RUB, 'RUB-партия', 500, 120_000, 'RUB');
    await seedPricedLot(db, ANALYTICS_LOT_USD, 'USD-партия', 1000, 6_000, 'USD');
    const rubRecipe = await recipes.create(makeRecipeInput());
    const mixedRecipe = await recipes.create(makeRecipeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 5000, position: 1, label: 'Компонент 1' },
        { ingredient_type: 'COFFEE', share_bps: 5000, position: 2, label: 'Компонент 2' },
      ],
    }));

    // Сессия 1 (RUB, 8640).
    await store.getState().createSession({
      recipeId: rubRecipe.id,
      servingsCount: 2,
      lotAllocations: [{ ingredient_position: 1, lot_id: ANALYTICS_LOT_RUB }],
    });
    // Сессия 2 (RUB, 8640) — среднее 8640.
    await store.getState().createSession({
      recipeId: rubRecipe.id,
      servingsCount: 2,
      lotAllocations: [{ ingredient_position: 1, lot_id: ANALYTICS_LOT_RUB }],
    });
    // Сессия 3 (смешанные валюты → стоимость NULL → «без стоимости»).
    await store.getState().createSession({
      recipeId: mixedRecipe.id,
      servingsCount: 2,
      lotAllocations: [
        { ingredient_position: 1, lot_id: ANALYTICS_LOT_RUB },
        { ingredient_position: 2, lot_id: ANALYTICS_LOT_USD },
      ],
    });
    // Сессия 4 (USD, 216).
    await store.getState().createSession({
      recipeId: rubRecipe.id,
      servingsCount: 2,
      lotAllocations: [{ ingredient_position: 1, lot_id: ANALYTICS_LOT_USD }],
    });
    // Сессия 5 (VOIDED) — исключается из всех показателей.
    const voided = await store.getState().createSession({
      recipeId: rubRecipe.id,
      servingsCount: 2,
      lotAllocations: [{ ingredient_position: 1, lot_id: ANALYTICS_LOT_RUB }],
    });
    await store.getState().voidSession((voided as NonNullable<typeof voided>).id, 'RB-FIN2 стор');

    await store.getState().loadAnalytics('all');

    // Рукописно: 4 сессии (1,2,3,4), 8 чашек; RUB 8640+8640=17280 (среднее
    // 8640), USD 216 (среднее 216); без стоимости — 1 (смешанновалютная).
    expect(store.getState().analytics).toEqual({
      sessionCount: 4,
      totalServings: 8,
      sessionsWithoutCost: 1,
      currencyBlocks: [
        { currency: 'RUB', totalMinor: 17280, sessionCount: 2, averageMinor: 8640 },
        { currency: 'USD', totalMinor: 216, sessionCount: 1, averageMinor: 216 },
      ],
    });
    expect(store.getState().analyticsError).toBeNull();
    expect(store.getState().analyticsLoading).toBe(false);
  });

  it('30d-пресет: cutoff от часов устройства — старая сессия исключается', async () => {
    const { db, recipes, store } = await createTestContext();
    const recipe = await recipes.create(makeRecipeInput());
    await seedCoffeeLot(db);
    const view = await store.getState().createSession({
      recipeId: recipe.id,
      servingsCount: 2,
      lotAllocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });
    const occurredMs = Date.parse((view as NonNullable<typeof view>).occurred_at);

    // Часы устройства +40 суток: cutoff «30d» позже occurred_at сессии.
    const dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(occurredMs + 40 * DAY_MS);
    try {
      await store.getState().loadAnalytics('30d');
      expect(store.getState().analytics?.sessionCount).toBe(0);

      // «Всё время»: ветка SQL без фильтра — сессия входит.
      await store.getState().loadAnalytics('all');
      expect(store.getState().analytics?.sessionCount).toBe(1);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('неизвестный пресет: ошибка ANALYTICS_PRESET_UNKNOWN, запрос не выполняется', async () => {
    const { store } = await createTestContext();
    await store.getState().loadAnalytics('bogus' as AnalyticsPresetId);
    expect(store.getState().analytics).toBeNull();
    expect(store.getState().analyticsError).toContain('ANALYTICS_PRESET_UNKNOWN');
    expect(store.getState().analyticsLoading).toBe(false);
  });

  it('ошибка репозитория: сообщение в analyticsError, броска нет', async () => {
    const { store } = await createTestContext({
      // Отказ ровно на аналитическом запросе (подстрока SQL-выборки).
      createExecutor: () => new FailOnceSqlExecutor(new NodeSqliteExecutor(), 'lot_currency_count'),
    });
    await store.getState().loadAnalytics('all');
    expect(store.getState().analytics).toBeNull();
    expect(store.getState().analyticsError).toBe('Непредвиденная ошибка; повторите попытку.');
    expect(store.getState().analyticsLoading).toBe(false);
  });

  it('переключение пресетов: устаревший ответ отбрасывается', async () => {
    const { db, recipes, store } = await createTestContext();
    const recipe = await recipes.create(makeRecipeInput());
    await seedCoffeeLot(db);
    const view = await store.getState().createSession({
      recipeId: recipe.id,
      servingsCount: 2,
      lotAllocations: [{ ingredient_position: 1, lot_id: COFFEE_LOT_ID }],
    });
    const occurredMs = Date.parse((view as NonNullable<typeof view>).occurred_at);

    // Часы +40 суток: «30d» вернул бы 0 сессий, «all» — 1. Оба запроса
    // запущены без ожидания; применя обязан быть ответ «all»
    // (защита analyticsRequestId: устаревший ответ не затирает свежий).
    const dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(occurredMs + 40 * DAY_MS);
    try {
      const first = store.getState().loadAnalytics('30d');
      const second = store.getState().loadAnalytics('all');
      await Promise.all([first, second]);

      expect(store.getState().analyticsPreset).toBe('all');
      expect(store.getState().analytics?.sessionCount).toBe(1);
      expect(store.getState().analyticsError).toBeNull();
    } finally {
      dateNowSpy.mockRestore();
    }
  });
});
