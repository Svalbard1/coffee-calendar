/**
 * Тесты zustand-стора Equipment (RB-EQ1).
 *
 * Стор тестируется поверх полного стека Database Layer + репозиториев
 * на реальном SQLite (node:sqlite) — тот же подход, что в
 * inventory-store.test.ts. Проверяются: состояние по умолчанию,
 * loadList/create/update/tombstone (успех и отказ с безопасным
 * сообщением), loadRecipeLinks/link/unlink (EQ-6/EQ-13/EQ-15:
 * tombstone-оборудование видно с флагом equipmentDeleted; мутации
 * связей перезагружают связи открытого рецепта) и describeError.
 *
 * UI-компоненты в этих тестах не рендерятся (компонентные тесты
 * требуют отдельного согласования зависимости — см. inventory-store).
 */
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import type { NewEquipmentInput } from '../src/domain/equipment/types';
import {
  EquipmentRepository,
} from '../src/repositories/equipment-repository';
import { RecipeEquipmentRepository } from '../src/repositories/recipe-equipment-repository';
import {
  createEquipmentStore,
  describeError,
} from '../src/state/equipment-store';
import { EquipmentValidationError } from '../src/domain/equipment/validation';
import { RecipeEquipmentRepositoryError } from '../src/repositories/recipe-equipment-repository';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';

const NOW_ISO = '2026-12-26T10:00:00.000Z';
const LATER_ISO = '2026-12-26T11:00:00.000Z';
const RECIPE_ID = '018f3b2e-7c4a-7abc-8cde-f012345678a1';
const DEVICE_ID = 'device-test';
const BREW_SESSION_ID = '018f3b2e-7c4a-7abc-8cde-f012345678b1';
const OTHER_SESSION_ID = '018f3b2e-7c4a-7abc-8cde-f012345678b2';

interface TestContext {
  db: CoffeeCalendarDatabase;
  equipmentRepo: EquipmentRepository;
  recipeEquipmentRepo: RecipeEquipmentRepository;
  store: ReturnType<typeof createEquipmentStore>;
  now: { iso: string };
}

async function createTestContext(): Promise<TestContext> {
  const secureStore = new FakeSecureStore();
  const keyProvider = new SecureStoreKeyProvider(secureStore, new FakeCsprng());
  const db = new CoffeeCalendarDatabase({
    databaseName: 'equipment-store-test.db',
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
  const equipmentRepo = new EquipmentRepository({ db, randomSource: new FakeCsprng(), nowIso: () => now.iso });
  const recipeEquipmentRepo = new RecipeEquipmentRepository({
    db, randomSource: new FakeCsprng(), nowIso: () => now.iso,
  });
  const store = createEquipmentStore(equipmentRepo, recipeEquipmentRepo);

  // Рецепт для экранов связей (ACTIVE, UUIDv7).
  await db.run(
    'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status,'
      + ' created_at, updated_at, version)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [RECIPE_ID, 'Рецепт', 'V60', 18, 'ACTIVE', NOW_ISO, NOW_ISO, 1],
  );
  return { db, equipmentRepo, recipeEquipmentRepo, store, now };
}

function makeInput(overrides: Partial<NewEquipmentInput> = {}): NewEquipmentInput {
  return {
    type_code: 'coffee_machine',
    name: 'Кофемашина',
    ...overrides,
  };
}

/**
 * Сеедит brew_session (recipe RECIPE_ID уже есть в контексте) + связи
 * brew_session_equipment для него. Id связей детерминированы по сессии.
 */
async function seedBrewSessionLinks(
  db: CoffeeCalendarDatabase,
  brewSessionId: string,
  equipmentIds: readonly string[],
): Promise<void> {
  await db.run(
    'INSERT INTO brew_session (id, op_id, recipe_id, method_code, servings_count,'
      + ' total_dose, occurred_at, created_at, device_id, rating, notes,'
      + ' photo_ref, actual_brew_time_s, actual_yield_g)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [brewSessionId, `op-${brewSessionId}`, RECIPE_ID, 'V60', 2, 30,
     NOW_ISO, NOW_ISO, DEVICE_ID, null, null, null, null, null],
  );
  let n = 0;
  for (const equipmentId of equipmentIds) {
    n += 1;
    await db.run(
      'INSERT INTO brew_session_equipment (id, brew_session_id, equipment_id,'
        + ' settings_snapshot, created_at, device_id) VALUES (?,?,?,?,?,?)',
      [`bse-${brewSessionId.slice(-2)}-${n}`, brewSessionId, equipmentId, null, NOW_ISO, DEVICE_ID],
    );
  }
}

describe('equipment-store — состояние по умолчанию', () => {
  it('пустые списки, ошибок нет', async () => {
    const { store } = await createTestContext();
    const state = store.getState();
    expect(state.equipment).toEqual([]);
    expect(state.recipeLinksId).toBeNull();
    expect(state.recipeLinks).toBeNull();
    expect(state.loading).toBe(false);
    expect(state.error).toBeNull();
  });
});

describe('equipment-store — loadList / create / update / tombstone', () => {
  it('loadList: пустой список → []; после создания — 1 запись', async () => {
    const { store, equipmentRepo } = await createTestContext();
    await store.getState().loadList();
    expect(store.getState().equipment).toEqual([]);
    expect(store.getState().error).toBeNull();

    await equipmentRepo.createEquipment(makeInput({ name: 'Гридер' }));
    await store.getState().loadList();
    expect(store.getState().equipment).toHaveLength(1);
    expect(store.getState().equipment[0]?.name).toBe('Гридер');
  });

  it('create: успех — true, список перезагружен; отказ — false и безопасное сообщение', async () => {
    const { store } = await createTestContext();
    const ok = await store.getState().create(makeInput({ name: 'Машина' }));
    expect(ok).toBe(true);
    expect(store.getState().error).toBeNull();
    expect(store.getState().equipment).toHaveLength(1);

    const failed = await store.getState().create(makeInput({ type_code: 'custom_type' as never }));
    expect(failed).toBe(false);
    expect(store.getState().error).toContain('EQUIPMENT_TYPE_CODE_INVALID');
    expect(store.getState().equipment).toHaveLength(1); // список не изменился
  });

  it('update: успех — true; tombstone-запись → false и EQUIPMENT_ALREADY_DELETED', async () => {
    const { store } = await createTestContext();
    await store.getState().create(makeInput({ name: 'Исходное' }));
    const equipment = store.getState().equipment[0];
    expect(equipment).toBeDefined();

    expect(await store.getState().update(equipment!.id, { name: 'Новое' })).toBe(true);
    expect(store.getState().equipment[0]?.name).toBe('Новое');

    expect(await store.getState().tombstone(equipment!.id)).toBe(true);
    expect(store.getState().equipment).toHaveLength(0); // tombstone исключён из списка

    expect(await store.getState().tombstone(equipment!.id)).toBe(false);
    expect(store.getState().error).toContain('EQUIPMENT_ALREADY_DELETED');
  });

  it('create: неизвестная ошибка репозитория — false, общая фраза без деталей', async () => {
    const { store, recipeEquipmentRepo } = await createTestContext();
    const brokenRepo = {
      createEquipment: async () => {
        throw new Error('secret internal detail');
      },
    } as unknown as EquipmentRepository;
    const brokenStore = createEquipmentStore(brokenRepo, recipeEquipmentRepo);
    const ok = await brokenStore.getState().create(makeInput());
    expect(ok).toBe(false);
    expect(brokenStore.getState().error).toBe('Непредвиденная ошибка; повторите попытку.');
    expect(brokenStore.getState().error).not.toContain('secret');
  });
});

describe('equipment-store — deletedEquipment / showDeleted / clearError (RB-EQ2)', () => {
  it('showDeleted=false: tombstone не загружается (deletedEquipment = [])', async () => {
    const { store, equipmentRepo } = await createTestContext();
    const equipment = await equipmentRepo.createEquipment(makeInput({ name: 'Удалённая' }));
    await equipmentRepo.tombstoneEquipment(equipment.id);

    await store.getState().loadList();
    expect(store.getState().showDeleted).toBe(false);
    expect(store.getState().equipment).toHaveLength(0);
    expect(store.getState().deletedEquipment).toEqual([]);
  });

  it('setShowDeleted(true): tombstone виден; setShowDeleted(false): скрыт', async () => {
    const { store, equipmentRepo } = await createTestContext();
    const equipment = await equipmentRepo.createEquipment(makeInput({ name: 'Удалённая' }));
    await equipmentRepo.tombstoneEquipment(equipment.id);

    await store.getState().setShowDeleted(true);
    let state = store.getState();
    expect(state.showDeleted).toBe(true);
    expect(state.equipment).toHaveLength(0);
    expect(state.deletedEquipment).toHaveLength(1);
    expect(state.deletedEquipment[0]?.deleted_at).not.toBeNull();

    await store.getState().setShowDeleted(false);
    state = store.getState();
    expect(state.showDeleted).toBe(false);
    expect(state.deletedEquipment).toEqual([]);
  });

  it('clearError: сбрасывает ошибку в null', async () => {
    const { store } = await createTestContext();
    await store.getState().create(makeInput({ type_code: 'custom_type' as never }));
    expect(store.getState().error).toContain('EQUIPMENT_TYPE_CODE_INVALID');
    store.getState().clearError();
    expect(store.getState().error).toBeNull();
  });
});

describe('equipment-store — связи рецепта (EQ-6/EQ-13/EQ-15)', () => {
  it('loadRecipeLinks: список связей загружен, recipeLinksId установлен', async () => {
    const { store, equipmentRepo, recipeEquipmentRepo } = await createTestContext();
    const equipment = await equipmentRepo.createEquipment(makeInput({ name: 'Гридер' }));
    await recipeEquipmentRepo.createRecipeEquipment({
      recipe_id: RECIPE_ID, equipment_id: equipment.id,
    });

    await store.getState().loadRecipeLinks(RECIPE_ID);
    expect(store.getState().recipeLinksId).toBe(RECIPE_ID);
    expect(store.getState().recipeLinks).toHaveLength(1);
    expect(store.getState().recipeLinks?.[0]?.equipment.name).toBe('Гридер');
    expect(store.getState().recipeLinks?.[0]?.equipmentDeleted).toBe(false);
  });

  it('EQ-15: tombstone-оборудование входит в список связей с equipmentDeleted = true', async () => {
    const { db, store, equipmentRepo, recipeEquipmentRepo } = await createTestContext();
    const equipment = await equipmentRepo.createEquipment(makeInput({ name: 'Гридер' }));
    await recipeEquipmentRepo.createRecipeEquipment({
      recipe_id: RECIPE_ID, equipment_id: equipment.id,
    });
    await store.getState().loadRecipeLinks(RECIPE_ID);
    expect(store.getState().recipeLinks?.[0]?.equipmentDeleted).toBe(false);

    await db.run('UPDATE equipment SET deleted_at = ? WHERE id = ?', [LATER_ISO, equipment.id]);
    await store.getState().loadRecipeLinks(RECIPE_ID);
    expect(store.getState().recipeLinks).toHaveLength(1);
    expect(store.getState().recipeLinks?.[0]?.equipmentDeleted).toBe(true);
  });

  it('link: успех — true и связи открытого рецепта перезагружены', async () => {
    const { store, equipmentRepo } = await createTestContext();
    const equipment = await equipmentRepo.createEquipment(makeInput({ name: 'Гридер' }));
    await store.getState().loadRecipeLinks(RECIPE_ID);

    expect(await store.getState().link(RECIPE_ID, equipment.id)).toBe(true);
    expect(store.getState().error).toBeNull();
    expect(store.getState().recipeLinks).toHaveLength(1);
  });

  it('link: конфликт активной пары — false и RECIPE_EQUIPMENT_ACTIVE_PAIR_EXISTS', async () => {
    const { store, equipmentRepo } = await createTestContext();
    const equipment = await equipmentRepo.createEquipment(makeInput({ name: 'Гридер' }));
    await store.getState().loadRecipeLinks(RECIPE_ID);
    expect(await store.getState().link(RECIPE_ID, equipment.id)).toBe(true);

    expect(await store.getState().link(RECIPE_ID, equipment.id)).toBe(false);
    expect(store.getState().error).toContain('RECIPE_EQUIPMENT_ACTIVE_PAIR_EXISTS');
    expect(store.getState().recipeLinks).toHaveLength(1); // без дублей
  });

  it('unlink: успех — true, связь исчезает из списка открытого рецепта', async () => {
    const { store, equipmentRepo, recipeEquipmentRepo } = await createTestContext();
    const equipment = await equipmentRepo.createEquipment(makeInput({ name: 'Гридер' }));
    const link = await recipeEquipmentRepo.createRecipeEquipment({
      recipe_id: RECIPE_ID, equipment_id: equipment.id,
    });
    await store.getState().loadRecipeLinks(RECIPE_ID);
    expect(store.getState().recipeLinks).toHaveLength(1);

    expect(await store.getState().unlink(link.id)).toBe(true);
    expect(store.getState().recipeLinks).toHaveLength(0);
    expect(store.getState().error).toBeNull();
  });

  it('закрытый экран: мутация связи не трогает recipeLinks (null)', async () => {
    const { store, equipmentRepo } = await createTestContext();
    const equipment = await equipmentRepo.createEquipment(makeInput({ name: 'Гридер' }));
    expect(store.getState().recipeLinks).toBeNull();
    expect(await store.getState().link(RECIPE_ID, equipment.id)).toBe(true);
    expect(store.getState().recipeLinksId).toBeNull();
    expect(store.getState().recipeLinks).toBeNull();
  });
});

describe('equipment-store — связи приготовления (RB-EQ3)', () => {
  it('loadBrewSessionLinks: загружает связи, brewSessionLinksId установлен', async () => {
    const { db, store, equipmentRepo } = await createTestContext();
    const equipment = await equipmentRepo.createEquipment(makeInput({ name: 'Гридер' }));
    await seedBrewSessionLinks(db, BREW_SESSION_ID, [equipment.id]);

    await store.getState().loadBrewSessionLinks(BREW_SESSION_ID);
    expect(store.getState().brewSessionLinksId).toBe(BREW_SESSION_ID);
    expect(store.getState().brewSessionLinks).toHaveLength(1);
    expect(store.getState().brewSessionLinks?.[0]?.name).toBe('Гридер');
    expect(store.getState().brewSessionLinks?.[0]?.deleted_at).toBeNull();
  });

  it('смена id: прежние связи перезаписываются', async () => {
    const { db, store, equipmentRepo } = await createTestContext();
    const eq1 = await equipmentRepo.createEquipment(makeInput({ name: 'Машина' }));
    const eq2 = await equipmentRepo.createEquipment(makeInput({ name: 'Гриндер', type_code: 'grinder' }));
    await seedBrewSessionLinks(db, BREW_SESSION_ID, [eq1.id]);
    await seedBrewSessionLinks(db, OTHER_SESSION_ID, [eq2.id]);

    await store.getState().loadBrewSessionLinks(BREW_SESSION_ID);
    expect(store.getState().brewSessionLinks?.[0]?.name).toBe('Машина');

    await store.getState().loadBrewSessionLinks(OTHER_SESSION_ID);
    expect(store.getState().brewSessionLinksId).toBe(OTHER_SESSION_ID);
    expect(store.getState().brewSessionLinks?.map((link) => link.name)).toEqual(['Гриндер']);
  });

  it('tombstone equipment: после перезагрузки связь видна с deleted_at', async () => {
    const { db, store, equipmentRepo } = await createTestContext();
    const equipment = await equipmentRepo.createEquipment(makeInput({ name: 'Гридер' }));
    await seedBrewSessionLinks(db, BREW_SESSION_ID, [equipment.id]);
    await store.getState().loadBrewSessionLinks(BREW_SESSION_ID);
    expect(store.getState().brewSessionLinks?.[0]?.deleted_at).toBeNull();

    await db.run('UPDATE equipment SET deleted_at = ? WHERE id = ?', [LATER_ISO, equipment.id]);
    await store.getState().loadBrewSessionLinks(BREW_SESSION_ID);
    expect(store.getState().brewSessionLinks).toHaveLength(1);
    expect(store.getState().brewSessionLinks?.[0]?.deleted_at).not.toBeNull();
  });
});

describe('describeError (безопасные сообщения, Stage 4.1 §8)', () => {
  it('EquipmentValidationError → CODE: message', () => {
    const error = new EquipmentValidationError('EQUIPMENT_NAME_INVALID', 'name: пустое имя', { field: 'name' });
    expect(describeError(error)).toContain('EQUIPMENT_NAME_INVALID');
  });

  it('RecipeEquipmentRepositoryError → CODE: message', () => {
    const error = new RecipeEquipmentRepositoryError(
      'RECIPE_NOT_ACTIVE', 'рецепт не активен',
    );
    expect(describeError(error)).toContain('RECIPE_NOT_ACTIVE');
  });

  it('неизвестная ошибка — общая фраза без деталей', () => {
    expect(describeError(new Error('secret internal detail'))).toBe(
      'Непредвиденная ошибка; повторите попытку.',
    );
  });
});