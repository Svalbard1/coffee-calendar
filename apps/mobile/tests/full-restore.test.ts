/**
 * Full Restore (RB-BK2, план §§3–4, LO-6): полный цикл через реальный
 * SQLite (node:sqlite — подход проекта; НЕ проверка native SQLCipher):
 * - round-trip: buildFullBackup -> restoreFullBackup -> идентичное
 *   состояние всех 15 таблиц (включая кейсы кавычкования, NULL vs '',
 *   tombstone-записи, знаковые количества, составной PK,
 *   brew_log_coffee_consumption, maintenance_rule/event/void);
 * - идемпотентность повторного восстановления;
 * - паритет 14 DELETE-триггеров после восстановления + защита
 *   физического удаления сохраняется;
 * - недоверенный архив (CRC, отсутствующий CSV, версия формата,
 *   расхождение checksums, float в integer-колонке, FK-сирота) ->
 *   ошибка + активная БД нетронута (LO-6: атомарность via ROLLBACK);
 * - полная замена: пустой архив очищает активные данные.
 */
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import { buildZip } from '../src/backup/zip-writer';
import { RestoreError } from '../src/backup/errors';
import { APP_VERSION } from '../src/backup/app-version';
import { buildFullBackup } from '../src/backup/full-backup';
import { restoreFullBackup } from '../src/backup/full-restore';
import { sha256Hex } from '../src/backup/sha256';
import { RESTORE_DELETE_TRIGGER_NAMES, RESTORE_ENTITIES } from '../src/backup/restore-types';
import { serializeCsv } from '../src/backup/csv-serializer';
import { readZip } from './test-utils/zip-reader';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';

const NOW_ISO = '2026-12-26T10:00:00.000Z';
const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440000';
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

const ALL_TABLES = [
  'recipe',
  'recipe_ingredient',
  'brew_session',
  'recipe_snapshot',
  'recipe_snapshot_ingredient',
  'brew_void',
  'coffee_lot',
  'inventory_movement',
  'equipment',
  'recipe_equipment',
  'brew_session_equipment',
  'brew_log_coffee_consumption',
  'maintenance_rule',
  'maintenance_event',
  'maintenance_void',
] as const;

const EXPECTED_COUNTS: Record<string, number> = {
  recipe: 2,
  recipe_ingredient: 3,
  brew_session: 2,
  recipe_snapshot: 2,
  recipe_snapshot_ingredient: 3,
  brew_void: 1,
  coffee_lot: 2,
  inventory_movement: 6,
  equipment: 2,
  recipe_equipment: 2,
  brew_session_equipment: 2,
  brew_log_coffee_consumption: 2,
  maintenance_rule: 2,
  maintenance_event: 2,
  maintenance_void: 1,
};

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
 * Сид данных — копия сида full-backup.test.ts (RB-BK1 + RB-EQ1): по строке
 * на таблицу + кейсы кавычкования, NULL vs '', tombstone, знаки, составной PK.
 */
async function seedTestData(db: CoffeeCalendarDatabase): Promise<void> {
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
  await db.run(
    'INSERT INTO brew_void (op_id, correction_of, brew_session_id, occurred_at,'
      + ' device_id, reason) VALUES (?,?,?,?,?,?)',
    [
      'void-001', 'op-bs-002', 'bs-002', '2026-12-23T10:00:00.000Z', DEVICE_ID,
      'Test cancellation, with comma',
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

  // 8b. brew_log_coffee_consumption (RB-CONS1): round-trip журнал
  //    потребления + CONSUMPTION-движения + зеркальный VOID-возврат.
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

  // 11. brew_session_equipment (RB-EQ3): bse-002 ссылается на tombstone
  //     equipment eq-002 (связь сохраняется, бейдж «Удалено»); bse-001 —
  //     активная пара. settings_snapshot — JSON / NULL. Порядок по id ASC.
  await db.run(
    'INSERT INTO brew_session_equipment (id, brew_session_id, equipment_id,'
      + ' settings_snapshot, created_at, device_id) VALUES (?,?,?,?,?,?)',
    [
      'bse-002', 'bs-002', 'eq-002', null,
      '2026-12-21T08:00:00.000Z', DEVICE_ID,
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

  // 12. maintenance (RB-MNT1): mrule-002 привязан к tombstone equipment
  //     eq-002 (EQ-15: связь сохраняется); mrule-001 — активное правило.
  //     События: mev-002 с кавычками/запятыми в notes (кейс CSV),
  //     отмена mvoid-001 — зеркало (B-8). Порядок по id ASC.
  await db.run(
    'INSERT INTO maintenance_rule (id, equipment_id, rule_type, interval_days,'
      + ' created_at, updated_at, deleted_at) VALUES (?,?,?,?,?,?,?)',
    [
      'mrule-002', 'eq-002', 'interval_days', 60,
      '2026-12-05T00:00:00.000Z', '2026-12-25T00:00:00.000Z',
      '2026-12-25T00:00:00.000Z',
    ],
  );
  await db.run(
    'INSERT INTO maintenance_rule (id, equipment_id, rule_type, interval_days,'
      + ' created_at, updated_at, deleted_at) VALUES (?,?,?,?,?,?,?)',
    [
      'mrule-001', 'eq-001', 'interval_days', 30,
      '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', null,
    ],
  );
  await db.run(
    'INSERT INTO maintenance_event (id, maintenance_rule_id, equipment_id,'
      + ' performed_at, notes, created_at) VALUES (?,?,?,?,?,?)',
    [
      'mev-002', 'mrule-001', 'eq-001', '2026-12-21T08:00:00.000Z',
      'Замена, "фильтр"', '2026-12-21T08:00:00.000Z',
    ],
  );
  await db.run(
    'INSERT INTO maintenance_event (id, maintenance_rule_id, equipment_id,'
      + ' performed_at, notes, created_at) VALUES (?,?,?,?,?,?)',
    [
      'mev-001', 'mrule-001', 'eq-001', '2026-12-01T09:00:00.000Z',
      null, '2026-12-01T09:00:00.000Z',
    ],
  );
  await db.run(
    'INSERT INTO maintenance_void (op_id, correction_of, maintenance_event_id,'
      + ' occurred_at, device_id, reason) VALUES (?,?,?,?,?,?)',
    [
      'mvoid-001', 'mev-002', 'mev-002', '2026-12-23T10:00:00.000Z',
      DEVICE_ID, 'Ошибка ввода, повтор',
    ],
  );
}

/** Снимок таблицы: JSON строк, отсортированный (порядок не важен). */
async function tableSnapshot(db: CoffeeCalendarDatabase, table: string): Promise<string[]> {
  const rows = await db.getAll<Record<string, unknown>>(`SELECT * FROM ${table}`);
  return rows.map((row) => JSON.stringify(row)).sort();
}

async function dbSnapshot(db: CoffeeCalendarDatabase): Promise<Record<string, string[]>> {
  const snapshot: Record<string, string[]> = {};
  for (const table of ALL_TABLES) {
    snapshot[table] = await tableSnapshot(db, table);
  }
  return snapshot;
}

async function expectRestoreErrorCode(
  promise: Promise<unknown>,
  code: string,
): Promise<void> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(RestoreError);
  expect((error as RestoreError).code).toBe(code);
}

/** Пересобирает архив с мутированными записями (null — удалить запись). */
async function rebuildArchiveWithMutation(
  zipBytes: Uint8Array,
  mutate: (fileName: string, text: string) => string | null,
): Promise<Uint8Array> {
  const { entries } = readZip(zipBytes);
  const newEntries: { name: string; bytes: Uint8Array }[] = [];
  for (const entry of entries) {
    const replacement = mutate(entry.name, DECODER.decode(entry.data));
    if (replacement === null) {
      continue;
    }
    newEntries.push({ name: entry.name, bytes: ENCODER.encode(replacement) });
  }
  return buildZip(newEntries);
}

/**
 * Пересобирает архив с мутацией CSV И обновляет checksum изменённого
 * артефакта в manifest (RB-CSM1): тесты уровня parse/apply (float, FK,
 * дубликаты PK) должны достигать своей целевой ошибки, а не быть
 * отклонёнными на этапе сверки контрольных сумм.
 */
async function rebuildArchiveWithChecksumUpdate(
  zipBytes: Uint8Array,
  mutate: (fileName: string, text: string) => string | null,
): Promise<Uint8Array> {
  const { entries } = readZip(zipBytes);
  const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')!;
  const manifest = JSON.parse(DECODER.decode(manifestEntry.data)) as {
    checksums: Record<string, string>;
  };
  const newEntries: { name: string; bytes: Uint8Array }[] = [];
  for (const entry of entries) {
    if (entry.name === 'manifest.json') {
      continue;
    }
    const replacement = mutate(entry.name, DECODER.decode(entry.data));
    if (replacement === null) {
      continue;
    }
    const bytes = ENCODER.encode(replacement);
    if (Object.hasOwn(manifest.checksums, entry.name)) {
      manifest.checksums[entry.name] = sha256Hex(bytes);
    }
    newEntries.push({ name: entry.name, bytes });
  }
  return buildZip([
    { name: 'manifest.json', bytes: ENCODER.encode(JSON.stringify(manifest)) },
    ...newEntries,
  ]);
}

describe('restoreFullBackup: round-trip Full Backup -> Full Restore', () => {
  it('состояние всех 15 таблиц идентично после восстановления', async () => {
    const sourceDb = await createTestDb('full-restore-source.db');
    await seedTestData(sourceDb);
    const backup = await buildFullBackup(sourceDb, { nowIso: () => NOW_ISO });

    const targetDb = await createTestDb('full-restore-target.db');
    const result = await restoreFullBackup(targetDb, backup.zipBytes);

    const sourceSnapshot = await dbSnapshot(sourceDb);
    const targetSnapshot = await dbSnapshot(targetDb);
    expect(targetSnapshot).toEqual(sourceSnapshot);

    expect(result.restoredCounts).toEqual(EXPECTED_COUNTS);
    // RB-CSM1: manifest v7 — ровно 4 утверждённых поля, checksums =
    // sha256 байтов каждого CSV (manifest.json исключён).
    expect(result.manifest).toEqual({
      backup_format_version: 7,
      app_version: APP_VERSION,
      created_at: NOW_ISO,
      checksums: Object.fromEntries(
        backup.entities.map((entity) => [
          entity.fileName,
          sha256Hex(ENCODER.encode(entity.csv)),
        ]),
      ),
    });
  });

  it('идемпотентность: повторное восстановление того же архива -> то же состояние', async () => {
    const sourceDb = await createTestDb('full-restore-idem-source.db');
    await seedTestData(sourceDb);
    const backup = await buildFullBackup(sourceDb, { nowIso: () => NOW_ISO });

    const targetDb = await createTestDb('full-restore-idem-target.db');
    await restoreFullBackup(targetDb, backup.zipBytes);
    const first = await dbSnapshot(targetDb);
    await restoreFullBackup(targetDb, backup.zipBytes);
    const second = await dbSnapshot(targetDb);
    expect(second).toEqual(first);
  });

  it('восстановление в пустую БД: все таблицы пусты, ошибок нет', async () => {
    const sourceDb = await createTestDb('full-restore-empty-source.db');
    const backup = await buildFullBackup(sourceDb, { nowIso: () => NOW_ISO });

    const targetDb = await createTestDb('full-restore-empty-target.db');
    const result = await restoreFullBackup(targetDb, backup.zipBytes);
    for (const table of ALL_TABLES) {
      expect(result.restoredCounts[table]).toBe(0);
      expect(await tableSnapshot(targetDb, table)).toEqual([]);
    }
  });
});

describe('restoreFullBackup: DELETE-триггеры (LO-6 управление триггерами)', () => {
  it('после восстановления все 14 триггеров на месте (паритет sqlite_master)', async () => {
    const sourceDb = await createTestDb('full-restore-trg-source.db');
    await seedTestData(sourceDb);
    const backup = await buildFullBackup(sourceDb, { nowIso: () => NOW_ISO });

    const targetDb = await createTestDb('full-restore-trg-target.db');
    await restoreFullBackup(targetDb, backup.zipBytes);

    const triggers = await targetDb.getAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name",
    );
    expect(triggers.map((trigger) => trigger.name)).toEqual(
      [...RESTORE_DELETE_TRIGGER_NAMES].sort(),
    );
  });

  it('защита физического удаления сохраняется после восстановления', async () => {
    const sourceDb = await createTestDb('full-restore-protect-source.db');
    await seedTestData(sourceDb);
    const backup = await buildFullBackup(sourceDb, { nowIso: () => NOW_ISO });

    const targetDb = await createTestDb('full-restore-protect-target.db');
    await restoreFullBackup(targetDb, backup.zipBytes);

    await expect(
      targetDb.run("DELETE FROM recipe WHERE id = 'rec-001'"),
    ).rejects.toThrow();
    // Tombstone (UPDATE deleted_at) по-прежнему разрешён.
    await targetDb.run(
      "UPDATE recipe SET deleted_at = '2026-12-26T10:00:00.000Z' WHERE id = 'rec-001'",
    );
    // RB-CONS1: append-only защита журнала потребления восстановлена.
    await expect(
      targetDb.run("DELETE FROM brew_log_coffee_consumption WHERE id = 'cons-001'"),
    ).rejects.toThrow();
  });
});

describe('restoreFullBackup: полная замена активных данных (LO-6)', () => {
  it('пустой архив (только заголовки) очищает сидированную БД', async () => {
    const targetDb = await createTestDb('full-restore-clear-target.db');
    await seedTestData(targetDb);

    const emptyEntries = RESTORE_ENTITIES.map((spec) => ({
      name: spec.csvFile,
      bytes: ENCODER.encode(
        serializeCsv(spec.columns.map((column) => column.name), []),
      ),
    }));
    // RB-CSM1: checksums обязателен и должен совпадать с байтами
    // header-only CSV (верификация проходит до применения).
    const checksums: Record<string, string> = {};
    for (const entry of emptyEntries) {
      checksums[entry.name] = sha256Hex(entry.bytes);
    }
    const manifest = JSON.stringify({
      backup_format_version: 7,
      app_version: APP_VERSION,
      created_at: NOW_ISO,
      checksums,
    });
    const emptyArchive = buildZip([
      { name: 'manifest.json', bytes: ENCODER.encode(manifest) },
      ...emptyEntries,
    ]);

    const result = await restoreFullBackup(targetDb, emptyArchive);
    for (const table of ALL_TABLES) {
      expect(result.restoredCounts[table]).toBe(0);
      expect(await tableSnapshot(targetDb, table)).toEqual([]);
    }
  });
});

describe('restoreFullBackup: недоверенный архив (активная БД нетронута)', () => {
  async function seededTarget(): Promise<CoffeeCalendarDatabase> {
    const db = await createTestDb('full-restore-bad-target.db');
    await seedTestData(db);
    return db;
  }

  async function sourceBackup(): Promise<Uint8Array> {
    const sourceDb = await createTestDb('full-restore-bad-source.db');
    await seedTestData(sourceDb);
    const backup = await buildFullBackup(sourceDb, { nowIso: () => NOW_ISO });
    return backup.zipBytes;
  }

  it('повреждённое тело записи (CRC) -> RESTORE_ARCHIVE_ERROR, БД нетронута', async () => {
    const zipBytes = await sourceBackup();
    const { entries } = readZip(zipBytes);
    const recipeEntry = entries.find((entry) => entry.name === 'recipe.csv')!;
    const dataStart = recipeEntry.localHeaderOffset + 30
      + recipeEntry.name.length + 0; // extra field отсутствует
    const corrupted = Uint8Array.from(zipBytes);
    corrupted[dataStart] = corrupted[dataStart]! ^ 0xff;

    const targetDb = await seededTarget();
    const before = await dbSnapshot(targetDb);
    await expectRestoreErrorCode(
      restoreFullBackup(targetDb, corrupted),
      'RESTORE_ARCHIVE_ERROR',
    );
    expect(await dbSnapshot(targetDb)).toEqual(before);
  });

  it('отсутствующий recipe.csv -> RESTORE_CSV_ERROR, БД нетронута', async () => {
    const zipBytes = await sourceBackup();
    const withoutRecipe = await rebuildArchiveWithMutation(zipBytes, (fileName) =>
      fileName === 'recipe.csv' ? null : DECODER.decode(
        readZip(zipBytes).entries.find((entry) => entry.name === fileName)!.data,
      ),
    );

    const targetDb = await seededTarget();
    const before = await dbSnapshot(targetDb);
    await expectRestoreErrorCode(
      restoreFullBackup(targetDb, withoutRecipe),
      'RESTORE_CSV_ERROR',
    );
    expect(await dbSnapshot(targetDb)).toEqual(before);
  });

  it('backup_format_version != 7 -> RESTORE_MANIFEST_ERROR, БД нетронута', async () => {
    const zipBytes = await sourceBackup();
    const bumped = await rebuildArchiveWithMutation(zipBytes, (fileName, text) => {
      if (fileName !== 'manifest.json') {
        return text;
      }
      const manifest = JSON.parse(text) as Record<string, unknown>;
      return JSON.stringify({ ...manifest, backup_format_version: 2 });
    });

    const targetDb = await seededTarget();
    const before = await dbSnapshot(targetDb);
    await expectRestoreErrorCode(
      restoreFullBackup(targetDb, bumped),
      'RESTORE_MANIFEST_ERROR',
    );
    expect(await dbSnapshot(targetDb)).toEqual(before);
  });

  it('подмена байта CSV без обновления checksum -> RESTORE_CHECKSUM_ERROR, БД нетронута', async () => {
    const zipBytes = await sourceBackup();
    // Мутация тела CSV без пересчёта checksum в manifest: верификация
    // (RB-CSM1) должна отклонить архив ДО парсинга и до любой мутации.
    const tampered = await rebuildArchiveWithMutation(zipBytes, (fileName, text) =>
      fileName === 'recipe.csv' ? text.replace('V60,18,', 'V60,19,') : text,
    );

    const targetDb = await seededTarget();
    const before = await dbSnapshot(targetDb);
    const error = await restoreFullBackup(targetDb, tampered).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RestoreError);
    expect((error as RestoreError).code).toBe('RESTORE_CHECKSUM_ERROR');
    expect((error as RestoreError).message).toContain('recipe.csv');
    expect(await dbSnapshot(targetDb)).toEqual(before);
  });

  it('float в integer-колонке -> RESTORE_INVALID_ROW, БД нетронута', async () => {
    const zipBytes = await sourceBackup();
    const floatDose = await rebuildArchiveWithChecksumUpdate(zipBytes, (fileName, text) =>
      fileName === 'recipe.csv' ? text.replace('V60,18,', 'V60,1.5,') : text,
    );

    const targetDb = await seededTarget();
    const before = await dbSnapshot(targetDb);
    await expectRestoreErrorCode(
      restoreFullBackup(targetDb, floatDose),
      'RESTORE_INVALID_ROW',
    );
    expect(await dbSnapshot(targetDb)).toEqual(before);
  });

  it('FK-сирота (recipe_ingredient -> ghost recipe) -> RESTORE_RELATION_ERROR, БД нетронута', async () => {
    const zipBytes = await sourceBackup();
    const orphan = await rebuildArchiveWithChecksumUpdate(zipBytes, (fileName, text) =>
      fileName === 'recipe_ingredient.csv' ? text.replaceAll('rec-001', 'ghost') : text,
    );

    const targetDb = await seededTarget();
    const before = await dbSnapshot(targetDb);
    await expectRestoreErrorCode(
      restoreFullBackup(targetDb, orphan),
      'RESTORE_RELATION_ERROR',
    );
    expect(await dbSnapshot(targetDb)).toEqual(before);
  });

  it('дубликат PRIMARY KEY в архиве -> RESTORE_INVALID_ROW, БД нетронута', async () => {
    const zipBytes = await sourceBackup();
    const duplicated = await rebuildArchiveWithChecksumUpdate(zipBytes, (fileName, text) => {
      if (fileName !== 'recipe.csv') {
        return text;
      }
      // Удваиваем строку rec-001 (тот же id — дубликат PK).
      const lines = text.trimEnd().split('\r\n');
      const recRow = lines.find((line) => line.startsWith('rec-001,'));
      lines.push(recRow!);
      return lines.join('\r\n') + '\r\n';
    });

    const targetDb = await seededTarget();
    const before = await dbSnapshot(targetDb);
    await expectRestoreErrorCode(
      restoreFullBackup(targetDb, duplicated),
      'RESTORE_INVALID_ROW',
    );
    expect(await dbSnapshot(targetDb)).toEqual(before);
  });
});