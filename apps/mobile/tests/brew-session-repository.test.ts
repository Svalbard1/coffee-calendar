/**
 * Тесты BrewSessionRepository (RB-BS1): создание сессии + снимка,
 * чтение, список, отмена (BREW_VOID), идемпотентность Б-12, атомарность
 * транзакции — через полный стек Database Layer (CoffeeCalendarDatabase
 * + Migration Runner + реальный SQLite).
 *
 * Используется реальный SQLite (node:sqlite) — это НЕ проверка native
 * SQLCipher (соответствует принятому в проекте подходу к тестам DB-слоя).
 */
import { BrewSessionValidationError } from '../src/domain/brew-session/validation';
import type { LotAllocation, NewBrewSessionInput, NewBrewVoidInput } from '../src/domain/brew-session/types';
import type { NewEquipmentInput } from '../src/domain/equipment/types';
import type { NewRecipeInput } from '../src/domain/recipe/types';
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import type { RawSqlExecutor, SQLiteBindParams, SQLiteRunResult } from '../src/db/types';
import { RecipeRepository } from '../src/repositories/recipe-repository';
import { EquipmentRepository } from '../src/repositories/equipment-repository';
import {
  BrewSessionRepository,
  BrewSessionRepositoryError,
} from '../src/repositories/brew-session-repository';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';

const NOW_ISO = '2026-12-25T10:00:00.000Z';
const LATER_ISO = '2026-12-25T11:00:00.000Z';
const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440000';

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

function makeSessionInput(overrides: Partial<NewBrewSessionInput> = {}): NewBrewSessionInput {
  return {
    recipe_id: '', // заполняется тестом после создания рецепта
    servings_count: 2,
    occurred_at: NOW_ISO,
    device_id: DEVICE_ID,
    // RB-CONS1: стандартный рецепт makeRecipeInput имеет единственный
    // COFFEE-компонент (position 1); по умолчанию аллокация на LOT_ID.
    // Тесты, реально создающие сессию, сеют партию через seedLot().
    lot_allocations: [lotAllocation(LOT_ID)],
    ...overrides,
  };
}

// RB-CONS1: фиксированные id партий для фикстур (UUIDv7-формат).
const LOT_ID = '018f3b2e-7c4a-7abc-8cde-f012345678a0';
const LOT_ID_2 = '018f3b2e-7c4a-7abc-8cde-f012345678a1';

function lotAllocation(lotId: string, position = 1): LotAllocation {
  return { ingredient_position: position, lot_id: lotId };
}

/**
 * Сеет партию + покупку (MOVEMENT_PURCHASE, weightG > 0) напрямую через
 * db.run — журнал append-only, доменный слой здесь не нужен.
 * Возвращает id партии.
 */
async function seedLot(
  db: CoffeeCalendarDatabase,
  lotId: string,
  weightG: number,
  opts: {
    name?: string;
    deletedAt?: string | null;
    // RB-FIN1: переопределение purchase-фактов для тестов стоимости.
    priceMinor?: number;
    discountMinor?: number;
    shippingMinor?: number;
    currency?: string;
  } = {},
): Promise<string> {
  await db.run(
    'INSERT INTO coffee_lot'
      + ' (id, name, purchase_weight_g, purchase_price, discount, shipping,'
      + ' currency, purchased_at, version, updated_at, deleted_at)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)',
    [
      lotId, opts.name ?? 'Тестовая партия', weightG, opts.priceMinor ?? 0,
      opts.discountMinor ?? 0, opts.shippingMinor ?? 0, opts.currency ?? 'RUB',
      NOW_ISO, NOW_ISO, opts.deletedAt ?? null,
    ],
  );
  await db.run(
    'INSERT INTO inventory_movement'
      + ' (op_id, lot_id, type, quantity_grams, occurred_at, brew_session_id,'
      + ' correction_of, device_id, note)'
      + ' VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, NULL)',
    [
      `018f3b2e-7c4a-7abc-8cde-f012345678f${lotId.slice(-1)}`,
      lotId,
      'MOVEMENT_PURCHASE',
      weightG,
      NOW_ISO,
      DEVICE_ID,
    ],
  );
  return lotId;
}

function makeVoidInput(overrides: Partial<NewBrewVoidInput> = {}): NewBrewVoidInput {
  return {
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
  recipes: RecipeRepository;
  equipment: EquipmentRepository;
  repo: BrewSessionRepository;
  now: { iso: string };
}

async function createTestRepo(): Promise<TestRepo> {
  const store = new FakeSecureStore();
  const keyProvider = new SecureStoreKeyProvider(store, new FakeCsprng());
  const scripted = new ScriptedExecutor(new NodeSqliteExecutor(), {
    cipherVersion: '4.5.7',
    probes: ['readable', 'readable'],
  });
  const db = new CoffeeCalendarDatabase({
    databaseName: 'brew-session-test.db',
    keyProvider,
    migrations: BUILT_IN_MIGRATIONS,
    createExecutor: async () => scripted,
    lockTimeoutMs: 200,
  });
  await db.initialize();
  const now = { iso: NOW_ISO };
  const recipes = new RecipeRepository({ db, randomSource: new FakeCsprng(), nowIso: () => now.iso });
  const equipment = new EquipmentRepository({ db, randomSource: new FakeCsprng(), nowIso: () => now.iso });
  const repo = new BrewSessionRepository({
    db,
    recipes,
    equipment,
    randomSource: new FakeCsprng(),
    nowIso: () => now.iso,
  });
  return { db, recipes, equipment, repo, now };
}

async function countRows(db: CoffeeCalendarDatabase, table: string): Promise<number> {
  const row = await db.getFirst<Record<string, unknown>>(`SELECT COUNT(*) AS cnt FROM ${table}`);
  return Number(row === null ? -1 : row['cnt']);
}

/** Ожидает BrewSessionRepositoryError с ожидаемым кодом. */
async function expectRepoErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(BrewSessionRepositoryError);
  expect((error as BrewSessionRepositoryError).code).toBe(code);
}

/** Ожидает BrewSessionValidationError с ожидаемым кодом. */
async function expectValidationCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(BrewSessionValidationError);
  expect((error as BrewSessionValidationError).code).toBe(code);
}

describe('BrewSessionRepository.create (B-1, B-3, B-6, D1)', () => {
  it('создаёт сессию и снимок; total_dose по умолчанию = dose × servings', async () => {
    const { db, recipes, repo, now } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500);
    now.iso = LATER_ISO;

    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id }));

    expect(session.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(session.recipe_id).toBe(recipe.id);
    expect(session.method_code).toBe('brew_method_v60');
    expect(session.servings_count).toBe(2);
    expect(session.total_dose).toBe(36);
    expect(session.created_at).toBe(LATER_ISO);
    expect(session.voided).toBe(false);
    expect(session.void_occurred_at).toBeNull();
    expect(await countRows(db, 'brew_session')).toBe(1);
    expect(await countRows(db, 'recipe_snapshot')).toBe(1);
    expect(await countRows(db, 'recipe_snapshot_ingredient')).toBe(1);
  });

  it('снимок содержит атрибуты рецепта и состав (D1)', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500);
    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id }));

    const snapshot = await repo.getSnapshot(session.id);
    expect(snapshot).not.toBeNull();
    expect(snapshot?.name).toBe('Эфиопия натуральная');
    expect(snapshot?.method_display_name).toBe('V60 / pour-over');
    expect(snapshot?.recipe_version).toBe(1);
    expect(snapshot?.dose_per_serving_g).toBe(18);
    expect(snapshot?.brew_session_id).toBe(session.id);
    expect(snapshot?.ingredients).toHaveLength(1);
    expect(snapshot?.ingredients[0]?.ingredient_type).toBe('COFFEE');
  });

  it('ручное исправление total_dose перекрывает произведение (N-13/RB-BS1)', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500);
    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id, total_dose: 40 }));
    expect(session.total_dose).toBe(40);
  });

  it('B-12: повторная доставка с тем же op_id не создаёт вторую сессию', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    const opId = '018f3b2e-7c4a-7abc-8cde-f01234567892';
    await seedLot(db, LOT_ID, 500);

    const first = await repo.create(makeSessionInput({ recipe_id: recipe.id, op_id: opId }));
    const second = await repo.create(makeSessionInput({ recipe_id: recipe.id, op_id: opId }));

    expect(second.id).toBe(first.id);
    expect(await countRows(db, 'brew_log_coffee_consumption')).toBe(1);
    expect(await countRows(db, 'inventory_movement')).toBe(2); // покупка + списание
    expect(second.total_dose).toBe(first.total_dose);
    expect(await countRows(db, 'brew_session')).toBe(1);
    expect(await countRows(db, 'recipe_snapshot')).toBe(1);
  });

  it('рецепт не найден → RECIPE_NOT_FOUND', async () => {
    const { repo } = await createTestRepo();
    await expectRepoErrorCode(
      repo.create(makeSessionInput({ recipe_id: '00000000-0000-7000-8000-000000000000' })),
      'RECIPE_NOT_FOUND',
    );
  });

  it('ARCHIVED-рецепт → RECIPE_NOT_ACTIVE (B-6)', async () => {
    const { recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await recipes.archive(recipe.id);
    await expectValidationCode(repo.create(makeSessionInput({ recipe_id: recipe.id })), 'RECIPE_NOT_ACTIVE');
  });

  it('невалидный вход → BrewSessionValidationError', async () => {
    const { recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await expectValidationCode(
      repo.create(makeSessionInput({ recipe_id: recipe.id, servings_count: 0 })),
      'SERVINGS_COUNT_INVALID',
    );
    await expectValidationCode(
      repo.create(makeSessionInput({ recipe_id: recipe.id, device_id: 'bad' })),
      'DEVICE_ID_INVALID',
    );
  });

  it('B-1: сбой посередине записи откатывает транзакцию целиком', async () => {
    const store = new FakeSecureStore();
    const keyProvider = new SecureStoreKeyProvider(store, new FakeCsprng());
    // Cipher-пробы обслуживает ScriptedExecutor; FailOnSqlExecutor ловит
    // реальный INSERT состава снимка (атомарность — как в recipe-тестах).
    const failing = new ScriptedExecutor(
      new FailOnSqlExecutor(new NodeSqliteExecutor(), 'INSERT INTO recipe_snapshot_ingredient', 1),
      { cipherVersion: '4.5.7', probes: ['readable', 'readable'] },
    );
    const db = new CoffeeCalendarDatabase({
      databaseName: 'brew-session-atomicity.db',
      keyProvider,
      migrations: BUILT_IN_MIGRATIONS,
      createExecutor: async () => failing,
      lockTimeoutMs: 200,
    });
    await db.initialize();
    const recipes = new RecipeRepository({ db, randomSource: new FakeCsprng(), nowIso: () => NOW_ISO });
    const equipment = new EquipmentRepository({ db, randomSource: new FakeCsprng(), nowIso: () => NOW_ISO });
    const repo = new BrewSessionRepository({ db, recipes, equipment, randomSource: new FakeCsprng(), nowIso: () => NOW_ISO });

    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500);
    await expect(repo.create(makeSessionInput({ recipe_id: recipe.id }))).rejects.toThrow(/deliberate failure/);

    expect(await countRows(db, 'brew_session')).toBe(0);
    expect(await countRows(db, 'recipe_snapshot')).toBe(0);
    expect(await countRows(db, 'recipe_snapshot_ingredient')).toBe(0);
  });
});

describe('BrewSessionRepository.create — оборудование (RB-EQ3)', () => {
  it('0/1/N equipment: создаёт соответствующее число связей', async () => {
    const { db, recipes, equipment, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500);

    await repo.create(makeSessionInput({ recipe_id: recipe.id }));
    expect(await countRows(db, 'brew_session_equipment')).toBe(0);

    const eq1 = await equipment.createEquipment(makeEquipmentInput());
    await repo.create(makeSessionInput({ recipe_id: recipe.id, equipment_ids: [eq1.id] }));
    expect(await countRows(db, 'brew_session_equipment')).toBe(1);

    const eq2 = await equipment.createEquipment(makeEquipmentInput({ name: 'Гриндер' }));
    await repo.create(makeSessionInput({ recipe_id: recipe.id, equipment_ids: [eq1.id, eq2.id] }));
    expect(await countRows(db, 'brew_session_equipment')).toBe(3);
  });

  it('settings_snapshot заполняется из equipment.settings; null → NULL (Q1=(a))', async () => {
    const { db, recipes, equipment, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    const withSettings = await equipment.createEquipment(
      makeEquipmentInput({ settings: { steam_wand: true } }),
    );
    const withoutSettings = await equipment.createEquipment(makeEquipmentInput());
    await seedLot(db, LOT_ID, 500);

    await repo.create(
      makeSessionInput({ recipe_id: recipe.id, equipment_ids: [withSettings.id, withoutSettings.id] }),
    );

    const rows = await db.getAll<Record<string, unknown>>(
      'SELECT equipment_id, settings_snapshot FROM brew_session_equipment ORDER BY id',
    );
    const byEquipment = new Map(rows.map((row) => [String(row['equipment_id']), row['settings_snapshot']]));
    expect(byEquipment.get(withSettings.id)).not.toBeNull();
    expect(JSON.parse(String(byEquipment.get(withSettings.id)))).toEqual({ steam_wand: true });
    expect(byEquipment.get(withoutSettings.id)).toBeNull();
  });

  it('неизвестный equipment → EQUIPMENT_NOT_ACTIVE', async () => {
    const { recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await expectRepoErrorCode(
      repo.create(
        makeSessionInput({ recipe_id: recipe.id, equipment_ids: ['00000000-0000-7000-8000-000000000000'] }),
      ),
      'EQUIPMENT_NOT_ACTIVE',
    );
  });

  it('tombstone equipment → EQUIPMENT_NOT_ACTIVE (EQ-6/EQ-15)', async () => {
    const { recipes, equipment, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    const eq = await equipment.createEquipment(makeEquipmentInput());
    await equipment.tombstoneEquipment(eq.id);
    await expectRepoErrorCode(
      repo.create(makeSessionInput({ recipe_id: recipe.id, equipment_ids: [eq.id] })),
      'EQUIPMENT_NOT_ACTIVE',
    );
  });

  it('дубли ids → EQUIPMENT_IDS_DUPLICATE', async () => {
    const { recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    const dupUuid = '018f3b2e-7c4a-7abc-8cde-f01234567807';
    await expectValidationCode(
      repo.create(makeSessionInput({ recipe_id: recipe.id, equipment_ids: [dupUuid, dupUuid] })),
      'EQUIPMENT_IDS_DUPLICATE',
    );
  });

  it('битый формат id → EQUIPMENT_IDS_INVALID', async () => {
    const { recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await expectValidationCode(
      repo.create(makeSessionInput({ recipe_id: recipe.id, equipment_ids: ['bad'] })),
      'EQUIPMENT_IDS_INVALID',
    );
  });

  it('B-12: повторный op_id не дублирует связи', async () => {
    const { db, recipes, equipment, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    const eq = await equipment.createEquipment(makeEquipmentInput());
    const opId = '018f3b2e-7c4a-7abc-8cde-f01234567893';
    await seedLot(db, LOT_ID, 500);

    const first = await repo.create(
      makeSessionInput({ recipe_id: recipe.id, op_id: opId, equipment_ids: [eq.id] }),
    );
    const second = await repo.create(
      makeSessionInput({ recipe_id: recipe.id, op_id: opId, equipment_ids: [eq.id] }),
    );

    expect(second.id).toBe(first.id);
    expect(await countRows(db, 'brew_log_coffee_consumption')).toBe(1);
    expect(await countRows(db, 'brew_session')).toBe(1);
    expect(await countRows(db, 'brew_session_equipment')).toBe(1);
  });

  it('B-4: сбой при вставке связи откатывает сессию и связи целиком', async () => {
    const store = new FakeSecureStore();
    const keyProvider = new SecureStoreKeyProvider(store, new FakeCsprng());
    const failing = new ScriptedExecutor(
      new FailOnSqlExecutor(new NodeSqliteExecutor(), 'INSERT INTO brew_session_equipment', 1),
      { cipherVersion: '4.5.7', probes: ['readable', 'readable'] },
    );
    const db = new CoffeeCalendarDatabase({
      databaseName: 'brew-session-equipment-atomicity.db',
      keyProvider,
      migrations: BUILT_IN_MIGRATIONS,
      createExecutor: async () => failing,
      lockTimeoutMs: 200,
    });
    await db.initialize();
    const recipes = new RecipeRepository({ db, randomSource: new FakeCsprng(), nowIso: () => NOW_ISO });
    const equipment = new EquipmentRepository({ db, randomSource: new FakeCsprng(), nowIso: () => NOW_ISO });
    const repo = new BrewSessionRepository({ db, recipes, equipment, randomSource: new FakeCsprng(), nowIso: () => NOW_ISO });

    const recipe = await recipes.create(makeRecipeInput());
    const eq = await equipment.createEquipment(makeEquipmentInput());
    await seedLot(db, LOT_ID, 500);
    await expect(
      repo.create(makeSessionInput({ recipe_id: recipe.id, equipment_ids: [eq.id] })),
    ).rejects.toThrow(/deliberate failure/);

    expect(await countRows(db, 'brew_session')).toBe(0);
    expect(await countRows(db, 'brew_session_equipment')).toBe(0);
  });
});

describe('BrewSessionRepository.getById/list (чтение)', () => {
  it('getById: существующая сессия — представление с voided=false; отсутствующая — null', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500);
    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id }));

    const loaded = await repo.getById(session.id);
    expect(loaded).not.toBeNull();
    expect(loaded?.id).toBe(session.id);
    expect(loaded?.voided).toBe(false);

    expect(await repo.getById('00000000-0000-7000-8000-000000000000')).toBeNull();
  });

  it('list: фильтр по recipe_id, диапазон occurred_at, порядок DESC, limit/offset', async () => {
    const { db, recipes, repo, now } = await createTestRepo();
    const recipeA = await recipes.create(makeRecipeInput());
    const recipeB = await recipes.create(makeRecipeInput({ name: 'Бразилия' }));
    await seedLot(db, LOT_ID, 500);

    now.iso = '2026-12-25T09:00:00.000Z';
    const early = await repo.create(makeSessionInput({ recipe_id: recipeA.id, occurred_at: '2026-12-25T08:00:00.000Z' }));
    now.iso = '2026-12-25T10:00:00.000Z';
    const late = await repo.create(makeSessionInput({ recipe_id: recipeA.id, occurred_at: '2026-12-25T12:00:00.000Z' }));
    const other = await repo.create(makeSessionInput({ recipe_id: recipeB.id, occurred_at: '2026-12-25T11:00:00.000Z' }));

    const all = await repo.list();
    expect(all.map((s) => s.id)).toEqual([late.id, other.id, early.id]);

    const byRecipe = await repo.list({ recipeId: recipeA.id });
    expect(byRecipe.map((s) => s.id)).toEqual([late.id, early.id]);

    const ranged = await repo.list({ from: '2026-12-25T10:30:00.000Z', to: '2026-12-25T12:30:00.000Z' });
    expect(ranged.map((s) => s.id)).toEqual([late.id, other.id]);

    const paged = await repo.list({ limit: 1, offset: 1 });
    expect(paged.map((s) => s.id)).toEqual([other.id]);
  });

  it('getSnapshot: состав отсортирован по position; отсутствующий снимок — null', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 10000, position: 2, label: 'Кофе' },
        { ingredient_type: 'MILK', quantity: 100, unit: 'ML', position: 1 },
      ],
    }));
    await seedLot(db, LOT_ID, 500);
    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id, lot_allocations: [lotAllocation(LOT_ID, 2)] }));

    const snapshot = await repo.getSnapshot(session.id);
    expect(snapshot?.ingredients.map((i) => i.position)).toEqual([1, 2]);

    expect(await repo.getSnapshot('00000000-0000-7000-8000-000000000000')).toBeNull();
  });
});

describe('BrewSessionRepository.voidBrewSession (BREW_VOID, B-7, B-8, B-12)', () => {
  it('отменяет сессию: новая строка brew_void, оригинал остаётся в истории (B-8)', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500);
    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id }));

    const voidEvent = await repo.voidBrewSession(session.id, makeVoidInput({ reason: 'ошибка дозировки' }));

    expect(voidEvent.correction_of).toBe(session.op_id);
    expect(voidEvent.brew_session_id).toBe(session.id);
    expect(voidEvent.occurred_at).toBe(LATER_ISO);
    expect(voidEvent.reason).toBe('ошибка дозировки');
    expect(await countRows(db, 'brew_session')).toBe(1);
    expect(await countRows(db, 'brew_void')).toBe(1);

    const view = await repo.getById(session.id);
    expect(view?.voided).toBe(true);
    expect(view?.void_occurred_at).toBe(LATER_ISO);
  });

  it('B-8: вторая отмена той же сессии → ALREADY_VOIDED', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500);
    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id }));
    await repo.voidBrewSession(session.id, makeVoidInput());

    await expectRepoErrorCode(repo.voidBrewSession(session.id, makeVoidInput()), 'ALREADY_VOIDED');
  });

  it('отсутствующая сессия → BREW_SESSION_NOT_FOUND', async () => {
    const { repo } = await createTestRepo();
    await expectRepoErrorCode(
      repo.voidBrewSession('00000000-0000-7000-8000-000000000000', makeVoidInput()),
      'BREW_SESSION_NOT_FOUND',
    );
  });

  it('B-12: повторная доставка с тем же op_id возвращает существующий BrewVoid', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500);
    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id }));
    const opId = '018f3b2e-7c4a-7abc-8cde-f01234567894';

    const first = await repo.voidBrewSession(session.id, makeVoidInput({ op_id: opId }));
    const second = await repo.voidBrewSession(session.id, makeVoidInput({ op_id: opId }));

    expect(second.op_id).toBe(first.op_id);
    expect(second.correction_of).toBe(first.correction_of);
    expect(await countRows(db, 'brew_void')).toBe(1);
  });

  it('невалидный вход отмены → BrewSessionValidationError', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500);
    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id }));

    await expectValidationCode(
      repo.voidBrewSession(session.id, makeVoidInput({ device_id: 'bad' })),
      'BREW_VOID_DEVICE_ID_INVALID',
    );
    await expectValidationCode(
      repo.voidBrewSession(session.id, makeVoidInput({ occurred_at: 'nope' })),
      'BREW_VOID_TIMESTAMP_INVALID',
    );
  });
});

describe('BrewSessionRepository.create — RB-CONS1 (MOVEMENT_CONSUMPTION, И-9, RD-B4, Q3)', () => {
  it('строки потребления + MOVEMENT_CONSUMPTION; И-12: Σ движений = −total_dose, Σ Consumption = total_dose', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500);

    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id }));

    const consumptions = await db.getAll<Record<string, unknown>>(
      'SELECT lot_id, grams, share_bps FROM brew_log_coffee_consumption ORDER BY id',
    );
    expect(consumptions).toHaveLength(1);
    expect(consumptions[0]?.lot_id).toBe(LOT_ID);
    expect(consumptions[0]?.grams).toBe(36); // 18 г × 2 порции
    expect(consumptions[0]?.share_bps).toBe(10000);

    const movements = await db.getAll<Record<string, unknown>>(
      "SELECT quantity_grams FROM inventory_movement"
        + " WHERE brew_session_id = ? AND type = 'MOVEMENT_CONSUMPTION'",
      [session.id],
    );
    expect(movements).toHaveLength(1);
    expect(movements[0]?.quantity_grams).toBe(-36);

    const balance = await db.getFirst<{ total: number }>(
      'SELECT COALESCE(SUM(quantity_grams), 0) AS total FROM inventory_movement WHERE lot_id = ?',
      [LOT_ID],
    );
    expect(balance?.total).toBe(464);
  });

  it('Q3: несколько партий — метод наибольших остатков; Σ share_bps компонентов = 10000', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 3000, position: 1, label: 'Эфиопия' },
        { ingredient_type: 'COFFEE', share_bps: 7000, position: 2, label: 'Бразилия' },
      ],
    }));
    await seedLot(db, LOT_ID, 500);
    await seedLot(db, LOT_ID_2, 500);

    const session = await repo.create(makeSessionInput({
      recipe_id: recipe.id,
      lot_allocations: [lotAllocation(LOT_ID, 1), lotAllocation(LOT_ID_2, 2)],
    }));

    const consumptions = await db.getAll<Record<string, unknown>>(
      'SELECT lot_id, grams, share_bps FROM brew_log_coffee_consumption ORDER BY id',
    );
    expect(consumptions).toHaveLength(2);
    // total_dose = 36: 3000 → 10.8 → base 10, r 8000; 7000 → 25.2 → base 25, r 2000;
    // remainder 1 → первому по r (позиция 1): 11 / 25.
    expect(consumptions.find((c) => c.lot_id === LOT_ID)?.grams).toBe(11);
    expect(consumptions.find((c) => c.lot_id === LOT_ID)?.share_bps).toBe(3000);
    expect(consumptions.find((c) => c.lot_id === LOT_ID_2)?.grams).toBe(25);
    expect(consumptions.find((c) => c.lot_id === LOT_ID_2)?.share_bps).toBe(7000);

    const sum = await db.getFirst<{ total: number }>(
      "SELECT SUM(quantity_grams) AS total FROM inventory_movement"
        + " WHERE brew_session_id = ? AND type = 'MOVEMENT_CONSUMPTION'",
      [session.id],
    );
    expect(sum?.total).toBe(-36);
  });

  it('Q3: два компонента одной партии объединяются в одну строку с суммой долей', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 3000, position: 1, label: 'Эфиопия' },
        { ingredient_type: 'COFFEE', share_bps: 7000, position: 2, label: 'Бразилия' },
      ],
    }));
    await seedLot(db, LOT_ID, 500);

    await repo.create(makeSessionInput({
      recipe_id: recipe.id,
      lot_allocations: [lotAllocation(LOT_ID, 1), lotAllocation(LOT_ID, 2)],
    }));

    const consumptions = await db.getAll<Record<string, unknown>>(
      'SELECT lot_id, grams, share_bps FROM brew_log_coffee_consumption ORDER BY id',
    );
    expect(consumptions).toHaveLength(1);
    expect(consumptions[0]?.lot_id).toBe(LOT_ID);
    expect(consumptions[0]?.grams).toBe(36);
    expect(consumptions[0]?.share_bps).toBe(10000); // 3000 + 7000
  });

  it('N-13: ручная доза — распределение считается от эффективной дозы', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500);

    await repo.create(makeSessionInput({ recipe_id: recipe.id, total_dose: 40 }));

    const consumptions = await db.getAll<Record<string, unknown>>(
      'SELECT grams FROM brew_log_coffee_consumption',
    );
    expect(consumptions[0]?.grams).toBe(40);
  });

  it('LOT_NOT_FOUND: партия не существует', async () => {
    const { recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await expectRepoErrorCode(
      repo.create(makeSessionInput({
        recipe_id: recipe.id,
        lot_allocations: [lotAllocation('018f3b2e-7c4a-7abc-8cde-f012345678ff')],
      })),
      'LOT_NOT_FOUND',
    );
  });

  it('LOT_TOMBSTONED: партия с deleted_at (И-7)', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500, { deletedAt: LATER_ISO });
    await expectRepoErrorCode(
      repo.create(makeSessionInput({ recipe_id: recipe.id })),
      'LOT_TOMBSTONED',
    );
  });

  it('LOT_BALANCE_BLOCKED: остаток партии < 0 — новое списание заблокировано (И-9)', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 100);
    // Прямое списание 150 г (остаток −50): журнал — факт, БД разрешает.
    await db.run(
      'INSERT INTO inventory_movement'
        + ' (op_id, lot_id, type, quantity_grams, occurred_at, brew_session_id,'
        + ' correction_of, device_id, note)'
        + " VALUES (?, ?, 'MOVEMENT_CONSUMPTION', ?, ?, NULL, NULL, ?, NULL)",
      ['018f3b2e-7c4a-7abc-8cde-f012345678b0', LOT_ID, -150, NOW_ISO, DEVICE_ID],
    );
    await expectRepoErrorCode(
      repo.create(makeSessionInput({ recipe_id: recipe.id })),
      'LOT_BALANCE_BLOCKED',
    );
  });

  it('RD-B4: дефицит без подтверждения → LOT_SHORTAGE_CONFIRMATION_REQUIRED с деталями', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 10, { name: 'Малая партия' });

    try {
      await repo.create(makeSessionInput({ recipe_id: recipe.id }));
      throw new Error('ожидалась ошибка дефицита');
    } catch (error) {
      expect(error).toBeInstanceOf(BrewSessionRepositoryError);
      const repoError = error as BrewSessionRepositoryError;
      expect(repoError.code).toBe('LOT_SHORTAGE_CONFIRMATION_REQUIRED');
      expect(repoError.details).toEqual({
        lot_id: LOT_ID,
        lot_name: 'Малая партия',
        balance_grams: 10,
        required_grams: 36,
        resulting_balance_grams: -26,
      });
    }

    // Неудачная операция ничего не записала.
    expect(await countRows(db, 'brew_session')).toBe(0);
    expect(await countRows(db, 'brew_log_coffee_consumption')).toBe(0);
    expect(await countRows(db, 'inventory_movement')).toBe(1); // только покупка
  });

  it('RD-B4: confirm_overdraft=true → перерасход записан (отрицательный остаток)', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 10);

    const session = await repo.create(
      makeSessionInput({ recipe_id: recipe.id, confirm_overdraft: true }),
    );
    expect(session.total_dose).toBe(36);
    expect(await countRows(db, 'brew_log_coffee_consumption')).toBe(1);

    const balance = await db.getFirst<{ total: number }>(
      'SELECT COALESCE(SUM(quantity_grams), 0) AS total FROM inventory_movement WHERE lot_id = ?',
      [LOT_ID],
    );
    expect(balance?.total).toBe(-26);
  });

  it('И-9: после перерасхода новое списание на ту же партию блокируется', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 10);
    await repo.create(makeSessionInput({ recipe_id: recipe.id, confirm_overdraft: true }));

    await expectRepoErrorCode(
      repo.create(makeSessionInput({ recipe_id: recipe.id })),
      'LOT_BALANCE_BLOCKED',
    );
  });

  it('LOT_ALLOCATION_REQUIRED: COFFEE-компонент без аллокации', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500);
    await expectRepoErrorCode(
      repo.create(makeSessionInput({ recipe_id: recipe.id, lot_allocations: [] })),
      'LOT_ALLOCATION_REQUIRED',
    );
  });

  it('LOT_ALLOCATION_UNKNOWN_COMPONENT: позиция не COFFEE-компонент рецепта', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500);
    // Позиция 1 покрыта (иначе раньше сработает LOT_ALLOCATION_REQUIRED),
    // позиция 5 — не компонент рецепта.
    await expectRepoErrorCode(
      repo.create(makeSessionInput({
        recipe_id: recipe.id,
        lot_allocations: [lotAllocation(LOT_ID, 1), lotAllocation(LOT_ID, 5)],
      })),
      'LOT_ALLOCATION_UNKNOWN_COMPONENT',
    );
  });

  it('структурная валидация: дубли позиций и битый lot_id → LOT_ALLOCATIONS_INVALID', async () => {
    const { recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await expectValidationCode(
      repo.create(makeSessionInput({
        recipe_id: recipe.id,
        lot_allocations: [lotAllocation(LOT_ID, 1), lotAllocation(LOT_ID, 1)],
      })),
      'LOT_ALLOCATIONS_INVALID',
    );
    await expectValidationCode(
      repo.create(makeSessionInput({
        recipe_id: recipe.id,
        lot_allocations: [{ ingredient_position: 1, lot_id: 'bad' }],
      })),
      'LOT_ALLOCATIONS_INVALID',
    );
  });
});

describe('BrewSessionRepository.voidBrewSession — RB-CONS1 (зеркала MOVEMENT_VOID)', () => {
  it('зеркало: обратный знак, correction_of, brew_session_id; повтор — без дублей', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500);
    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id }));

    await repo.voidBrewSession(session.id, makeVoidInput());

    const consumption = await db.getFirst<Record<string, unknown>>(
      "SELECT op_id FROM inventory_movement"
        + " WHERE brew_session_id = ? AND type = 'MOVEMENT_CONSUMPTION'",
      [session.id],
    );
    const mirrors = await db.getAll<Record<string, unknown>>(
      "SELECT op_id, lot_id, quantity_grams, correction_of, brew_session_id FROM inventory_movement"
        + " WHERE brew_session_id = ? AND type = 'MOVEMENT_VOID'",
      [session.id],
    );
    expect(mirrors).toHaveLength(1);
    expect(mirrors[0]?.lot_id).toBe(LOT_ID);
    expect(mirrors[0]?.quantity_grams).toBe(36);
    expect(mirrors[0]?.correction_of).toBe(consumption?.op_id);
    expect(mirrors[0]?.brew_session_id).toBe(session.id);

    // Повторная отмена: ALREADY_VOIDED, зеркала не дублируются.
    await expectRepoErrorCode(
      repo.voidBrewSession(session.id, makeVoidInput()),
      'ALREADY_VOIDED',
    );
    const mirrorsAfter = await db.getAll<Record<string, unknown>>(
      "SELECT op_id FROM inventory_movement"
        + " WHERE brew_session_id = ? AND type = 'MOVEMENT_VOID'",
      [session.id],
    );
    expect(mirrorsAfter).toHaveLength(1);

    // Остаток восстановлен покупкой + списанием + возвратом.
    const balance = await db.getFirst<{ total: number }>(
      'SELECT COALESCE(SUM(quantity_grams), 0) AS total FROM inventory_movement WHERE lot_id = ?',
      [LOT_ID],
    );
    expect(balance?.total).toBe(500);
  });

  it('сессия без списаний — возвратов нет (пустой набор)', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    // Ручная сессия без строк потребления (фикстура «до RB-CONS1»).
    const sessionId = '018f3b2e-7c4a-7abc-8cde-f012345678c0';
    await db.run(
      'INSERT INTO brew_session'
        + ' (id, op_id, recipe_id, method_code, servings_count, total_dose,'
        + ' occurred_at, created_at, device_id)'
        + " VALUES (?, ?, ?, 'brew_method_v60', 2, 36, ?, ?, ?)",
      [sessionId, '018f3b2e-7c4a-7abc-8cde-f012345678c1', recipe.id, NOW_ISO, NOW_ISO, DEVICE_ID],
    );

    await repo.voidBrewSession(sessionId, makeVoidInput());

    const mirrors = await db.getAll<Record<string, unknown>>(
      "SELECT op_id FROM inventory_movement"
        + " WHERE brew_session_id = ? AND type = 'MOVEMENT_VOID'",
      [sessionId],
    );
    expect(mirrors).toHaveLength(0);
  });
});

describe('BrewSessionRepository.listConsumptionBySession (RB-CONS1)', () => {
  it('строки расхода; tombstone-партия видима (lot_deleted=true); неизвестная сессия → []', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500);
    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id }));

    const links = await repo.listConsumptionBySession(session.id);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      lot_id: LOT_ID,
      grams: 36,
      share_bps: 10000,
      lot_deleted: false,
    });

    // Tombstone после создания сессии: связь остаётся видимой (прецедент EQ-9).
    await db.run('UPDATE coffee_lot SET deleted_at = ? WHERE id = ?', [LATER_ISO, LOT_ID]);
    const afterTombstone = await repo.listConsumptionBySession(session.id);
    expect(afterTombstone[0]?.lot_deleted).toBe(true);

    expect(
      await repo.listConsumptionBySession('018f3b2e-7c4a-7abc-8cde-f012345678fe'),
    ).toEqual([]);
  });
});

describe('BrewSessionRepository.calculated_cost — заморозка при создании (RB-FIN1, RD-B2)', () => {
  it('одна валюта: стоимость заморожена при создании и видна в детали', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    // 1200.00 RUB / 500 g → cpg = 120 000 × 10^6 / 500 = 240 000 000 micro/g.
    await seedLot(db, LOT_ID, 500, { priceMinor: 120_000 });

    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id }));
    // 36 g (2 × 18 g) → 8 640 000 000 micro → 8640 minor units.
    expect(session.calculated_cost).toBe(8640);

    const detail = await repo.getById(session.id);
    expect(detail?.calculated_cost).toBe(8640);
  });

  it('смешанные валюты: calculated_cost = NULL, создание не блокируется', async () => {
    const { db, recipes, repo } = await createTestRepo();
    await seedLot(db, LOT_ID, 500, { priceMinor: 120_000 });
    await seedLot(db, LOT_ID_2, 1000, { priceMinor: 60_000, currency: 'USD' });
    const recipe = await recipes.create(makeRecipeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 5000, position: 1, label: 'Компонент 1' },
        { ingredient_type: 'COFFEE', share_bps: 5000, position: 2, label: 'Компонент 2' },
      ],
    }));

    const session = await repo.create(makeSessionInput({
      recipe_id: recipe.id,
      lot_allocations: [lotAllocation(LOT_ID), lotAllocation(LOT_ID_2, 2)],
    }));
    expect(session.calculated_cost).toBeNull();
  });

  it('отмена не трогает calculated_cost', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500, { priceMinor: 120_000 });

    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id }));
    expect(session.calculated_cost).toBe(8640);

    await repo.voidBrewSession(session.id, makeVoidInput({ reason: 'RB-FIN1 проверка' }));
    const detail = await repo.getById(session.id);
    expect(detail?.voided).toBe(true);
    expect(detail?.calculated_cost).toBe(8640);
  });

  it('defensive: landed < 0 (discount > price) → NULL, создание не блокируется', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500, { priceMinor: 1000, discountMinor: 2000 });

    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id }));
    expect(session.calculated_cost).toBeNull();
  });
});

describe('BrewSessionRepository.analyticsRows (RB-FIN2)', () => {
  it('пустая БД — пустой массив', async () => {
    const { repo } = await createTestRepo();
    expect(await repo.analyticsRows()).toEqual([]);
  });

  it('одновалютная сессия: стоимость, чашки и валюта из партий', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    // 1200.00 RUB / 500 g → 36 g (2×18 g) → 8640 minor (конвенция RB-FIN1).
    await seedLot(db, LOT_ID, 500, { priceMinor: 120_000 });

    await repo.create(makeSessionInput({ recipe_id: recipe.id }));
    const rows = await repo.analyticsRows();
    expect(rows).toEqual([
      {
        occurred_at: NOW_ISO,
        servings_count: 2,
        calculated_cost: 8640,
        voided: false,
        currency: 'RUB',
      },
    ]);
  });

  it('VOIDED исключается на уровне SQL: сессия не попадает в аналитику', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500, { priceMinor: 120_000 });

    const voided = await repo.create(makeSessionInput({ recipe_id: recipe.id }));
    await repo.voidBrewSession(voided.id, makeVoidInput({ reason: 'RB-FIN2 проверка' }));
    const kept = await repo.create(makeSessionInput({
      recipe_id: recipe.id,
      occurred_at: '2026-12-25T11:00:00.000Z',
    }));

    const rows = await repo.analyticsRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].occurred_at).toBe(kept.occurred_at);
  });

  it('фильтр периода from: граница включительно, порядок occurred_at DESC', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500, { priceMinor: 120_000 });

    await repo.create(makeSessionInput({ recipe_id: recipe.id, occurred_at: '2026-01-10T10:00:00.000Z' }));
    await repo.create(makeSessionInput({ recipe_id: recipe.id, occurred_at: '2026-12-01T00:00:00.000Z' }));
    await repo.create(makeSessionInput({ recipe_id: recipe.id, occurred_at: '2026-12-25T09:00:00.000Z' }));

    const rows = await repo.analyticsRows({ from: '2026-12-01T00:00:00.000Z' });
    expect(rows.map((row) => row.occurred_at)).toEqual([
      '2026-12-25T09:00:00.000Z',
      '2026-12-01T00:00:00.000Z', // граница включительно (occurred_at >= cutoff)
    ]);

    // Без фильтра — все сессии периода, порядок occurred_at DESC.
    const all = await repo.analyticsRows();
    expect(all.map((row) => row.occurred_at)).toEqual([
      '2026-12-25T09:00:00.000Z',
      '2026-12-01T00:00:00.000Z',
      '2026-01-10T10:00:00.000Z',
    ]);
  });

  it('смешанные валюты: calculated_cost NULL и валюта null (ветка «без стоимости»)', async () => {
    const { db, recipes, repo } = await createTestRepo();
    await seedLot(db, LOT_ID, 500, { priceMinor: 120_000 });
    await seedLot(db, LOT_ID_2, 1000, { priceMinor: 60_000, currency: 'USD' });
    const recipe = await recipes.create(makeRecipeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 5000, position: 1, label: 'Компонент 1' },
        { ingredient_type: 'COFFEE', share_bps: 5000, position: 2, label: 'Компонент 2' },
      ],
    }));

    const session = await repo.create(makeSessionInput({
      recipe_id: recipe.id,
      lot_allocations: [lotAllocation(LOT_ID), lotAllocation(LOT_ID_2, 2)],
    }));
    expect(session.calculated_cost).toBeNull(); // RB-FIN1 Q2=(a)

    const rows = await repo.analyticsRows();
    expect(rows).toEqual([
      {
        occurred_at: NOW_ISO,
        servings_count: 2,
        calculated_cost: null,
        voided: false,
        currency: null,
      },
    ]);
  });

  it('нулевая стоимость (цена 0): calculated_cost = 0, валюта из партии', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500, { priceMinor: 0 });

    await repo.create(makeSessionInput({ recipe_id: recipe.id }));
    const rows = await repo.analyticsRows();
    expect(rows[0].calculated_cost).toBe(0);
    expect(rows[0].currency).toBe('RUB');
  });

  it('сессия без строк расхода (сырая фикстура): валюта null, стоимость null', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    // Ручная сессия без строк потребления (фикстура «до RB-CONS1»).
    await db.run(
      'INSERT INTO brew_session'
        + ' (id, op_id, recipe_id, method_code, servings_count, total_dose,'
        + ' occurred_at, created_at, device_id)'
        + " VALUES (?, ?, ?, 'brew_method_v60', 2, 36, ?, ?, ?)",
      ['018f3b2e-7c4a-7abc-8cde-f012345678d0', '018f3b2e-7c4a-7abc-8cde-f012345678d1',
        recipe.id, NOW_ISO, NOW_ISO, DEVICE_ID],
    );

    const rows = await repo.analyticsRows();
    expect(rows).toEqual([
      {
        occurred_at: NOW_ISO,
        servings_count: 2,
        calculated_cost: null,
        voided: false,
        currency: null,
      },
    ]);
  });

  it('tombstone-партия: сессия остаётся в аналитике (стоимость заморожена, валюта из партии)', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    await seedLot(db, LOT_ID, 500, { priceMinor: 120_000 });

    await repo.create(makeSessionInput({ recipe_id: recipe.id }));
    // Tombstone (И-7): deleted_at проставляется; строки расхода и
    // замороженная стоимость переживают удаление партии.
    db.run('UPDATE coffee_lot SET deleted_at = ? WHERE id = ?', ['2026-12-26T10:00:00.000Z', LOT_ID]);

    const rows = await repo.analyticsRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].calculated_cost).toBe(8640);
    expect(rows[0].currency).toBe('RUB');
  });
});
