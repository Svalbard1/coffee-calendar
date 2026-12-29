/**
 * Тесты zustand-стора рецептов (RB-UI1).
 *
 * Стор тестируется поверх полного стека Database Layer + RecipeRepository
 * на реальном SQLite (node:sqlite) — тот же подход, что и в
 * recipe-repository.test.ts. Проверяются: состояние по умолчанию, фильтр
 * списка, мутации через репозиторий (создание/правка/архив/восстановление/
 * копия/tombstone), детали и маппинг ошибок в безопасные сообщения.
 *
 * UI-компоненты (primitives, экраны) в этих тестах не рендерятся:
 * компонентные тесты требуют react-test-renderer/@testing-library —
 * отдельное согласование зависимости (открыто в отчёте RB-UI1).
 */
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import { RecipeRepositoryError, RecipeRepository } from '../src/repositories/recipe-repository';
import { RecipeValidationError } from '../src/domain/recipe/validation';
import type { NewRecipeInput } from '../src/domain/recipe/types';
import { createRecipesStore, describeError } from '../src/state/recipes-store';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';

const NOW_ISO = '2026-12-29T10:00:00.000Z';

function makeInput(overrides: Partial<NewRecipeInput> = {}): NewRecipeInput {
  return {
    name: 'Тестовый рецепт',
    method_code: 'brew_method_v60',
    dose_per_serving_g: 18,
    ingredients: [
      { ingredient_type: 'COFFEE', share_bps: 10000, position: 1 },
    ],
    ...overrides,
  };
}

interface TestContext {
  db: CoffeeCalendarDatabase;
  repo: RecipeRepository;
  store: ReturnType<typeof createRecipesStore>;
}

async function createTestContext(): Promise<TestContext> {
  const keyProvider = new SecureStoreKeyProvider(new FakeSecureStore(), new FakeCsprng());
  const scripted = new ScriptedExecutor(new NodeSqliteExecutor(), {
    cipherVersion: '4.5.7',
    probes: ['readable', 'readable'],
  });
  const db = new CoffeeCalendarDatabase({
    databaseName: 'recipes-store-test.db',
    keyProvider,
    migrations: BUILT_IN_MIGRATIONS,
    createExecutor: async () => scripted,
    lockTimeoutMs: 200,
  });
  await db.initialize();
  const repo = new RecipeRepository({ db, randomSource: new FakeCsprng(), nowIso: () => NOW_ISO });
  const store = createRecipesStore(repo);
  return { db, repo, store };
}

describe('recipes-store (RB-UI1)', () => {
  it('начальное состояние: пустой список, фильтр ACTIVE, ошибок нет', async () => {
    const { store } = await createTestContext();
    const state = store.getState();
    expect(state.recipes).toEqual([]);
    expect(state.filter).toBe('ACTIVE');
    expect(state.loading).toBe(false);
    expect(state.error).toBeNull();
    expect(state.detail).toBeNull();
  });

  it('loadList загружает рецепты; tombstone исключены', async () => {
    const { repo, store } = await createTestContext();
    await repo.create(makeInput({ name: 'Первый' }));
    await repo.create(makeInput({ name: 'Второй' }));
    const doomed = await repo.create(makeInput({ name: 'Удалённый' }));
    await repo.delete(doomed.id);

    await store.getState().loadList();
    const state = store.getState();
    expect(state.loading).toBe(false);
    expect(state.error).toBeNull();
    expect(state.recipes.map((r) => r.name)).toEqual(['Первый', 'Второй']);
  });

  it('setFilter переключает фильтр и перезагружает список', async () => {
    const { repo, store } = await createTestContext();
    const active = await repo.create(makeInput({ name: 'Активный' }));
    const archived = await repo.create(makeInput({ name: 'Будет в архив' }));
    await repo.archive(archived.id);

    await store.getState().setFilter('ARCHIVED');
    let state = store.getState();
    expect(state.filter).toBe('ARCHIVED');
    expect(state.recipes.map((r) => r.id)).toEqual([archived.id]);

    await store.getState().setFilter('ACTIVE');
    state = store.getState();
    expect(state.filter).toBe('ACTIVE');
    expect(state.recipes.map((r) => r.id)).toEqual([active.id]);
  });

  it('create: валидный рецепт добавляется в список', async () => {
    const { store } = await createTestContext();
    const ok = await store.getState().create(makeInput({ name: 'Созданный через стор' }));
    expect(ok).toBe(true);
    const state = store.getState();
    expect(state.error).toBeNull();
    expect(state.recipes).toHaveLength(1);
    expect(state.recipes[0].name).toBe('Созданный через стор');
    expect(state.recipes[0].status).toBe('ACTIVE');
    expect(state.recipes[0].version).toBe(1);
  });

  it('create: доменная ошибка (Σ долей ≠ 100%) — false, error, список не меняется', async () => {
    const { store } = await createTestContext();
    await store.getState().create(makeInput({ name: 'Существующий' }));

    const ok = await store.getState().create(
      makeInput({
        name: 'Невалидный',
        ingredients: [
          { ingredient_type: 'COFFEE', share_bps: 7000, position: 1 },
          { ingredient_type: 'COFFEE', share_bps: 2000, position: 2 },
        ],
      }),
    );
    expect(ok).toBe(false);
    const state = store.getState();
    expect(state.error).toContain('COFFEE_SHARE_SUM_INVALID');
    expect(state.recipes).toHaveLength(1);
  });

  it('create: ошибка очищается следующей успешной операцией', async () => {
    const { store } = await createTestContext();
    await store.getState().create(makeInput({ name: 'Плохой', ingredients: [] }));
    expect(store.getState().error).not.toBeNull();

    const ok = await store.getState().create(makeInput({ name: 'Хороший' }));
    expect(ok).toBe(true);
    expect(store.getState().error).toBeNull();
  });

  it('archive/restore: статус меняется, список пересобирается', async () => {
    const { store } = await createTestContext();
    const recipe = await store.getState().create(makeInput({ name: 'Для архива' }))
      .then(() => store.getState().recipes[0]);

    expect(await store.getState().archive(recipe.id)).toBe(true);
    expect(store.getState().recipes).toHaveLength(0); // фильтр ACTIVE
    await store.getState().setFilter('ARCHIVED');
    expect(store.getState().recipes).toHaveLength(1);
    expect(store.getState().recipes[0].status).toBe('ARCHIVED');

    expect(await store.getState().restore(recipe.id)).toBe(true);
    await store.getState().setFilter('ACTIVE');
    expect(store.getState().recipes).toHaveLength(1);
    expect(store.getState().recipes[0].status).toBe('ACTIVE');
  });

  it('copy: создаёт копию ACTIVE version=1', async () => {
    const { store } = await createTestContext();
    await store.getState().create(makeInput({ name: 'Оригинал' }));
    const originalId = store.getState().recipes[0].id;

    expect(await store.getState().copy(originalId)).toBe(true);
    const state = store.getState();
    expect(state.recipes).toHaveLength(2);
    const copy = state.recipes.find((r) => r.id !== originalId);
    expect(copy).toBeDefined();
    expect(copy?.status).toBe('ACTIVE');
    expect(copy?.version).toBe(1);
    expect(copy?.name).toBe('Оригинал');
  });

  it('remove: tombstone скрывает рецепт из списка', async () => {
    const { store } = await createTestContext();
    await store.getState().create(makeInput({ name: 'Временный' }));
    const id = store.getState().recipes[0].id;

    expect(await store.getState().remove(id)).toBe(true);
    expect(store.getState().recipes).toHaveLength(0);
  });

  it('loadDetail: существующий рецепт, отсутствующий id и tombstone', async () => {
    const { store } = await createTestContext();
    await store.getState().create(makeInput({ name: 'Детали' }));
    const id = store.getState().recipes[0].id;

    const detail = await store.getState().loadDetail(id);
    expect(detail?.name).toBe('Детали');
    expect(store.getState().detail?.id).toBe(id);
    expect(store.getState().error).toBeNull();

    expect(await store.getState().loadDetail('no-such-id')).toBeNull();
    expect(store.getState().detail).toBeNull();

    await store.getState().remove(id);
    expect(await store.getState().loadDetail(id)).toBeNull();
  });

  it('describeError: коды доменных ошибок и обобщённая неизвестная ошибка', () => {
    const validationError = new RecipeValidationError('RECIPE_NAME_EMPTY', 'name пуст', { field: 'name' });
    expect(describeError(validationError)).toBe('RECIPE_NAME_EMPTY: name пуст');

    const repoError = new RecipeRepositoryError('RECIPE_NOT_FOUND', 'recipe не найден');
    expect(describeError(repoError)).toBe('RECIPE_NOT_FOUND: recipe не найден');

    expect(describeError(new Error('secret details'))).toBe('Непредвиденная ошибка; повторите попытку.');
    expect(describeError('string')).toBe('Непредвиденная ошибка; повторите попытку.');
  });
});

/**
 * Экшен update (RB-UI2): обвязка стора над RecipeRepository.update.
 * Минимальный состав из брифа §9.2 + случай отсутствующего id.
 */
describe('recipes-store update (RB-UI2)', () => {
  it('успешная правка атрибутов: version + 1, обновлённые поля, список перезагружен', async () => {
    const { repo, store } = await createTestContext();
    await store.getState().create(makeInput({ name: 'До правки', description: 'было' }));
    const id = store.getState().recipes[0].id;

    const ok = await store.getState().update(id, {
      attributes: { name: 'После правки', water_ml: 250, description: 'стало' },
    });

    expect(ok).toBe(true);
    const state = store.getState();
    expect(state.error).toBeNull();
    const updated = state.recipes.find((recipe) => recipe.id === id);
    expect(updated?.name).toBe('После правки');
    expect(updated?.water_ml).toBe(250);
    expect(updated?.description).toBe('стало');
    expect(updated?.version).toBe(2);
    const fromRepo = await repo.getById(id);
    expect(fromRepo?.version).toBe(2);
  });

  it('замена состава: ингредиенты заменены полностью, Σ share_bps валидируется', async () => {
    const { repo, store } = await createTestContext();
    const created = await repo.create(makeInput());

    // Валидный состав: COFFEE 10000 bps (100% дозы, Σ = 10000 по Р-3) +
    // MILK как добавка (quantity, в Σ не участвует, §2.4).
    const ok = await store.getState().update(created.id, {
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 10000, position: 1 },
        { ingredient_type: 'MILK', quantity: 100, unit: 'ML', position: 2 },
      ],
    });
    expect(ok).toBe(true);
    const updated = await repo.getById(created.id);
    expect(updated?.ingredients).toHaveLength(2);
    expect(updated?.version).toBe(2);

    // Неверная Σ COFFEE (7000 + 2000 = 9000 ≠ 10000) → отказ; состав не
    // изменился (валидация до замены, транзакция откатана).
    const bad = await store.getState().update(created.id, {
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 7000, position: 1 },
        { ingredient_type: 'COFFEE', share_bps: 2000, position: 2 },
      ],
    });
    expect(bad).toBe(false);
    expect(store.getState().error).toContain('COFFEE_SHARE_SUM_INVALID');
    const unchanged = await repo.getById(created.id);
    expect(unchanged?.ingredients).toHaveLength(2);
    expect(unchanged?.ingredients[0]?.share_bps).toBe(10000);
    expect(unchanged?.version).toBe(2);
  });

  it('no-op: пустые changes не меняют version и updated_at', async () => {
    const { repo, store } = await createTestContext();
    const created = await repo.create(makeInput());
    const before = await repo.getById(created.id);

    expect(await store.getState().update(created.id, {})).toBe(true);
    expect(await store.getState().update(created.id, { attributes: {} })).toBe(true);

    const after = await repo.getById(created.id);
    expect(after?.version).toBe(before?.version);
    expect(after?.updated_at).toBe(before?.updated_at);
    expect(store.getState().error).toBeNull();
  });

  it('tombstone-рецепт: RECIPE_ALREADY_DELETED, безопасное сообщение', async () => {
    const { repo, store } = await createTestContext();
    const created = await repo.create(makeInput());
    await repo.delete(created.id);

    const ok = await store.getState().update(created.id, { attributes: { name: 'Новое' } });
    expect(ok).toBe(false);
    expect(store.getState().error).toMatch(/^RECIPE_ALREADY_DELETED: /);
    expect(store.getState().error).toContain('tombstone');
  });

  it('очистка обязательного поля (name: null): RECIPE_NAME_EMPTY', async () => {
    const { repo, store } = await createTestContext();
    const created = await repo.create(makeInput());

    // Тип не допускает null у обязательных полей (§2.3), но домен защищает
    // и JS-вызов (приведение в applyRecipeUpdate) — имитируем некорректный
    // вызов через unknown-приведение, без any.
    const ok = await store.getState().update(created.id, {
      attributes: { name: null as unknown as string },
    });
    expect(ok).toBe(false);
    expect(store.getState().error).toContain('RECIPE_NAME_EMPTY');
    const unchanged = await repo.getById(created.id);
    expect(unchanged?.name).toBe(created.name);
    expect(unchanged?.version).toBe(1);
  });

  it('очистка необязательного поля (description: null): разрешено', async () => {
    const { repo, store } = await createTestContext();
    const created = await repo.create(makeInput({ description: 'описание' }));

    const ok = await store.getState().update(created.id, { attributes: { description: null } });
    expect(ok).toBe(true);
    const updated = await repo.getById(created.id);
    expect(updated?.description).toBeUndefined();
    expect(updated?.version).toBe(2);
  });

  it('смена method_code с несовместимыми method_params: отказ (дескриптор нового метода)', async () => {
    const { repo, store } = await createTestContext();
    const created = await repo.create(
      makeInput({ method_code: 'brew_method_espresso', method_params: { yield_g: 15 } }),
    );

    // method_code сменён на v60, а method_params (yield_g) оставлены как есть:
    // дескриптор v60 этот параметр не описывает → METHOD_PARAMS_INVALID.
    const ok = await store.getState().update(created.id, {
      attributes: { method_code: 'brew_method_v60' },
    });
    expect(ok).toBe(false);
    expect(store.getState().error).toContain('METHOD_PARAMS_INVALID');
    const unchanged = await repo.getById(created.id);
    expect(unchanged?.method_code).toBe('brew_method_espresso');
    expect(unchanged?.version).toBe(1);
  });

  it('отсутствующий id: RECIPE_NOT_FOUND, список не меняется', async () => {
    const { store } = await createTestContext();
    await store.getState().create(makeInput({ name: 'Единственный' }));

    const ok = await store.getState().update('no-such-id', { attributes: { name: 'X' } });
    expect(ok).toBe(false);
    expect(store.getState().error).toContain('RECIPE_NOT_FOUND');
    expect(store.getState().recipes).toHaveLength(1);
  });
});