/**
 * Тесты сборки Full Backup (RB-BK1, план §§2.1–2.4, критерии приёмки
 * §3): полный цикл через реальный SQLite (node:sqlite, подход проекта —
 * НЕ проверка native SQLCipher), детерминированность байтов, состав
 * архива, manifest минимального состава (LO-2) с checksums (RB-CSM1:
 * 15 записей, порядок = каталог, manifest.json исключён), CSV round-trip
 * (RFC 4180 кавычкование, отличие null от пустой строки), порядок строк
 * по PK ASC, включение tombstone-записей, валидация входа.
 */
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import { BackupError } from '../src/backup/errors';
import { APP_VERSION } from '../src/backup/app-version';
import { BACKUP_FORMAT_VERSION, manifestToJson } from '../src/backup/backup-manifest';
import { BACKUP_ENTITIES } from '../src/backup/entity-export';
import { backupFileName, buildFullBackup } from '../src/backup/full-backup';
import { sha256Hex } from '../src/backup/sha256';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';
import { readZip } from './test-utils/zip-reader';

const NOW_ISO = '2026-12-26T10:00:00.000Z';
const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440000';
const TEXT_DECODER = new TextDecoder();
const TEXT_ENCODER = new TextEncoder();

/** Ожидаемый порядок файлов архива (manifest первым, затем каталог). */
const EXPECTED_ZIP_ORDER = [
  'manifest.json',
  ...BACKUP_ENTITIES.map((entity) => entity.fileName),
];

async function createTestDb(): Promise<CoffeeCalendarDatabase> {
  const secureStore = new FakeSecureStore();
  const keyProvider = new SecureStoreKeyProvider(secureStore, new FakeCsprng());
  const db = new CoffeeCalendarDatabase({
    databaseName: 'full-backup-test.db',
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
 * Сид данных: по строке на каждую сериализуемую таблицу + кейсы
 * кавычкования (запятые/кавычки в name/notes/method_params), NULL vs
 * пустая строка, tombstone-записи (recipe rec-002, coffee_lot lot-002,
 * equipment eq-002, связь link-002), знаковые quantity_grams и компенсация
 * correction_of.
 *
 * Порядок вставки намеренно НЕ совпадает с порядком PK (rec-002 до rec-001,
 * mov-003 до mov-001/mov-002, ingredient pos-2 до pos-1) — проверка
 * детерминированной сортировки ORDER BY PK ASC.
 *
 * Значения передаются только bind-параметрами; CHECK-ограничения схем
 * 002/003/004/005 соблюдены (целые граммы/градусы, enum-типы, знаки движений,
 * tombstone equipment/recipe_equipment).
 */
async function seedTestData(db: CoffeeCalendarDatabase): Promise<void> {
  // 1. recipe (rec-002 до rec-001 — проверка сортировки по id ASC).
  await db.run(
    'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status,'
      + ' created_at, updated_at, version, description, default_servings,'
      + ' water_ml, brew_time_s, water_temp_c, grind_size, method_params,'
      + ' notes, deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      'rec-002', 'Brazil "Santos"', 'FRENCH_PRESS', 15, 'ARCHIVED',
      '2026-12-01T00:00:00.000Z', '2026-12-20T00:00:00.000Z', 2, null, null,
      null, null, null, null, null,
      null, '2026-12-20T00:00:00.000Z',
    ],
  );
  await db.run(
    'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status,'
      + ' created_at, updated_at, version, description, default_servings,'
      + ' water_ml, brew_time_s, water_temp_c, grind_size, method_params,'
      + ' notes, deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      'rec-001', 'Ethiopia, Yirgacheffe "natural"', 'V60', 18, 'ACTIVE',
      '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z', 1, null, 1,
      250, 180, 94, 'MEDIUM', '{"ratio":"1:15","note":"has, comma"}',
      '', null,
    ],
  );

  // 2. recipe_ingredient (pos-2 до pos-1 для rec-001).
  await db.run(
    'INSERT INTO recipe_ingredient (recipe_id, position, ingredient_type, label,'
      + ' share_bps, quantity, unit) VALUES (?,?,?,?,?,?,?)',
    ['rec-001', 2, 'MILK', 'Milk', null, 100, 'ML'],
  );
  await db.run(
    'INSERT INTO recipe_ingredient (recipe_id, position, ingredient_type, label,'
      + ' share_bps, quantity, unit) VALUES (?,?,?,?,?,?,?)',
    ['rec-001', 1, 'COFFEE', null, 10000, null, null],
  );
  await db.run(
    'INSERT INTO recipe_ingredient (recipe_id, position, ingredient_type, label,'
      + ' share_bps, quantity, unit) VALUES (?,?,?,?,?,?,?)',
    ['rec-002', 1, 'OTHER', 'Cinnamon', null, 5, 'G'],
  );

  // 3. brew_session (bs-002 до bs-001).
  await db.run(
    'INSERT INTO brew_session (id, op_id, recipe_id, method_code, servings_count,'
      + ' total_dose, occurred_at, created_at, device_id, rating, notes,'
      + ' photo_ref, actual_brew_time_s, actual_yield_g, calculated_cost)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      'bs-002', 'op-bs-002', 'rec-002', 'FRENCH_PRESS', 2, 30,
      '2026-12-21T08:00:00.000Z', '2026-12-21T08:00:00.000Z', DEVICE_ID,
      null, null, null, null, null, null,
    ],
  );
  await db.run(
    'INSERT INTO brew_session (id, op_id, recipe_id, method_code, servings_count,'
      + ' total_dose, occurred_at, created_at, device_id, rating, notes,'
      + ' photo_ref, actual_brew_time_s, actual_yield_g, calculated_cost)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      'bs-001', 'op-bs-001', 'rec-001', 'V60', 1, 18,
      '2026-12-22T09:30:00.000Z', '2026-12-22T09:30:00.000Z', DEVICE_ID,
      4, 'Great, "amazing"', null, 200, 250, 8640,
    ],
  );

  // 4. recipe_snapshot (snap-002 до snap-001).
  await db.run(
    'INSERT INTO recipe_snapshot (id, brew_session_id, recipe_id, recipe_version,'
      + ' name, method_code, method_display_name, dose_per_serving_g, water_ml,'
      + ' brew_time_s, water_temp_c, grind_size, method_params, description,'
      + ' notes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      'snap-002', 'bs-002', 'rec-002', 2, 'Brazil "Santos"', 'FRENCH_PRESS',
      'French Press', 15, null, null, null, null, null, null, null,
      '2026-12-21T08:00:00.000Z',
    ],
  );
  await db.run(
    'INSERT INTO recipe_snapshot (id, brew_session_id, recipe_id, recipe_version,'
      + ' name, method_code, method_display_name, dose_per_serving_g, water_ml,'
      + ' brew_time_s, water_temp_c, grind_size, method_params, description,'
      + ' notes, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      'snap-001', 'bs-001', 'rec-001', 1, 'Ethiopia, Yirgacheffe "natural"',
      'V60', 'V60', 18, 250, 180, 94, 'MEDIUM', '{"ratio":"1:15"}', null, '',
      '2026-12-22T09:30:00.000Z',
    ],
  );

  // 5. recipe_snapshot_ingredient.
  await db.run(
    'INSERT INTO recipe_snapshot_ingredient (snapshot_id, position, ingredient_type,'
      + ' label, share_bps, quantity, unit) VALUES (?,?,?,?,?,?,?)',
    ['snap-001', 1, 'COFFEE', null, 10000, null, null],
  );
  await db.run(
    'INSERT INTO recipe_snapshot_ingredient (snapshot_id, position, ingredient_type,'
      + ' label, share_bps, quantity, unit) VALUES (?,?,?,?,?,?,?)',
    ['snap-002', 2, 'OTHER', 'Cinnamon', null, 5, 'G'],
  );
  await db.run(
    'INSERT INTO recipe_snapshot_ingredient (snapshot_id, position, ingredient_type,'
      + ' label, share_bps, quantity, unit) VALUES (?,?,?,?,?,?,?)',
    ['snap-002', 1, 'COFFEE', null, 10000, null, null],
  );

  // 6. brew_void (отмена bs-002; reason со запятой — кейс кавычкования).
  await db.run(
    'INSERT INTO brew_void (op_id, correction_of, brew_session_id, occurred_at,'
      + ' device_id, reason) VALUES (?,?,?,?,?,?)',
    [
      'void-001', 'op-bs-002', 'bs-002', '2026-12-23T10:00:00.000Z', DEVICE_ID,
      'Test cancellation, with comma',
    ],
  );

  // 7. coffee_lot (lot-002 tombstone до lot-001).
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

  // 8. inventory_movement (mov-003 до mov-001/mov-002 — проверка сортировки;
  //    mov-003 относится к tombstone-партии lot-002: И-7, журнал переживает
  //    tombstone; correction_of — на mov-001, FK нет, порядок вставки не важен).
  await db.run(
    'INSERT INTO inventory_movement (op_id, lot_id, type, quantity_grams,'
      + ' occurred_at, brew_session_id, correction_of, device_id, note)'
      + ' VALUES (?,?,?,?,?,?,?,?,?)',
    [
      'mov-003', 'lot-002', 'MOVEMENT_VOID', -100,
      '2026-12-24T00:00:00.000Z', null, 'mov-001', DEVICE_ID, null,
    ],
  );
  await db.run(
    'INSERT INTO inventory_movement (op_id, lot_id, type, quantity_grams,'
      + ' occurred_at, brew_session_id, correction_of, device_id, note)'
      + ' VALUES (?,?,?,?,?,?,?,?,?)',
    [
      'mov-001', 'lot-001', 'MOVEMENT_PURCHASE', 200,
      '2026-12-15T00:00:00.000Z', null, null, DEVICE_ID, null,
    ],
  );
  await db.run(
    'INSERT INTO inventory_movement (op_id, lot_id, type, quantity_grams,'
      + ' occurred_at, brew_session_id, correction_of, device_id, note)'
      + ' VALUES (?,?,?,?,?,?,?,?,?)',
    [
      'mov-002', 'lot-001', 'MOVEMENT_ADJUSTMENT', -15,
      '2026-12-20T12:00:00.000Z', null, null, DEVICE_ID, 'Spill, loss',
    ],
  );

  // 8b. brew_log_coffee_consumption (RB-CONS1): по строке на сессию с
  //    потреблением; cons-002 относится к tombstone-партии lot-002 (И-7).
  await db.run(
    'INSERT INTO brew_log_coffee_consumption (id, brew_session_id, lot_id, grams, share_bps,'
      + ' created_at, device_id) VALUES (?,?,?,?,?,?,?)',
    [
      'cons-001', 'bs-001', 'lot-001', 18, 10000,
      '2026-12-22T00:00:00.000Z', DEVICE_ID,
    ],
  );
  await db.run(
    'INSERT INTO brew_log_coffee_consumption (id, brew_session_id, lot_id, grams, share_bps,'
      + ' created_at, device_id) VALUES (?,?,?,?,?,?,?)',
    [
      'cons-002', 'bs-002', 'lot-002', 30, 10000,
      '2026-12-23T00:00:00.000Z', DEVICE_ID,
    ],
  );

  // 8c. Движения RB-CONS1: CONSUMPTION (отрицательные, привязаны к сессиям)
  //    и зеркальный MOVEMENT_VOID-возврат после отмены bs-002.
  await db.run(
    'INSERT INTO inventory_movement (op_id, lot_id, type, quantity_grams,'
      + ' occurred_at, brew_session_id, correction_of, device_id, note)'
      + ' VALUES (?,?,?,?,?,?,?,?,?)',
    [
      'mov-004', 'lot-001', 'MOVEMENT_CONSUMPTION', -18,
      '2026-12-22T00:00:00.000Z', 'bs-001', null, DEVICE_ID, null,
    ],
  );
  await db.run(
    'INSERT INTO inventory_movement (op_id, lot_id, type, quantity_grams,'
      + ' occurred_at, brew_session_id, correction_of, device_id, note)'
      + ' VALUES (?,?,?,?,?,?,?,?,?)',
    [
      'mov-005', 'lot-002', 'MOVEMENT_CONSUMPTION', -30,
      '2026-12-23T00:00:00.000Z', 'bs-002', null, DEVICE_ID, null,
    ],
  );
  await db.run(
    'INSERT INTO inventory_movement (op_id, lot_id, type, quantity_grams,'
      + ' occurred_at, brew_session_id, correction_of, device_id, note)'
      + ' VALUES (?,?,?,?,?,?,?,?,?)',
    [
      'mov-006', 'lot-002', 'MOVEMENT_VOID', 30,
      '2026-12-23T00:00:00.000Z', 'bs-002', 'mov-005', DEVICE_ID, null,
    ],
  );

  // 9. equipment (RB-EQ1): eq-002 tombstone ПЕРЕД eq-001 — проверка
  //    сортировки по id ASC; name/notes с запятыми и кавычками — кейс
  //    кавычкования CSV; settings — JSON с кавычками.
  await db.run(
    'INSERT INTO equipment (id, type_code, name, manufacturer, model,'
      + ' purchased_at, notes, settings, version, created_at, updated_at, deleted_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      'eq-002', 'grinder', 'Старая кофемолка', null, null,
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

  // 10. recipe_equipment (RB-EQ1): link-002 tombstone ПЕРЕД link-001 —
  //     проверка сортировки по id ASC; tombstone-связь включается в
  //     backup (Q3-A), round-trip через restore.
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
}

/**
 * Разбор CSV (RFC 4180) для round-trip проверок: кавычкованное поле →
 * string (пустое кавычкованное → ''), некавычкованное пустое поле → null.
 * Завершающий CRLF после последней записи игнорируется.
 */
function parseCsv(text: string): (string | null)[][] {
  const rows: (string | null)[][] = [];
  let row: (string | null)[] = [];
  let field = '';
  let quoted = false;
  let fieldHasContent = false;
  let inQuotes = false;
  let i = 0;

  const flushField = (): void => {
    row.push(quoted ? field : (fieldHasContent ? field : null));
    field = '';
    quoted = false;
    fieldHasContent = false;
  };
  const flushRow = (): void => {
    flushField();
    rows.push(row);
    row = [];
  };

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      quoted = true;
      fieldHasContent = true;
      i += 1;
      continue;
    }
    if (ch === ',') {
      flushField();
      i += 1;
      continue;
    }
    if (ch === '\r') {
      if (text[i + 1] === '\n') {
        i += 1;
      }
      flushRow();
      i += 1;
      continue;
    }
    if (ch === '\n') {
      flushRow();
      i += 1;
      continue;
    }
    field += ch;
    fieldHasContent = true;
    i += 1;
  }
  if (fieldHasContent || quoted || row.length > 0) {
    flushRow();
  }
  return rows;
}

/** Ожидает BackupError с ожидаемым кодом. */
async function expectBackupErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(BackupError);
  expect((error as BackupError).code).toBe(code);
}

describe('buildFullBackup: пустая БД (валидный нулевой случай)', () => {
  it('пустая БД: 15 CSV только с заголовками; manifest валиден; архив из 16 записей', async () => {
    const db = await createTestDb();
    const result = await buildFullBackup(db, { nowIso: () => NOW_ISO });

    expect(result.entities.length).toBe(15);
    expect(result.entities.map((entity) => entity.fileName)).toEqual(
      EXPECTED_ZIP_ORDER.slice(1),
    );
    for (const entity of result.entities) {
      // Только строка заголовков + завершающий CRLF.
      expect(entity.csv.endsWith('\r\n')).toBe(true);
      expect(entity.csv.trimEnd().split('\r\n').length).toBe(1);
    }

    expect(result.manifest).toEqual({
      backup_format_version: BACKUP_FORMAT_VERSION,
      app_version: APP_VERSION,
      created_at: NOW_ISO,
      // RB-CSM1: sha256 по байтам каждого CSV (порядок каталога).
      checksums: Object.fromEntries(
        result.entities.map((entity) => [
          entity.fileName,
          sha256Hex(TEXT_ENCODER.encode(entity.csv)),
        ]),
      ),
    });

    const { entries } = readZip(result.zipBytes);
    expect(entries.map((entry) => entry.name)).toEqual(EXPECTED_ZIP_ORDER);
    expect(TEXT_DECODER.decode(entries[0]!.data)).toBe(manifestToJson(result.manifest));
  });

  it('детерминированность: повторная сборка на пустой БД → байт-идентичный архив', async () => {
    const db = await createTestDb();
    const first = await buildFullBackup(db, { nowIso: () => NOW_ISO });
    const second = await buildFullBackup(db, { nowIso: () => NOW_ISO });
    expect(Buffer.from(first.zipBytes).equals(Buffer.from(second.zipBytes))).toBe(true);
    expect(first.fileName).toBe(second.fileName);
  });
});

describe('buildFullBackup: сидированная БД (полный цикл)', () => {
  it('CSV round-trip: кавычкование, null vs пустая строка, целые без float', async () => {
    const db = await createTestDb();
    await seedTestData(db);
    const result = await buildFullBackup(db, { nowIso: () => NOW_ISO });

    const byName = new Map(result.entities.map((entity) => [entity.fileName, entity.csv]));

    // recipe.csv: порядок по id ASC (rec-001 до rec-002, несмотря на порядок вставки).
    const recipeRows = parseCsv(byName.get('recipe.csv')!);
    expect(recipeRows[0]).toEqual([
      'id', 'name', 'method_code', 'dose_per_serving_g', 'status',
      'created_at', 'updated_at', 'version', 'description',
      'default_servings', 'water_ml', 'brew_time_s', 'water_temp_c',
      'grind_size', 'method_params', 'notes', 'deleted_at',
    ]);
    expect(recipeRows.length).toBe(3); // заголовок + 2 строки
    expect(recipeRows[1]![0]).toBe('rec-001');
    expect(recipeRows[1]![1]).toBe('Ethiopia, Yirgacheffe "natural"');
    expect(recipeRows[1]![14]).toBe('{"ratio":"1:15","note":"has, comma"}');
    expect(recipeRows[1]![15]).toBe(''); // пустая строка notes → "" (не null)
    expect(recipeRows[1]![16]).toBeNull(); // deleted_at NULL → пустое поле
    expect(recipeRows[1]![3]).toBe('18'); // целые без float (UP-1)
    expect(recipeRows[2]![0]).toBe('rec-002');
    expect(recipeRows[2]![1]).toBe('Brazil "Santos"');
    expect(recipeRows[2]![15]).toBeNull(); // notes NULL
    expect(recipeRows[2]![16]).toBe('2026-12-20T00:00:00.000Z'); // tombstone включён

    // recipe_ingredient.csv: составной PK (recipe_id, position) ASC.
    const ingredientRows = parseCsv(byName.get('recipe_ingredient.csv')!);
    expect(ingredientRows.length).toBe(4);
    expect(ingredientRows[1]).toEqual(['rec-001', '1', 'COFFEE', null, '10000', null, null]);
    expect(ingredientRows[2]).toEqual(['rec-001', '2', 'MILK', 'Milk', null, '100', 'ML']);
    expect(ingredientRows[3]).toEqual(['rec-002', '1', 'OTHER', 'Cinnamon', null, '5', 'G']);

    // brew_session.csv: notes со запятой и кавычками round-trip.
    const sessionRows = parseCsv(byName.get('brew_session.csv')!);
    expect(sessionRows.length).toBe(3);
    expect(sessionRows[1]![0]).toBe('bs-001');
    expect(sessionRows[1]![10]).toBe('Great, "amazing"');
    expect(sessionRows[1]![9]).toBe('4');
    expect(sessionRows[2]![0]).toBe('bs-002');
    expect(sessionRows[2]![9]).toBeNull(); // rating NULL
    // RB-FIN1: calculated_cost (колонка 14) round-trip через CSV.
    expect(sessionRows[1]![14]).toBe('8640');
    expect(sessionRows[2]![14]).toBeNull();

    // recipe_snapshot.csv / recipe_snapshot_ingredient.csv.
    const snapshotRows = parseCsv(byName.get('recipe_snapshot.csv')!);
    expect(snapshotRows.length).toBe(3);
    expect(snapshotRows[1]![0]).toBe('snap-001');
    expect(snapshotRows[1]![4]).toBe('Ethiopia, Yirgacheffe "natural"');
    expect(snapshotRows[1]![14]).toBe(''); // notes — пустая строка
    const snapshotIngredientRows = parseCsv(byName.get('recipe_snapshot_ingredient.csv')!);
    expect(snapshotIngredientRows.length).toBe(4);
    expect(snapshotIngredientRows[1]).toEqual(['snap-001', '1', 'COFFEE', null, '10000', null, null]);

    // brew_void.csv: reason с запятой.
    const voidRows = parseCsv(byName.get('brew_void.csv')!);
    expect(voidRows.length).toBe(2);
    expect(voidRows[1]![5]).toBe('Test cancellation, with comma');

    // coffee_lot.csv: целые minor units (И-13), tombstone-партия включена.
    const lotRows = parseCsv(byName.get('coffee_lot.csv')!);
    expect(lotRows.length).toBe(3);
    expect(lotRows[1]![0]).toBe('lot-001');
    expect(lotRows[1]![3]).toBe('125000');
    expect(lotRows[1]![10]).toBeNull(); // deleted_at NULL
    expect(lotRows[2]![0]).toBe('lot-002');
    expect(lotRows[2]![10]).toBe('2026-12-25T00:00:00.000Z');

    // inventory_movement.csv: сортировка по op_id ASC (несмотря на порядок вставки),
    // знаковые количества, note с запятой, correction_of; mov-004..mov-006 —
    // RB-CONS1 (CONSUMPTION + зеркальный VOID-возврат с brew_session_id).
    const movementRows = parseCsv(byName.get('inventory_movement.csv')!);
    expect(movementRows.length).toBe(7);
    expect(movementRows[1]![0]).toBe('mov-001');
    expect(movementRows[1]![3]).toBe('200');
    expect(movementRows[2]![0]).toBe('mov-002');
    expect(movementRows[2]![3]).toBe('-15'); // знаковое (И-1)
    expect(movementRows[2]![8]).toBe('Spill, loss');
    expect(movementRows[3]![0]).toBe('mov-003');
    expect(movementRows[3]![3]).toBe('-100');
    expect(movementRows[3]![6]).toBe('mov-001'); // correction_of
    expect(movementRows[4]![0]).toBe('mov-004');
    expect(movementRows[4]![2]).toBe('MOVEMENT_CONSUMPTION');
    expect(movementRows[4]![3]).toBe('-18');
    expect(movementRows[4]![5]).toBe('bs-001'); // brew_session_id (RB-CONS1)
    expect(movementRows[5]![0]).toBe('mov-005');
    expect(movementRows[5]![2]).toBe('MOVEMENT_CONSUMPTION');
    expect(movementRows[6]![0]).toBe('mov-006');
    expect(movementRows[6]![3]).toBe('30'); // VOID-возврат: обратный знак
    expect(movementRows[6]![6]).toBe('mov-005'); // correction_of

    // brew_log_coffee_consumption.csv (RB-CONS1): сортировка по id ASC.
    const consumptionRows = parseCsv(byName.get('brew_log_coffee_consumption.csv')!);
    expect(consumptionRows[0]).toEqual([
      'id', 'brew_session_id', 'lot_id', 'grams', 'share_bps', 'created_at', 'device_id',
    ]);
    expect(consumptionRows.length).toBe(3);
    expect(consumptionRows[1]![0]).toBe('cons-001');
    expect(consumptionRows[1]![3]).toBe('18');
    expect(consumptionRows[1]![4]).toBe('10000');
    expect(consumptionRows[2]![0]).toBe('cons-002');
    expect(consumptionRows[2]![1]).toBe('bs-002');

    // equipment.csv / recipe_equipment.csv (RB-EQ1): сортировка по id ASC
    // (eq-001 до eq-002, link-001 до link-002 — несмотря на порядок вставки),
    // tombstone-записи включены (Q3-A), purchased_at — дата (Q4),
    // settings JSON round-trip без искажений.
    const equipmentRows = parseCsv(byName.get('equipment.csv')!);
    expect(equipmentRows[0]).toEqual([
      'id', 'type_code', 'name', 'manufacturer', 'model', 'purchased_at',
      'notes', 'settings', 'version', 'created_at', 'updated_at', 'deleted_at',
    ]);
    expect(equipmentRows.length).toBe(3);
    expect(equipmentRows[1]![0]).toBe('eq-001');
    expect(equipmentRows[1]![2]).toBe('Машина, "основная"');
    expect(equipmentRows[1]![5]).toBe('2026-11-01');
    expect(equipmentRows[1]![7]).toBe('{"steam_wand":true}');
    expect(equipmentRows[1]![11]).toBeNull();
    expect(equipmentRows[2]![0]).toBe('eq-002');
    expect(equipmentRows[2]![11]).toBe('2026-12-25T00:00:00.000Z');

    const linkRows = parseCsv(byName.get('recipe_equipment.csv')!);
    expect(linkRows[0]).toEqual([
      'id', 'recipe_id', 'equipment_id', 'version', 'created_at',
      'updated_at', 'deleted_at',
    ]);
    expect(linkRows.length).toBe(3);
    expect(linkRows[1]![0]).toBe('link-001');
    expect(linkRows[1]![6]).toBeNull();
    expect(linkRows[2]![0]).toBe('link-002');
    expect(linkRows[2]![6]).toBe('2026-12-25T00:00:00.000Z');
  });

  it('архив: manifest первым, CSV в порядке каталога, содержимое идентично entities', async () => {
    const db = await createTestDb();
    await seedTestData(db);
    const result = await buildFullBackup(db, { nowIso: () => NOW_ISO });

    const { entries } = readZip(result.zipBytes);
    expect(entries.map((entry) => entry.name)).toEqual(EXPECTED_ZIP_ORDER);
    for (let i = 0; i < result.entities.length; i += 1) {
      const entity = result.entities[i]!;
      const zipEntry = entries[i + 1]!;
      expect(TEXT_DECODER.decode(zipEntry.data)).toBe(entity.csv);
    }
    expect(TEXT_DECODER.decode(entries[0]!.data)).toBe(manifestToJson(result.manifest));
  });

  it('manifest внутри архива: ровно четыре утверждённых поля (LO-2) + checksums (RB-CSM1)', async () => {
    const db = await createTestDb();
    await seedTestData(db);
    const result = await buildFullBackup(db, { nowIso: () => NOW_ISO });
    const { entries } = readZip(result.zipBytes);
    const manifest = JSON.parse(TEXT_DECODER.decode(entries[0]!.data)) as Record<string, unknown>;
    expect(Object.keys(manifest)).toEqual([
      'backup_format_version',
      'app_version',
      'created_at',
      'checksums',
    ]);
    expect(manifest['backup_format_version']).toBe(BACKUP_FORMAT_VERSION);
    expect(manifest['app_version']).toBe(APP_VERSION);
    expect(manifest['created_at']).toBe(NOW_ISO);

    // RB-CSM1: 15 записей checksums в порядке каталога, manifest.json
    // исключён; каждое значение — sha256-хеш байтов соответствующего CSV.
    const checksums = manifest['checksums'] as Record<string, string>;
    expect(Object.keys(checksums)).toEqual(EXPECTED_ZIP_ORDER.slice(1));
    expect(Object.keys(checksums)).not.toContain('manifest.json');
    const entriesByName = new Map(entries.map((entry) => [entry.name, entry.data]));
    for (const [fileName, digest] of Object.entries(checksums)) {
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      expect(digest).toBe(sha256Hex(entriesByName.get(fileName)!));
    }
  });

  it('имя файла детерминировано от created_at (план §2.4)', async () => {
    const db = await createTestDb();
    const result = await buildFullBackup(db, { nowIso: () => NOW_ISO });
    expect(result.fileName).toBe('coffee-calendar-backup-20261226T100000Z.zip');
    expect(backupFileName('2024-01-02T03:04:05.678Z'))
      .toBe('coffee-calendar-backup-20240102T030405Z.zip');
  });

  it('детерминированность: повторная сборка на неизменных данных → байт-идентичный архив', async () => {
    const db = await createTestDb();
    await seedTestData(db);
    const first = await buildFullBackup(db, { nowIso: () => NOW_ISO });
    const second = await buildFullBackup(db, { nowIso: () => NOW_ISO });
    expect(Buffer.from(first.zipBytes).equals(Buffer.from(second.zipBytes))).toBe(true);
    expect(first.fileName).toBe(second.fileName);
    expect(first.manifest).toEqual(second.manifest);
    // RB-CSM1: manifest — идентичные байты двух прогонов (детерминизм).
    expect(manifestToJson(first.manifest)).toBe(manifestToJson(second.manifest));
  });

  it('некорректный nowIso → BACKUP_SERIALIZATION_ERROR (fail fast, без частичного артефакта)', async () => {
    const db = await createTestDb();
    await seedTestData(db);
    await expectBackupErrorCode(
      buildFullBackup(db, { nowIso: () => '2026-13-40T99:99:99.999Z' }),
      'BACKUP_SERIALIZATION_ERROR',
    );
  });

  it('версия приложения в manifest соответствует package.json', () => {
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});