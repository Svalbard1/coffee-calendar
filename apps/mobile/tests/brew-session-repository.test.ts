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
import type { NewBrewSessionInput, NewBrewVoidInput } from '../src/domain/brew-session/types';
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
    ...overrides,
  };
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
    const { recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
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
    const { recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id, total_dose: 40 }));
    expect(session.total_dose).toBe(40);
  });

  it('B-12: повторная доставка с тем же op_id не создаёт вторую сессию', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
    const opId = '018f3b2e-7c4a-7abc-8cde-f01234567892';

    const first = await repo.create(makeSessionInput({ recipe_id: recipe.id, op_id: opId }));
    const second = await repo.create(makeSessionInput({ recipe_id: recipe.id, op_id: opId }));

    expect(second.id).toBe(first.id);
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

    const first = await repo.create(
      makeSessionInput({ recipe_id: recipe.id, op_id: opId, equipment_ids: [eq.id] }),
    );
    const second = await repo.create(
      makeSessionInput({ recipe_id: recipe.id, op_id: opId, equipment_ids: [eq.id] }),
    );

    expect(second.id).toBe(first.id);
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
    await expect(
      repo.create(makeSessionInput({ recipe_id: recipe.id, equipment_ids: [eq.id] })),
    ).rejects.toThrow(/deliberate failure/);

    expect(await countRows(db, 'brew_session')).toBe(0);
    expect(await countRows(db, 'brew_session_equipment')).toBe(0);
  });
});

describe('BrewSessionRepository.getById/list (чтение)', () => {
  it('getById: существующая сессия — представление с voided=false; отсутствующая — null', async () => {
    const { recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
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
    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id }));

    const snapshot = await repo.getSnapshot(session.id);
    expect(snapshot?.ingredients.map((i) => i.position)).toEqual([1, 2]);

    expect(await repo.getSnapshot('00000000-0000-7000-8000-000000000000')).toBeNull();
  });
});

describe('BrewSessionRepository.voidBrewSession (BREW_VOID, B-7, B-8, B-12)', () => {
  it('отменяет сессию: новая строка brew_void, оригинал остаётся в истории (B-8)', async () => {
    const { db, recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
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
    const { recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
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
    const session = await repo.create(makeSessionInput({ recipe_id: recipe.id }));
    const opId = '018f3b2e-7c4a-7abc-8cde-f01234567894';

    const first = await repo.voidBrewSession(session.id, makeVoidInput({ op_id: opId }));
    const second = await repo.voidBrewSession(session.id, makeVoidInput({ op_id: opId }));

    expect(second.op_id).toBe(first.op_id);
    expect(second.correction_of).toBe(first.correction_of);
    expect(await countRows(db, 'brew_void')).toBe(1);
  });

  it('невалидный вход отмены → BrewSessionValidationError', async () => {
    const { recipes, repo } = await createTestRepo();
    const recipe = await recipes.create(makeRecipeInput());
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