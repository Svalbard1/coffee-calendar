/**
 * Тесты сборки User Export (RB-UE1, план §§2 Q1-A/Q4-A/Q6-A, критерии
 * приёмки §4): полный цикл через реальный SQLite (node:sqlite, подход
 * проекта — НЕ проверка native SQLCipher); состав артефактов (CSV +
 * JSON на каждую из 11 сущностей, порядок каталога); детерминированность
 * (повторная сборка байт-идентична); tombstone-фильтр (Q3-A);
 * нейтрализация CSV injection в полном документе (Q5-A) и lossless
 * JSON; пустая БД и пустые таблицы валидны.
 */
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import { EXPORT_ENTITIES } from '../src/export/entity-export';
import { buildUserExport } from '../src/export/user-export';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';

const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440000';

/** Ожидаемый порядок имён артефактов: на каждую сущность — CSV, затем JSON. */
const EXPECTED_ARTIFACT_NAMES = EXPORT_ENTITIES.flatMap((entity) => [
  `${entity.entityName}.csv`,
  `${entity.entityName}.json`,
]);

async function createTestDb(name: string): Promise<CoffeeCalendarDatabase> {
  const secureStore = new FakeSecureStore();
  const keyProvider = new SecureStoreKeyProvider(secureStore, new FakeCsprng());
  const db = new CoffeeCalendarDatabase({
    databaseName: name,
    keyProvider,
    migrations: BUILT_IN_MIGRATIONS,
    createExecutor: async () => new ScriptedExecutor(
      new NodeSqliteExecutor(),
      { cipherVersion: '4.5.7', probes: ['readable', 'readable'] },
    ),
    lockTimeoutMs: 1000,
  });
  await db.initialize();
  return db;
}

/**
 * Сид: recipe (rec-002 tombstone; rec-inj — кейсы CSV injection),
 * recipe_ingredient, brew_session, coffee_lot (lot-002 tombstone),
 * inventory_movement, equipment (eq-002 tombstone), recipe_equipment
 * (link-002 tombstone). recipe_snapshot/recipe_snapshot_ingredient/brew_void
 * остаются пустыми — проверка «пустая таблица валидна» в полном документе
 * (включая brew_log_coffee_consumption — RB-CONS1).
 */
async function seedTestData(db: CoffeeCalendarDatabase): Promise<void> {
  // recipe: rec-inj (injection-кейсы) → rec-002 (tombstone) → rec-001.
  await db.run(
    'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status,'
      + ' created_at, updated_at, version, notes, deleted_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?)',
    [
      'rec-inj', '=HYPERLINK("http://evil")', 'V60', 18, 'ACTIVE',
      '2026-12-03T00:00:00.000Z', '2026-12-03T00:00:00.000Z', 1, '+danger',
      null,
    ],
  );
  await db.run(
    'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status,'
      + ' created_at, updated_at, version, notes, deleted_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?)',
    [
      'rec-002', 'Old recipe', 'FRENCH_PRESS', 15, 'ARCHIVED',
      '2026-12-01T00:00:00.000Z', '2026-12-20T00:00:00.000Z', 1, null,
      '2026-12-20T00:00:00.000Z',
    ],
  );
  await db.run(
    'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status,'
      + ' created_at, updated_at, version, method_params, notes, deleted_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [
      'rec-001', 'Ethiopia, Yirgacheffe "natural"', 'V60', 18, 'ACTIVE',
      '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z', 1,
      '{"ratio":"1:15","note":"has, comma"}', '', null,
    ],
  );
  await db.run(
    'INSERT INTO recipe_ingredient (recipe_id, position, ingredient_type, label,'
      + ' share_bps, quantity, unit) VALUES (?,?,?,?,?,?,?)',
    ['rec-001', 1, 'COFFEE', null, 10000, null, null],
  );
  await db.run(
    'INSERT INTO brew_session (id, op_id, recipe_id, method_code, servings_count,'
      + ' total_dose, occurred_at, created_at, device_id, calculated_cost)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?)',
    [
      'bs-001', 'op-bs-001', 'rec-001', 'V60', 1, 18,
      '2026-12-22T09:30:00.000Z', '2026-12-22T09:30:00.000Z', DEVICE_ID, 1234,
    ],
  );
  await db.run(
    'INSERT INTO coffee_lot (id, name, purchase_weight_g, purchase_price, discount,'
      + ' shipping, currency, purchased_at, version, updated_at, deleted_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [
      'lot-002', 'Old lot', 100, 0, 0, 0, 'RUB',
      '2026-12-10T00:00:00.000Z', 1, '2026-12-25T00:00:00.000Z',
      '2026-12-25T00:00:00.000Z',
    ],
  );
  await db.run(
    'INSERT INTO coffee_lot (id, name, purchase_weight_g, purchase_price, discount,'
      + ' shipping, currency, purchased_at, version, updated_at, deleted_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [
      'lot-001', 'Ethiopia Guji 200g', 200, 125000, 5000, 300, 'RUB',
      '2026-12-15T00:00:00.000Z', 2, '2026-12-20T00:00:00.000Z', null,
    ],
  );
  await db.run(
    'INSERT INTO inventory_movement (op_id, lot_id, type, quantity_grams,'
      + ' occurred_at, device_id) VALUES (?,?,?,?,?,?)',
    [
      'mov-001', 'lot-001', 'MOVEMENT_PURCHASE', 200,
      '2026-12-15T00:00:00.000Z', DEVICE_ID,
    ],
  );

  // equipment (RB-EQ1): eq-002 tombstone ПЕРЕД eq-001 — проверка порядка;
  // name с запятой и кавычками — кейс кавычкования CSV.
  await db.run(
    'INSERT INTO equipment (id, type_code, name, manufacturer, model,'
      + ' purchased_at, notes, settings, version, created_at, updated_at, deleted_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      'eq-002', 'grinder', 'Old grinder', null, null,
      null, null, null, 1, '2026-12-05T00:00:00.000Z',
      '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z',
    ],
  );
  await db.run(
    'INSERT INTO equipment (id, type_code, name, manufacturer, model,'
      + ' purchased_at, notes, settings, version, created_at, updated_at, deleted_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      'eq-001', 'coffee_machine', 'Машина, "основная"', 'Brews', 'X1',
      '2026-11-01', 'Куплена, "нравится"', '{"steam_wand":true}', 2,
      '2026-11-01T00:00:00.000Z', '2026-12-20T00:00:00.000Z', null,
    ],
  );
  // recipe_equipment (RB-EQ1): link-002 tombstone ПЕРЕД link-001.
  await db.run(
    'INSERT INTO recipe_equipment (id, recipe_id, equipment_id, version,'
      + ' created_at, updated_at, deleted_at) VALUES (?,?,?,?,?,?,?)',
    [
      'link-002', 'rec-001', 'eq-002', 2,
      '2026-12-06T00:00:00.000Z', '2026-12-25T00:00:00.000Z',
      '2026-12-25T00:00:00.000Z',
    ],
  );
  await db.run(
    'INSERT INTO recipe_equipment (id, recipe_id, equipment_id, version,'
      + ' created_at, updated_at, deleted_at) VALUES (?,?,?,?,?,?,?)',
    [
      'link-001', 'rec-001', 'eq-001', 1,
      '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z', null,
    ],
  );
  // brew_session_equipment (RB-EQ3): bse-002 — ссылка на tombstone equipment
  // eq-002 (связь остаётся; hasTombstone=false → обе строки экспортируются);
  // bse-001 — активная пара. Порядок экспорта — по id (bse-001 < bse-002).
  await db.run(
    'INSERT INTO brew_session_equipment (id, brew_session_id, equipment_id,'
      + ' settings_snapshot, created_at, device_id) VALUES (?,?,?,?,?,?)',
    [
      'bse-002', 'bs-001', 'eq-002', null,
      '2026-12-22T09:31:00.000Z', DEVICE_ID,
    ],
  );
  await db.run(
    'INSERT INTO brew_session_equipment (id, brew_session_id, equipment_id,'
      + ' settings_snapshot, created_at, device_id) VALUES (?,?,?,?,?,?)',
    [
      'bse-001', 'bs-001', 'eq-001', '{"steam_wand":true}',
      '2026-12-22T09:30:00.000Z', DEVICE_ID,
    ],
  );
}

function artifactByName(
  result: { artifacts: readonly { fileName: string; content: string }[] },
  fileName: string,
): string {
  const artifact = result.artifacts.find((item) => item.fileName === fileName);
  if (artifact === undefined) {
    throw new Error(`Артефакт ${fileName} не найден`);
  }
  return artifact.content;
}

describe('buildUserExport — пустая БД', () => {
  let db: CoffeeCalendarDatabase;

  beforeAll(async () => {
    db = await createTestDb('user-export-empty-test.db');
  });

  afterAll(async () => {
    await db.close();
  });

  it('24 артефакта (12 сущностей × CSV+JSON) в порядке каталога', async () => {
    const result = await buildUserExport(db);
    expect(result.artifacts.map((artifact) => artifact.fileName))
      .toEqual(EXPECTED_ARTIFACT_NAMES);
    expect(result.entitySummaries).toHaveLength(12);
  });

  it('CSV — только заголовки с CRLF; JSON — пустой массив', async () => {
    const result = await buildUserExport(db);
    const recipeCsv = artifactByName(result, 'recipe.csv');
    expect(recipeCsv.endsWith('\r\n')).toBe(true);
    expect(recipeCsv.startsWith('id,name,method_code,')).toBe(true);
    expect(recipeCsv.trimEnd()).toBe(
      'id,name,method_code,dose_per_serving_g,status,created_at,updated_at,'
        + 'version,description,default_servings,water_ml,brew_time_s,'
        + 'water_temp_c,grind_size,method_params,notes,deleted_at',
    );
    const recipeJson = artifactByName(result, 'recipe.json');
    expect(recipeJson).toBe('[]\n');
    // RB-FIN1: brew_session.csv — заголовок с calculated_cost в конце.
    const sessionCsv = artifactByName(result, 'brew_session.csv');
    expect(sessionCsv.trimEnd()).toBe(
      'id,op_id,recipe_id,method_code,servings_count,total_dose,occurred_at,'
        + 'created_at,device_id,rating,notes,photo_ref,actual_brew_time_s,'
        + 'actual_yield_g,calculated_cost',
    );
  });

  it('все rowCount равны нулю', async () => {
    const result = await buildUserExport(db);
    for (const summary of result.entitySummaries) {
      expect(summary.rowCount).toBe(0);
    }
  });
});

describe('buildUserExport — наполненная БД', () => {
  let db: CoffeeCalendarDatabase;

  beforeAll(async () => {
    db = await createTestDb('user-export-seeded-test.db');
    await seedTestData(db);
  });

  afterAll(async () => {
    await db.close();
  });

  it('состав и порядок артефактов', async () => {
    const result = await buildUserExport(db);
    expect(result.artifacts.map((artifact) => artifact.fileName))
      .toEqual(EXPECTED_ARTIFACT_NAMES);
  });

  it('rowCount по сущностям (tombstone-фильтр Q3-A учтён)', async () => {
    const result = await buildUserExport(db);
    const counts = Object.fromEntries(
      result.entitySummaries.map((summary) => [summary.entityName, summary.rowCount]),
    );
    expect(counts).toEqual({
      recipe: 2, // rec-001, rec-inj (rec-002 — tombstone, исключён)
      recipe_ingredient: 1,
      brew_session: 1,
      recipe_snapshot: 0,
      recipe_snapshot_ingredient: 0,
      brew_void: 0,
      coffee_lot: 1, // lot-001 (lot-002 — tombstone, исключён)
      inventory_movement: 1,
      equipment: 1, // eq-001 (eq-002 — tombstone, исключён)
      recipe_equipment: 1, // link-001 (link-002 — tombstone, исключён)
      brew_session_equipment: 2, // bse-001, bse-002 (hasTombstone=false — обе экспортируются)
      brew_log_coffee_consumption: 0, // RB-CONS1: сид без потребления — «пустая таблица валидна»
    });
  });

  it('recipe.csv: tombstone-записи исключены, кавычкование RFC 4180', async () => {
    const result = await buildUserExport(db);
    const csv = artifactByName(result, 'recipe.csv');
    expect(csv).not.toContain('rec-002');
    expect(csv).not.toContain('Old recipe');
    expect(csv).toContain('"Ethiopia, Yirgacheffe ""natural"""');
    expect(csv).toContain('"{""ratio"":""1:15"",""note"":""has, comma""}"');
    expect(csv.endsWith('\r\n')).toBe(true);
  });

  it('recipe.csv: CSV injection нейтрализована префиксом \' (Q5-A)', async () => {
    const result = await buildUserExport(db);
    const csv = artifactByName(result, 'recipe.csv');
    // name '=HYPERLINK("http://evil")' → "'=HYPERLINK(""http://evil"")" (в кавычках)
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
    // notes '+danger' → '+danger
    expect(csv).toContain("'+danger");
    // опасный префикс отсутствует без нейтрализации
    expect(csv).not.toContain(',=HYPERLINK');
    expect(csv).not.toContain(',+danger');
  });

  it('recipe.json: lossless — исходные значения без нейтрализации (Q5-A)', async () => {
    const result = await buildUserExport(db);
    const json = artifactByName(result, 'recipe.json');
    const documents = JSON.parse(json) as Record<string, unknown>[];
    expect(documents).toHaveLength(2);
    const injection = documents.find((doc) => doc['id'] === 'rec-inj');
    expect(injection).toBeDefined();
    expect(injection?.['name']).toBe('=HYPERLINK("http://evil")');
    expect(injection?.['notes']).toBe('+danger');
    const regular = documents.find((doc) => doc['id'] === 'rec-001');
    expect(regular?.['name']).toBe('Ethiopia, Yirgacheffe "natural"');
    expect(regular?.['method_params']).toBe('{"ratio":"1:15","note":"has, comma"}');
    expect(regular?.['notes']).toBe('');
    expect(regular?.['deleted_at']).toBeNull();
  });

  it('JSON: ключи объектов — колонки схемы в порядке объявления', async () => {
    const result = await buildUserExport(db);
    const json = artifactByName(result, 'recipe.json');
    const documents = JSON.parse(json) as Record<string, unknown>[];
    const recipeDescriptor = EXPORT_ENTITIES.find(
      (entity) => entity.entityName === 'recipe',
    );
    expect(recipeDescriptor).toBeDefined();
    expect(Object.keys(documents[0])).toEqual([...recipeDescriptor!.columns]);
  });

  it('coffee_lot.csv: tombstone-запись исключена', async () => {
    const result = await buildUserExport(db);
    const csv = artifactByName(result, 'coffee_lot.csv');
    expect(csv).toContain('lot-001');
    expect(csv).not.toContain('lot-002');
    expect(csv).not.toContain('Old lot');
  });

  it('пустые таблицы в полном документе: CSV — заголовки, JSON — []', async () => {
    const result = await buildUserExport(db);
    expect(artifactByName(result, 'brew_void.json')).toBe('[]\n');
    expect(artifactByName(result, 'recipe_snapshot.json')).toBe('[]\n');
    const voidCsv = artifactByName(result, 'brew_void.csv');
    expect(voidCsv).toBe(
      'op_id,correction_of,brew_session_id,occurred_at,device_id,reason\r\n',
    );
  });

  it('equipment.csv / recipe_equipment.csv: tombstone-записи исключены (RB-EQ1)', async () => {
    const result = await buildUserExport(db);
    const equipmentCsv = artifactByName(result, 'equipment.csv');
    expect(equipmentCsv).not.toContain('eq-002');
    expect(equipmentCsv).toContain('eq-001');
    expect(equipmentCsv).toContain('Машина, ""основная""');
    const linkCsv = artifactByName(result, 'recipe_equipment.csv');
    expect(linkCsv).not.toContain('link-002');
    expect(linkCsv).toContain('link-001');
  });

  it('детерминизм: повторная сборка на неизменных данных байт-идентична', async () => {
    const first = await buildUserExport(db);
    const second = await buildUserExport(db);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });
});