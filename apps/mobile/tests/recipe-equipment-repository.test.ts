/**
 * Тесты RecipeEquipmentRepository (RB-EQ1): создание связи recipe ↔
 * equipment (EQ-6: активная пара, ACTIVE-рецепт, активное оборудование),
 * tombstone связи (EQ-13: повторное добавление пары — новая запись),
 * выборки listActiveByRecipe (EQ-15: tombstone-флаг equipment) и
 * listActiveByEquipment, инвариант О-10 (version рецепта не меняется),
 * коды ошибок. Реальный SQLite (node:sqlite) через полный стек
 * Database Layer — подход как в inventory-repository.test.ts.
 */
import { EquipmentValidationError } from '../src/domain/equipment/validation';
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import { EquipmentRepository } from '../src/repositories/equipment-repository';
import {
  RecipeEquipmentRepository,
  RecipeEquipmentRepositoryError,
} from '../src/repositories/recipe-equipment-repository';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';

const NOW_ISO = '2026-12-26T10:00:00.000Z';
const LATER_ISO = '2026-12-26T11:00:00.000Z';
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Рецепты и оборудование: UUIDv7-формат (валидация входа связи, N-9).
const RECIPE_ACTIVE = '018f3b2e-7c4a-7abc-8cde-f012345678a1';
const RECIPE_ACTIVE_2 = '018f3b2e-7c4a-7abc-8cde-f012345678a4';
const RECIPE_ARCHIVED = '018f3b2e-7c4a-7abc-8cde-f012345678a2';
const RECIPE_DELETED = '018f3b2e-7c4a-7abc-8cde-f012345678a3';
const RECIPE_MISSING = '018f3b2e-7c4a-7abc-8cde-f012345678a9';
const EQ_ACTIVE = '018f3b2e-7c4a-7abc-8cde-f012345678b1';
const EQ_DELETED = '018f3b2e-7c4a-7abc-8cde-f012345678b2';
const EQ_TAMPER = '018f3b2e-7c4a-7abc-8cde-f012345678b3';

interface TestRepos {
  db: CoffeeCalendarDatabase;
  equipmentRepo: EquipmentRepository;
  repo: RecipeEquipmentRepository;
  now: { iso: string };
}

async function createTestRepos(): Promise<TestRepos> {
  const secureStore = new FakeSecureStore();
  const keyProvider = new SecureStoreKeyProvider(secureStore, new FakeCsprng());
  const db = new CoffeeCalendarDatabase({
    databaseName: 'recipe-equipment-repository-test.db',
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
  const repo = new RecipeEquipmentRepository({ db, randomSource: new FakeCsprng(), nowIso: () => now.iso });

  // Сид: рецепты (ACTIVE/ACTIVE/ARCHIVED/tombstone) и оборудование —
  // прямым SQL, чтобы изолировать тестируемый repository.
  for (const [id, status, deletedAt, version] of [
    [RECIPE_ACTIVE, 'ACTIVE', null, 3],
    [RECIPE_ACTIVE_2, 'ACTIVE', null, 1],
    [RECIPE_ARCHIVED, 'ARCHIVED', null, 1],
    [RECIPE_DELETED, 'ACTIVE', LATER_ISO, 2],
  ] as const) {
    await db.run(
      'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status,'
        + ' created_at, updated_at, version, deleted_at)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, `Рецепт ${id.slice(-2)}`, 'V60', 18, status, NOW_ISO, NOW_ISO, version, deletedAt],
    );
  }
  for (const [id, deletedAt] of [
    [EQ_ACTIVE, null],
    [EQ_DELETED, LATER_ISO],
    [EQ_TAMPER, null],
  ] as const) {
    await db.run(
      'INSERT INTO equipment (id, type_code, name, version, created_at, updated_at, deleted_at)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, 'grinder', `Гридер ${id.slice(-2)}`, 1, NOW_ISO, NOW_ISO, deletedAt],
    );
  }
  return { db, equipmentRepo, repo, now };
}

/** Ожидает RecipeEquipmentRepositoryError с ожидаемым кодом. */
async function expectRepoErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(RecipeEquipmentRepositoryError);
  expect((error as RecipeEquipmentRepositoryError).code).toBe(code);
}

async function countLinks(db: CoffeeCalendarDatabase): Promise<number> {
  const row = await db.getFirst<Record<string, unknown>>(
    'SELECT COUNT(*) AS cnt FROM recipe_equipment',
  );
  return Number(row?.['cnt']);
}

describe('RecipeEquipmentRepository.createRecipeEquipment (EQ-6, EQ-13)', () => {
  it('активная пара создаётся: version = 1, deleted_at = null, id — UUIDv7', async () => {
    const { db, repo, now } = await createTestRepos();
    const link = await repo.createRecipeEquipment({ recipe_id: RECIPE_ACTIVE, equipment_id: EQ_ACTIVE });
    expect(link.version).toBe(1);
    expect(link.deleted_at).toBeNull();
    expect(link.created_at).toBe(now.iso);
    expect(UUID_V7_RE.test(link.id)).toBe(true);
    expect(await countLinks(db)).toBe(1);
  });

  it('неизвестный recipe → RECIPE_NOT_FOUND', async () => {
    const { repo } = await createTestRepos();
    await expectRepoErrorCode(
      repo.createRecipeEquipment({ recipe_id: RECIPE_MISSING, equipment_id: EQ_ACTIVE }),
      'RECIPE_NOT_FOUND',
    );
  });

  it('tombstone-рецепт → RECIPE_ALREADY_DELETED (EQ-6)', async () => {
    const { repo } = await createTestRepos();
    await expectRepoErrorCode(
      repo.createRecipeEquipment({ recipe_id: RECIPE_DELETED, equipment_id: EQ_ACTIVE }),
      'RECIPE_ALREADY_DELETED',
    );
  });

  it('ARCHIVED-рецепт → RECIPE_NOT_ACTIVE (EQ-6)', async () => {
    const { repo } = await createTestRepos();
    await expectRepoErrorCode(
      repo.createRecipeEquipment({ recipe_id: RECIPE_ARCHIVED, equipment_id: EQ_ACTIVE }),
      'RECIPE_NOT_ACTIVE',
    );
  });

  it('отсутствующее или tombstone-оборудование → EQUIPMENT_NOT_ACTIVE (EQ-6)', async () => {
    const { repo } = await createTestRepos();
    await expectRepoErrorCode(
      repo.createRecipeEquipment({ recipe_id: RECIPE_ACTIVE, equipment_id: '018f3b2e-7c4a-7abc-8cde-f012345678b9' }),
      'EQUIPMENT_NOT_ACTIVE',
    );
    await expectRepoErrorCode(
      repo.createRecipeEquipment({ recipe_id: RECIPE_ACTIVE, equipment_id: EQ_DELETED }),
      'EQUIPMENT_NOT_ACTIVE',
    );
  });

  it('повторная активная пара → RECIPE_EQUIPMENT_ACTIVE_PAIR_EXISTS (EQ-13)', async () => {
    const { db, repo } = await createTestRepos();
    await repo.createRecipeEquipment({ recipe_id: RECIPE_ACTIVE, equipment_id: EQ_ACTIVE });
    await expectRepoErrorCode(
      repo.createRecipeEquipment({ recipe_id: RECIPE_ACTIVE, equipment_id: EQ_ACTIVE }),
      'RECIPE_EQUIPMENT_ACTIVE_PAIR_EXISTS',
    );
    expect(await countLinks(db)).toBe(1);
  });

  it('EQ-13: после tombstone связи повторное добавление пары — новая запись с новым id', async () => {
    const { db, repo, now } = await createTestRepos();
    const first = await repo.createRecipeEquipment({ recipe_id: RECIPE_ACTIVE, equipment_id: EQ_ACTIVE });
    now.iso = LATER_ISO;
    await repo.tombstoneRecipeEquipment(first.id);
    const second = await repo.createRecipeEquipment({ recipe_id: RECIPE_ACTIVE, equipment_id: EQ_ACTIVE });
    expect(second.id).not.toBe(first.id);
    expect(second.version).toBe(1);
    // В таблице обе записи: tombstone + новая активная (физическое удаление запрещено).
    expect(await countLinks(db)).toBe(2);
  });

  it('не-UUIDv7 идентификаторы → EquipmentValidationError до записи', async () => {
    const { db, repo } = await createTestRepos();
    const error = await repo.createRecipeEquipment({
      recipe_id: '550e8400-e29b-41d4-a716-446655440000', // UUIDv4
      equipment_id: EQ_ACTIVE,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(EquipmentValidationError);
    expect((error as EquipmentValidationError).code).toBe('RECIPE_EQUIPMENT_RECIPE_ID_INVALID');
    expect(await countLinks(db)).toBe(0);
  });
});

describe('RecipeEquipmentRepository.tombstoneRecipeEquipment', () => {
  it('устанавливает deleted_at; version +1; повторный tombstone → RECIPE_EQUIPMENT_ALREADY_DELETED', async () => {
    const { db, repo, now } = await createTestRepos();
    const link = await repo.createRecipeEquipment({ recipe_id: RECIPE_ACTIVE, equipment_id: EQ_ACTIVE });
    now.iso = LATER_ISO;
    const tombstoned = await repo.tombstoneRecipeEquipment(link.id);
    expect(tombstoned.deleted_at).toBe(LATER_ISO);
    expect(tombstoned.version).toBe(2);
    await expectRepoErrorCode(repo.tombstoneRecipeEquipment(link.id), 'RECIPE_EQUIPMENT_ALREADY_DELETED');
    await expectRepoErrorCode(
      repo.tombstoneRecipeEquipment('018f3b2e-7c4a-7abc-8cde-f012345678b9'),
      'RECIPE_EQUIPMENT_NOT_FOUND',
    );
    expect(await countLinks(db)).toBe(1); // запись осталась (tombstone, не DELETE)
  });
});

describe('RecipeEquipmentRepository: выборки (EQ-15)', () => {
  it('listActiveByRecipe: tombstone-связи исключены; tombstone-оборудование видно с equipmentDeleted = true', async () => {
    const { db, repo } = await createTestRepos();
    // EQ-6: связь создаётся только с активным Equipment, поэтому tombstone
    // оборудование моделируется после создания связи (EQ_DELETED не используется).
    const activeLink = await repo.createRecipeEquipment({ recipe_id: RECIPE_ACTIVE, equipment_id: EQ_ACTIVE });
    const deletedLink = await repo.createRecipeEquipment({ recipe_id: RECIPE_ACTIVE, equipment_id: EQ_TAMPER });
    await repo.tombstoneRecipeEquipment(deletedLink.id);
    // Tombstone equipment: связь остаётся активной, флаг equipmentDeleted = true.
    await db.run('UPDATE equipment SET deleted_at = ? WHERE id = ?', [LATER_ISO, EQ_ACTIVE]);

    const views = await repo.listActiveByRecipe(RECIPE_ACTIVE);
    expect(views).toHaveLength(1);
    expect(views[0]?.link.id).toBe(activeLink.id);
    expect(views[0]?.equipmentDeleted).toBe(true); // equipment tombstone
    expect(views[0]?.link.deleted_at).toBeNull(); // связь активна
    expect(views[0]?.equipment.id).toBe(EQ_ACTIVE);
  });

  it('listActiveByRecipe: порядок type_code ASC, name ASC, id ASC', async () => {
    const { repo } = await createTestRepos();
    await repo.createRecipeEquipment({ recipe_id: RECIPE_ACTIVE, equipment_id: EQ_TAMPER }); // grinder
    await repo.createRecipeEquipment({ recipe_id: RECIPE_ACTIVE, equipment_id: EQ_ACTIVE }); // grinder
    const views = await repo.listActiveByRecipe(RECIPE_ACTIVE);
    expect(views.map((view) => view.equipment.id)).toEqual([EQ_ACTIVE, EQ_TAMPER]);
  });

  it('listActiveByEquipment: только активные связи, хронологический порядок (created_at ASC, id ASC)', async () => {
    const { repo, now } = await createTestRepos();
    const first = await repo.createRecipeEquipment({ recipe_id: RECIPE_ACTIVE, equipment_id: EQ_ACTIVE });
    now.iso = LATER_ISO;
    const second = await repo.createRecipeEquipment({ recipe_id: RECIPE_ACTIVE_2, equipment_id: EQ_ACTIVE });
    expect(await repo.listActiveByEquipment(EQ_ACTIVE)).toHaveLength(2);
    // Tombstone первой связи — она исключается из выборки.
    await repo.tombstoneRecipeEquipment(first.id);
    const list = await repo.listActiveByEquipment(EQ_ACTIVE);
    expect(list.map((link) => link.id)).toEqual([second.id]);
  });
});

describe('Инвариант О-10: recipe.version не меняется при связывании/отвязке', () => {
  it('создание и tombstone связи не затрагивают version/updated_at рецепта', async () => {
    const { db, repo } = await createTestRepos();
    const before = await db.getFirst<Record<string, unknown>>(
      'SELECT version, updated_at FROM recipe WHERE id = ?',
      [RECIPE_ACTIVE],
    );
    const link = await repo.createRecipeEquipment({ recipe_id: RECIPE_ACTIVE, equipment_id: EQ_ACTIVE });
    await repo.tombstoneRecipeEquipment(link.id);
    const after = await db.getFirst<Record<string, unknown>>(
      'SELECT version, updated_at FROM recipe WHERE id = ?',
      [RECIPE_ACTIVE],
    );
    expect(after).toEqual(before);
  });
});

describe('Триггер миграции 005: физическое удаление связи запрещено (EQ-13)', () => {
  it('raw SQL DELETE отклоняется триггером', async () => {
    const { db, repo } = await createTestRepos();
    const link = await repo.createRecipeEquipment({ recipe_id: RECIPE_ACTIVE, equipment_id: EQ_ACTIVE });
    await expect(
      db.run('DELETE FROM recipe_equipment WHERE id = ?', [link.id]),
    ).rejects.toThrow(/физическое удаление recipe_equipment запрещено/);
  });
});