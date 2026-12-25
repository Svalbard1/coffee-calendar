/**
 * Тесты RecipeRepository (RB-1): CRUD, жизненный цикл, атомарность записи
 * и валидация на чтении/записи — через полный стек Database Layer
 * (CoffeeCalendarDatabase + Migration Runner + реальный SQLite).
 *
 * Используется реальный SQLite (node:sqlite) через существующие
 * NodeSqliteExecutor/ScriptedExecutor; это НЕ проверка native SQLCipher
 * (соответствует принятому в проекте подходу к тестам DB-слоя).
 */
import { RecipeValidationError } from '../src/domain/recipe/validation';
import type { NewRecipeInput } from '../src/domain/recipe/types';
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import type { RawSqlExecutor, SQLiteBindParams, SQLiteRunResult } from '../src/db/types';
import { RecipeRepository, RecipeRepositoryError } from '../src/repositories/recipe-repository';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';

const NOW_ISO = '2026-12-25T10:00:00.000Z';
const LATER_ISO = '2026-12-25T11:00:00.000Z';

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function makeInput(overrides: Partial<NewRecipeInput> = {}): NewRecipeInput {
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

/**
 * Обёртка реального SQLite: делегирует всё NodeSqliteExecutor, но
 * бросает ошибку на N-м совпадении по подстроке SQL. Позволяет проверить
 * атомарный откат транзакции на реальной БД (сбой посередине записи).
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
  repo: RecipeRepository;
  scripted: ScriptedExecutor;
  /** Время «сейчас» — меняется тестом для проверки updated_at. */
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
    databaseName: 'recipe-test.db',
    keyProvider,
    migrations: BUILT_IN_MIGRATIONS,
    createExecutor: async () => scripted,
    lockTimeoutMs: 200,
  });
  await db.initialize();
  const now = { iso: NOW_ISO };
  const repo = new RecipeRepository({ db, randomSource: new FakeCsprng(), nowIso: () => now.iso });
  return { db, repo, scripted, now };
}

/** Создаёт repository поверх кастомного executor'а (для теста отката). */
async function createTestRepoWithExecutor(executor: RawSqlExecutor): Promise<{
  db: CoffeeCalendarDatabase;
  repo: RecipeRepository;
}> {
  const store = new FakeSecureStore();
  const keyProvider = new SecureStoreKeyProvider(store, new FakeCsprng());
  const db = new CoffeeCalendarDatabase({
    databaseName: 'recipe-test.db',
    keyProvider,
    migrations: BUILT_IN_MIGRATIONS,
    createExecutor: async () => executor,
    lockTimeoutMs: 200,
  });
  await db.initialize();
  const repo = new RecipeRepository({ db, randomSource: new FakeCsprng(), nowIso: () => NOW_ISO });
  return { db, repo };
}

async function countRows(db: CoffeeCalendarDatabase, table: 'recipe' | 'recipe_ingredient'): Promise<number> {
  const row = await db.getFirst<Record<string, unknown>>(`SELECT COUNT(*) AS cnt FROM ${table}`);
  return Number(row === null ? -1 : row['cnt']);
}

/** Ожидает RecipeRepositoryError с ожидаемым кодом. */
async function expectRepoErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(RecipeRepositoryError);
  expect((error as RecipeRepositoryError).code).toBe(code);
}

/** Ожидает RecipeValidationError с ожидаемым кодом. */
async function expectValidationCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(RecipeValidationError);
  expect((error as RecipeValidationError).code).toBe(code);
}

describe('RecipeRepository: создание и чтение', () => {
  it('create: ACTIVE, version 1, UTC timestamps, UUIDv7 id; агрегат сохранён целиком', async () => {
    const { db, repo } = await createTestRepo();
    try {
      const created = await repo.create(makeInput());

      expect(created.id).toMatch(UUID_V7_RE);
      expect(created.status).toBe('ACTIVE');
      expect(created.version).toBe(1);
      expect(created.created_at).toBe(NOW_ISO);
      expect(created.updated_at).toBe(NOW_ISO);
      expect(created.deleted_at).toBeNull();
      expect(created.ingredients).toHaveLength(1);

      expect(await countRows(db, 'recipe')).toBe(1);
      expect(await countRows(db, 'recipe_ingredient')).toBe(1);

      const read = await repo.getById(created.id);
      expect(read).toEqual(created);
    } finally {
      await db.close();
    }
  });

  it('create: невалидный вход отклоняется, БД не изменяется', async () => {
    const { db, repo } = await createTestRepo();
    try {
      await expectValidationCode(repo.create(makeInput({ name: '' })), 'RECIPE_NAME_EMPTY');
      await expectValidationCode(repo.create(makeInput({ method_code: 'brew_method_turbo' })), 'METHOD_CODE_UNKNOWN');
      await expectValidationCode(repo.create(makeInput({ dose_per_serving_g: 18.5 })), 'DOSE_PER_SERVING_G_INVALID');
      await expectValidationCode(repo.create(makeInput({ water_temp_c: 101 })), 'WATER_TEMP_C_INVALID');
      await expectValidationCode(
        repo.create(makeInput({
          ingredients: [
            { ingredient_type: 'COFFEE', share_bps: 6000, position: 1 },
            { ingredient_type: 'COFFEE', share_bps: 3000, position: 2 },
          ],
        })),
        'COFFEE_SHARE_SUM_INVALID',
      ),
      expect(await countRows(db, 'recipe')).toBe(0);
      expect(await repo.list()).toEqual([]);
    } finally {
      await db.close();
    }
  });

  it('method_params: JSON round-trip через хранилище (эспрессо, yield_g)', async () => {
    const { db, repo } = await createTestRepo();
    try {
      const created = await repo.create(makeInput({
        method_code: 'brew_method_espresso',
        method_params: { yield_g: 36 },
      }));
      expect(created.method_params).toEqual({ yield_g: 36 });

      // В хранилище — JSON-строка (сериализация §2.5).
      const raw = await db.getFirst<Record<string, string | null>>(
        'SELECT method_params FROM recipe WHERE id = ?',
        [created.id],
      );
      expect(raw?.['method_params']).toBe('{"yield_g":36}');

      const read = await repo.getById(created.id);
      expect(read?.method_params).toEqual({ yield_g: 36 });
    } finally {
      await db.close();
    }
  });

  it('getById: неизвестный id — null; состав и атрибуты читаются полностью', async () => {
    const { repo } = await createTestRepo();
    const created = await repo.create(makeInput({
      description: 'Описание',
      default_servings: 2,
      water_ml: 300,
      brew_time_s: 180,
      water_temp_c: 92,
      grind_size: 'MEDIUM_FINE',
      notes: 'Заметка',
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 7000, position: 1, label: 'Бленд А' },
        { ingredient_type: 'COFFEE', share_bps: 3000, position: 2, label: 'Бленд Б' },
        { ingredient_type: 'MILK', quantity: 100, unit: 'ML', position: 3 },
        { ingredient_type: 'OTHER', quantity: 5, unit: 'G', position: 4, label: 'Корица' },
      ],
    }));

    expect(await repo.getById('00000000-0000-7000-8000-000000000000')).toBeNull();

    const read = await repo.getById(created.id);
    expect(read).not.toBeNull();
    expect(read?.description).toBe('Описание');
    expect(read?.default_servings).toBe(2);
    expect(read?.water_ml).toBe(300);
    expect(read?.brew_time_s).toBe(180);
    expect(read?.water_temp_c).toBe(92);
    expect(read?.grind_size).toBe('MEDIUM_FINE');
    expect(read?.notes).toBe('Заметка');
    expect(read?.ingredients).toHaveLength(4);
    expect(read?.ingredients[0]).toEqual({ ingredient_type: 'COFFEE', share_bps: 7000, position: 1, label: 'Бленд А' });
    expect(read?.ingredients[3]).toEqual({ ingredient_type: 'OTHER', quantity: 5, unit: 'G', position: 4, label: 'Корица' });
  });

  it('list: порядок created_at/id; status-фильтр; tombstone по умолчанию исключён', async () => {
    const { repo, now } = await createTestRepo();
    const first = await repo.create(makeInput({ name: 'Первый' }));
    now.iso = LATER_ISO;
    const second = await repo.create(makeInput({ name: 'Второй' }));

    expect((await repo.list()).map((recipe) => recipe.id)).toEqual([first.id, second.id]);

    await repo.archive(second.id);
    expect((await repo.list({ status: 'ACTIVE' })).map((recipe) => recipe.id)).toEqual([first.id]);
    expect((await repo.list({ status: 'ARCHIVED' })).map((recipe) => recipe.id)).toEqual([second.id]);

    await repo.delete(first.id);
    expect(await repo.list()).toHaveLength(1); // только ARCHIVED второй
    expect(await repo.list({ includeDeleted: true })).toHaveLength(2);
    expect(await repo.getById(first.id)).toBeNull();
    const deleted = await repo.getById(first.id, { includeDeleted: true });
    expect(deleted?.deleted_at).toBe(LATER_ISO);
  });
});

describe('RecipeRepository: изменение и атомарность', () => {
  it('update атрибутов: version + 1, updated_at обновлён, изменения сохранены', async () => {
    const { db, repo, now } = await createTestRepo();
    try {
      const created = await repo.create(makeInput());
      now.iso = LATER_ISO;

      const updated = await repo.update(created.id, { attributes: { name: 'Новое имя', water_temp_c: 94 } });

      expect(updated.name).toBe('Новое имя');
      expect(updated.water_temp_c).toBe(94);
      expect(updated.version).toBe(2);
      expect(updated.updated_at).toBe(LATER_ISO);
      expect(updated.created_at).toBe(NOW_ISO);

      const read = await repo.getById(created.id);
      expect(read?.name).toBe('Новое имя');
      expect(read?.water_temp_c).toBe(94);
      expect(read?.version).toBe(2);
      expect(await countRows(db, 'recipe')).toBe(1);
    } finally {
      await db.close();
    }
  });

  it('update: null очищает необязательный атрибут в хранилище', async () => {
    const { repo } = await createTestRepo();
    const created = await repo.create(makeInput({ description: 'Описание', notes: 'Заметка' }));

    const updated = await repo.update(created.id, { attributes: { description: null, notes: null } });

    expect(updated.description).toBeUndefined();
    expect(updated.notes).toBeUndefined();
    const read = await repo.getById(created.id);
    expect(read?.description).toBeUndefined();
    expect(read?.notes).toBeUndefined();
  });

  it('update состава: полная замена строк ингредиентов в одной транзакции', async () => {
    const { db, repo } = await createTestRepo();
    try {
      const created = await repo.create(makeInput());
      expect(await countRows(db, 'recipe_ingredient')).toBe(1);

      const updated = await repo.update(created.id, {
        ingredients: [
          { ingredient_type: 'COFFEE', share_bps: 7000, position: 1, label: 'Бленд А' },
          { ingredient_type: 'COFFEE', share_bps: 3000, position: 2, label: 'Бленд Б' },
          { ingredient_type: 'MILK', quantity: 100, unit: 'ML', position: 3 },
        ],
      });

      expect(updated.ingredients).toHaveLength(3);
      expect(await countRows(db, 'recipe_ingredient')).toBe(3);
      const read = await repo.getById(created.id);
      expect(read?.ingredients).toHaveLength(3);
      expect(read?.version).toBe(2);
    } finally {
      await db.close();
    }
  });

  it('атомарный откат: сбой SQL посередине записи не оставляет частичных данных', async () => {
    // Сбой на второй INSERT ингредиента внутри транзакции create.
    // ScriptedExecutor нужен для guard'а SQLCipher (PRAGMA cipher_version);
    // сам SQL выполняется реальным SQLite через FailOnSqlExecutor.
    const node = new NodeSqliteExecutor();
    const failing = new FailOnSqlExecutor(node, 'INSERT INTO recipe_ingredient', 2);
    const scripted = new ScriptedExecutor(failing, {
      cipherVersion: '4.5.7',
      probes: ['readable', 'readable'],
    });
    const { db, repo } = await createTestRepoWithExecutor(scripted);
    try {
      // Создание с двумя ингредиентами: первый INSERT проходит, второй —
      // нет; транзакция откатывается целиком (recipe + первый ингредиент).
      const error = await repo.create(makeInput({
        ingredients: [
          { ingredient_type: 'COFFEE', share_bps: 5000, position: 1 },
          { ingredient_type: 'COFFEE', share_bps: 5000, position: 2 },
        ],
      })).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('deliberate failure');
      // Агрегат не создан частично: ни recipe, ни первого ингредиента нет.
      expect(await countRows(db, 'recipe')).toBe(0);
      expect(await countRows(db, 'recipe_ingredient')).toBe(0);
    } finally {
      await db.close();
    }
  });

  it('атомарный откат: доменная ошибка замены состава — БД не меняется', async () => {
    const { db, repo } = await createTestRepo();
    try {
      const created = await repo.create(makeInput({ name: 'Исходное' }));
      await repo.update(created.id, {
        ingredients: [
          { ingredient_type: 'COFFEE', share_bps: 6000, position: 1 },
          { ingredient_type: 'COFFEE', share_bps: 4000, position: 2 },
        ],
      });

      // Некорректная сумма bps — доменная ошибка ДО записи; БД не меняется.
      await expectValidationCode(repo.update(created.id, {
        ingredients: [
          { ingredient_type: 'COFFEE', share_bps: 6000, position: 1 },
          { ingredient_type: 'COFFEE', share_bps: 3000, position: 2 },
        ],
      }), 'COFFEE_SHARE_SUM_INVALID');

      const read = await repo.getById(created.id);
      expect(read?.name).toBe('Исходное');
      expect(read?.version).toBe(2); // предыдущий успешный update
      expect(read?.ingredients).toHaveLength(2);
      expect(await countRows(db, 'recipe_ingredient')).toBe(2);
    } finally {
      await db.close();
    }
  });

  it('update: невалидные атрибуты отклоняются, БД не меняется', async () => {
    const { repo } = await createTestRepo();
    const created = await repo.create(makeInput({ name: 'Исходное' }));

    await expectValidationCode(
      repo.update(created.id, { attributes: { water_temp_c: 101 } }),
      'WATER_TEMP_C_INVALID',
    );
    await expectValidationCode(
      repo.update(created.id, { attributes: { name: '' } }),
      'RECIPE_NAME_EMPTY',
    );

    const read = await repo.getById(created.id);
    expect(read?.name).toBe('Исходное');
    expect(read?.version).toBe(1);
  });

  it('update: неизвестный id — RECIPE_NOT_FOUND; tombstone — RECIPE_ALREADY_DELETED', async () => {
    const { repo } = await createTestRepo();
    const created = await repo.create(makeInput());
    await repo.delete(created.id);

    await expectRepoErrorCode(repo.update('00000000-0000-7000-8000-000000000000', { attributes: { name: 'X' } }), 'RECIPE_NOT_FOUND');
    await expectRepoErrorCode(repo.update(created.id, { attributes: { name: 'X' } }), 'RECIPE_ALREADY_DELETED');
  });

  it('update: пустые изменения — no-op (version/updated_at не меняются)', async () => {
    const { repo, now } = await createTestRepo();
    const created = await repo.create(makeInput());
    now.iso = LATER_ISO;

    const unchanged = await repo.update(created.id, {});

    expect(unchanged.version).toBe(1);
    expect(unchanged.updated_at).toBe(NOW_ISO);
    const read = await repo.getById(created.id);
    expect(read?.version).toBe(1);
    expect(read?.updated_at).toBe(NOW_ISO);
  });
});

describe('RecipeRepository: копирование, архив, восстановление, tombstone', () => {
  it('copy: новый UUIDv7, version 1, ACTIVE, копия атрибутов и состава', async () => {
    const { db, repo } = await createTestRepo();
    try {
      const source = await repo.create(makeInput({
        description: 'Описание',
        water_temp_c: 92,
        method_code: 'brew_method_espresso',
        method_params: { yield_g: 36 },
        ingredients: [
          { ingredient_type: 'COFFEE', share_bps: 10000, position: 1, label: 'Бленд' },
        ],
      }));

      const copy = await repo.copy(source.id);

      expect(copy.id).toMatch(UUID_V7_RE);
      expect(copy.id).not.toBe(source.id);
      expect(copy.version).toBe(1);
      expect(copy.status).toBe('ACTIVE');
      expect(copy.created_at).toBe(NOW_ISO);
      expect(copy.deleted_at).toBeNull();
      expect(copy.name).toBe(source.name);
      expect(copy.description).toBe(source.description);
      expect(copy.method_params).toEqual({ yield_g: 36 });
      expect(copy.ingredients).toEqual(source.ingredients);
      expect(copy).not.toHaveProperty('copied_from');

      expect(await countRows(db, 'recipe')).toBe(2);
      expect(await countRows(db, 'recipe_ingredient')).toBe(2);
      const readCopy = await repo.getById(copy.id);
      expect(readCopy).toEqual(copy);
    } finally {
      await db.close();
    }
  });

  it('copy: ARCHIVED-источник даёт ACTIVE-копию; tombstone и unknown — ошибки', async () => {
    const { repo } = await createTestRepo();
    const archivedSource = await repo.create(makeInput({ name: 'Архивный' }));
    await repo.archive(archivedSource.id);

    const copy = await repo.copy(archivedSource.id);
    expect(copy.status).toBe('ACTIVE');

    const deletedSource = await repo.create(makeInput({ name: 'Удаляемый' }));
    await repo.delete(deletedSource.id);

    await expectRepoErrorCode(repo.copy(deletedSource.id), 'RECIPE_ALREADY_DELETED');
    await expectRepoErrorCode(repo.copy('00000000-0000-7000-8000-000000000000'), 'RECIPE_NOT_FOUND');
  });

  it('archive/restore: переходы статусов с version + 1 и updated_at', async () => {
    const { repo, now } = await createTestRepo();
    const created = await repo.create(makeInput());

    now.iso = LATER_ISO;
    const archived = await repo.archive(created.id);
    expect(archived.status).toBe('ARCHIVED');
    expect(archived.version).toBe(2);
    expect(archived.updated_at).toBe(LATER_ISO);

    const restored = await repo.restore(created.id);
    expect(restored.status).toBe('ACTIVE');
    expect(restored.version).toBe(3);
    expect(restored.updated_at).toBe(LATER_ISO);

    const read = await repo.getById(created.id);
    expect(read?.status).toBe('ACTIVE');
    expect(read?.version).toBe(3);
  });

  it('archive/restore: недопустимые переходы — RECIPE_INVALID_TRANSITION', async () => {
    const { repo } = await createTestRepo();
    const created = await repo.create(makeInput());
    await repo.archive(created.id); // ARCHIVED

    // Повторный archive из ARCHIVED — недопустимый переход.
    await expectValidationCode(repo.archive(created.id), 'RECIPE_INVALID_TRANSITION');

    // Restore из ACTIVE — недопустимый переход.
    await repo.restore(created.id); // снова ACTIVE
    await expectValidationCode(repo.restore(created.id), 'RECIPE_INVALID_TRANSITION');
  });

  it('delete: tombstone — строки физически остаются, deleted_at и version + 1', async () => {
    const { db, repo, now } = await createTestRepo();
    try {
      const created = await repo.create(makeInput({
        ingredients: [
          { ingredient_type: 'COFFEE', share_bps: 10000, position: 1 },
          { ingredient_type: 'MILK', quantity: 100, unit: 'ML', position: 2 },
        ],
      }));
      now.iso = LATER_ISO;

      const deleted = await repo.delete(created.id);

      expect(deleted.deleted_at).toBe(LATER_ISO);
      expect(deleted.version).toBe(2);
      expect(deleted.updated_at).toBe(LATER_ISO);
      expect(deleted.status).toBe('ACTIVE');

      // Физическое удаление не выполнено: строки на месте (tombstone, §2.2).
      expect(await countRows(db, 'recipe')).toBe(1);
      expect(await countRows(db, 'recipe_ingredient')).toBe(2);
      const raw = await db.getFirst<Record<string, string | null>>(
        'SELECT deleted_at FROM recipe WHERE id = ?',
        [created.id],
      );
      expect(raw?.['deleted_at']).toBe(LATER_ISO);

      // Tombstone не выдаётся как активная запись.
      expect(await repo.list()).toHaveLength(0);
      expect(await repo.getById(created.id)).toBeNull();
      expect((await repo.getById(created.id, { includeDeleted: true }))?.deleted_at).toBe(LATER_ISO);
    } finally {
      await db.close();
    }
  });

  it('операции над tombstone: delete/archive/restore/update/copy — RECIPE_ALREADY_DELETED', async () => {
    const { repo } = await createTestRepo();
    const created = await repo.create(makeInput());
    await repo.delete(created.id);

    await expectRepoErrorCode(repo.delete(created.id), 'RECIPE_ALREADY_DELETED');
    await expectRepoErrorCode(repo.archive(created.id), 'RECIPE_ALREADY_DELETED');
    await expectRepoErrorCode(repo.restore(created.id), 'RECIPE_ALREADY_DELETED');
    await expectRepoErrorCode(repo.update(created.id, { attributes: { name: 'X' } }), 'RECIPE_ALREADY_DELETED');
    await expectRepoErrorCode(repo.copy(created.id), 'RECIPE_ALREADY_DELETED');
  });

  it('архив/восстановление/удаление неизвестного id — RECIPE_NOT_FOUND', async () => {
    const { repo } = await createTestRepo();
    const unknown = '00000000-0000-7000-8000-000000000000';
    await expectRepoErrorCode(repo.archive(unknown), 'RECIPE_NOT_FOUND');
    await expectRepoErrorCode(repo.restore(unknown), 'RECIPE_NOT_FOUND');
    await expectRepoErrorCode(repo.delete(unknown), 'RECIPE_NOT_FOUND');
  });
});

describe('RecipeRepository: валидация на чтении (коррумпированные данные)', () => {
  it('повреждённый JSON method_params — METHOD_PARAMS_CORRUPT при чтении', async () => {
    const { db, repo } = await createTestRepo();
    try {
      const created = await repo.create(makeInput());
      await db.run('UPDATE recipe SET method_params = ? WHERE id = ?', ['{"broken', created.id]);

      await expectValidationCode(repo.getById(created.id), 'METHOD_PARAMS_CORRUPT');
    } finally {
      await db.close();
    }
  });

  it('params вне дескриптора метода — METHOD_PARAMS_CORRUPT при чтении', async () => {
    const { db, repo } = await createTestRepo();
    try {
      // Метод без дескрипторов (v60), но в хранилище ключ method_params.
      const created = await repo.create(makeInput());
      await db.run('UPDATE recipe SET method_params = ? WHERE id = ?', ['{"yield_g": 36}', created.id]);

      await expectValidationCode(repo.getById(created.id), 'METHOD_PARAMS_CORRUPT');
      // list() падает так же: чтение агрегатов валидируется целиком.
      await expectValidationCode(repo.list(), 'METHOD_PARAMS_CORRUPT');
    } finally {
      await db.close();
    }
  });

  it('некорректный статус отклоняется CHECK-ограничением схемы на записи (F1)', async () => {
    const { db, repo } = await createTestRepo();
    try {
      const created = await repo.create(makeInput());
      // CHECK (status IN ('ACTIVE', 'ARCHIVED')) отклоняет некорректный статус
      // на уровне SQL: порча статуса через прямой UPDATE больше невозможна.
      await expect(
        db.run('UPDATE recipe SET status = ? WHERE id = ?', ['DELETED', created.id]),
      ).rejects.toThrow();
      // Штатная смена статуса проходит, чтение валидно.
      await db.run('UPDATE recipe SET status = ? WHERE id = ?', ['ARCHIVED', created.id]);
      const archived = await repo.getById(created.id);
      expect(archived?.status).toBe('ARCHIVED');
    } finally {
      await db.close();
    }
  });

  it('валидация на записи: float-количество отклоняется до обращения к БД', async () => {
    const { db, repo } = await createTestRepo();
    try {
      await expectValidationCode(
        repo.create(makeInput({ ingredients: [{ ingredient_type: 'MILK', quantity: 100.5, unit: 'ML', position: 1 }] })),
        'INGREDIENT_QUANTITY_INVALID',
      );
      // Без COFFEE-компонента состав невалиден.
      await expectValidationCode(
        repo.create(makeInput({
          ingredients: [{ ingredient_type: 'MILK', quantity: 100, unit: 'ML', position: 1 }],
        })),
        'INGREDIENTS_EMPTY',
      );
      expect(await countRows(db, 'recipe')).toBe(0);
    } finally {
      await db.close();
    }
  });
});