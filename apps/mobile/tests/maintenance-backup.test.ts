/**
 * Тесты backup-слоя под Maintenance (RB-MNT1, бриф §8–9.5): формат 6
 * (BACKUP_FORMAT_VERSION), каталог 15 сущностей ( BACKUP_ENTITIES и
 * RESTORE_ENTITIES содержат maintenance_rule/event/void), round-trip
 * maintenance-данных (tombstone-правило, кавычки/запятые в notes,
 * void-зеркало) через реальный SQLite, строгий отказ архивам формата
 * ≠ 6 (RESTORE_MANIFEST_ERROR), delete-order restore (children
 * maintenance удаляются раньше родителей coffee_lot/equipment).
 */
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import { buildZip } from '../src/backup/zip-writer';
import { RestoreError } from '../src/backup/errors';
import { BACKUP_FORMAT_VERSION } from '../src/backup/backup-manifest';
import { BACKUP_ENTITIES } from '../src/backup/entity-export';
import { buildFullBackup } from '../src/backup/full-backup';
import { restoreFullBackup } from '../src/backup/full-restore';
import { RESTORE_DELETE_ORDER, RESTORE_ENTITIES } from '../src/backup/restore-types';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';
import { readZip } from './test-utils/zip-reader';

const NOW_ISO = '2026-12-26T10:00:00.000Z';
const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440000';
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

const MAINTENANCE_TABLES = ['maintenance_rule', 'maintenance_event', 'maintenance_void'] as const;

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

/** Снимок таблицы: JSON строк, отсортированный (порядок не важен). */
async function tableSnapshot(
  db: CoffeeCalendarDatabase,
  table: string,
): Promise<string[]> {
  const rows = await db.getAll<Record<string, unknown>>(`SELECT * FROM ${table}`);
  return rows.map((row) => JSON.stringify(row)).sort();
}

async function maintenanceSnapshot(
  db: CoffeeCalendarDatabase,
): Promise<Record<string, string[]>> {
  const snapshot: Record<string, string[]> = {};
  for (const table of MAINTENANCE_TABLES) {
    snapshot[table] = await tableSnapshot(db, table);
  }
  return snapshot;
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

/** Seed maintenance-данных: equipment (одно tombstone), 2 правила,
 * 2 события (одно с кавычками/запятыми в notes), 1 void-зеркало. */
async function seedMaintenanceData(db: CoffeeCalendarDatabase): Promise<void> {
  await db.run(
    'INSERT INTO equipment (id, type_code, name, version, created_at, updated_at)'
      + ' VALUES (?,?,?,?,?,?)',
    ['eq-mnt-001', 'coffee_machine', 'Кофемашина A', 1, NOW_ISO, NOW_ISO],
  );
  await db.run(
    'INSERT INTO equipment (id, type_code, name, version, created_at, updated_at, deleted_at)'
      + ' VALUES (?,?,?,?,?,?,?)',
    ['eq-mnt-002', 'grinder', 'Томбстоун-гриндер', 1, NOW_ISO, NOW_ISO, NOW_ISO],
  );
  // Активное правило и правило tombstone-equipment (EQ-15: связь сохраняется).
  await db.run(
    'INSERT INTO maintenance_rule (id, equipment_id, rule_type, interval_days,'
      + ' created_at, updated_at) VALUES (?,?,?,?,?,?)',
    ['mrule-mnt-001', 'eq-mnt-001', 'interval_days', 30, NOW_ISO, NOW_ISO],
  );
  await db.run(
    'INSERT INTO maintenance_rule (id, equipment_id, rule_type, interval_days,'
      + ' created_at, updated_at) VALUES (?,?,?,?,?,?)',
    ['mrule-mnt-002', 'eq-mnt-002', 'interval_days', 90, NOW_ISO, NOW_ISO],
  );
  await db.run(
    'INSERT INTO maintenance_event (id, maintenance_rule_id, equipment_id,'
      + ' performed_at, notes, created_at) VALUES (?,?,?,?,?,?)',
    ['mev-mnt-001', 'mrule-mnt-001', 'eq-mnt-001', '2026-12-20T10:00:00.000Z',
     'Чистка группы', NOW_ISO],
  );
  await db.run(
    'INSERT INTO maintenance_event (id, maintenance_rule_id, equipment_id,'
      + ' performed_at, notes, created_at) VALUES (?,?,?,?,?,?)',
    ['mev-mnt-002', 'mrule-mnt-002', 'eq-mnt-002', '2026-12-22T10:00:00.000Z',
     'Заметка с "кавычками", запятой и ;', NOW_ISO],
  );
  await db.run(
    'INSERT INTO maintenance_void (op_id, correction_of, maintenance_event_id,'
      + ' occurred_at, device_id, reason) VALUES (?,?,?,?,?,?)',
    ['mvoid-mnt-001', 'mev-mnt-002', 'mev-mnt-002', '2026-12-23T10:00:00.000Z',
     DEVICE_ID, 'Ошибка ввода, повтор'],
  );
}

describe('backup-каталог: формат 7 и 15 сущностей', () => {
  it('BACKUP_FORMAT_VERSION = 7 (RB-CSM1: checksums обязательны)', () => {
    expect(BACKUP_FORMAT_VERSION).toBe(7);
  });

  it('BACKUP_ENTITIES: 15 сущностей, включая три maintenance', () => {
    const names = BACKUP_ENTITIES.map((entity) => entity.tableName);
    expect(names.length).toBe(15);
    for (const table of MAINTENANCE_TABLES) {
      expect(names).toContain(table);
    }
  });

  it('RESTORE_ENTITIES: 15 сущностей, включая три maintenance', () => {
    const names = RESTORE_ENTITIES.map((entity) => entity.table);
    expect(names.length).toBe(15);
    for (const table of MAINTENANCE_TABLES) {
      expect(names).toContain(table);
    }
  });

  it('delete-order: дети maintenance удаляются раньше родителей', () => {
    const order = RESTORE_DELETE_ORDER;
    const idxVoid = order.indexOf('maintenance_void');
    const idxEvent = order.indexOf('maintenance_event');
    const idxRule = order.indexOf('maintenance_rule');
    const idxLot = order.indexOf('coffee_lot');
    const idxEquipment = order.indexOf('equipment');
    expect(idxVoid).toBeGreaterThanOrEqual(0);
    expect(idxEvent).toBeGreaterThanOrEqual(0);
    expect(idxRule).toBeGreaterThanOrEqual(0);
    // void → event → rule → coffee_lot → equipment (дети раньше родителей).
    expect(idxVoid).toBeLessThan(idxEvent);
    expect(idxEvent).toBeLessThan(idxRule);
    expect(idxRule).toBeLessThan(idxLot);
    expect(idxLot).toBeLessThan(idxEquipment);
  });
});

describe('maintenance backup round-trip', () => {
  it('round-trip: состояние трёх maintenance-таблиц идентично', async () => {
    const sourceDb = await createTestDb('maintenance-backup-source.db');
    await seedMaintenanceData(sourceDb);

    const backup = await buildFullBackup(sourceDb, { nowIso: () => NOW_ISO });
    expect(backup.manifest.backup_format_version).toBe(7);

    const targetDb = await createTestDb('maintenance-backup-target.db');
    const result = await restoreFullBackup(targetDb, backup.zipBytes);

    const sourceSnapshot = await maintenanceSnapshot(sourceDb);
    const targetSnapshot = await maintenanceSnapshot(targetDb);
    expect(targetSnapshot).toEqual(sourceSnapshot);
    expect(result.restoredCounts['maintenance_rule']).toBe(2);
    expect(result.restoredCounts['maintenance_event']).toBe(2);
    expect(result.restoredCounts['maintenance_void']).toBe(1);
  });

  it('CSV maintenance-сущностей байт-идентичны после round-trip', async () => {
    const sourceDb = await createTestDb('maintenance-backup-csv-source.db');
    await seedMaintenanceData(sourceDb);

    const backup = await buildFullBackup(sourceDb, { nowIso: () => NOW_ISO });
    const { entries } = readZip(backup.zipBytes);
    const sourceCsv = new Map(entries.map((entry) => [entry.name, entry.data]));

    const targetDb = await createTestDb('maintenance-backup-csv-target.db');
    await restoreFullBackup(targetDb, backup.zipBytes);

    // Повторный backup восстановленной БД: CSV maintenance-сущностей
    // должны совпадать байт-в-байт (детерминизм экспорта, RB-CONS1).
    const rebuild = await buildFullBackup(targetDb, { nowIso: () => NOW_ISO });
    const { entries: rebuiltEntries } = readZip(rebuild.zipBytes);
    const rebuiltCsv = new Map(rebuiltEntries.map((entry) => [entry.name, entry.data]));

    for (const table of MAINTENANCE_TABLES) {
      const fileName = `${table}.csv`;
      expect(rebuiltCsv.has(fileName)).toBe(true);
      expect(sourceCsv.get(fileName)).toEqual(rebuiltCsv.get(fileName));
    }
  });

  it('tombstone-правило и void-зеркало переживают round-trip', async () => {
    const sourceDb = await createTestDb('maintenance-backup-tombstone.db');
    await seedMaintenanceData(sourceDb);

    const backup = await buildFullBackup(sourceDb, { nowIso: () => NOW_ISO });
    const targetDb = await createTestDb('maintenance-backup-tombstone-target.db');
    await restoreFullBackup(targetDb, backup.zipBytes);

    // Tombstone-equipment и привязанное правило (EQ-15).
    const rule2 = await targetDb.getFirst<Record<string, unknown>>(
      'SELECT deleted_at FROM maintenance_rule WHERE id = ?', ['mrule-mnt-002'],
    );
    expect(rule2).not.toBeNull();
    const eq2 = await targetDb.getFirst<Record<string, unknown>>(
      'SELECT deleted_at FROM equipment WHERE id = ?', ['eq-mnt-002'],
    );
    expect(eq2?.['deleted_at']).not.toBeNull();

    // Void-зеркало с кавычками/запятыми в причинах (CSV-кейс).
    const voidRow = await targetDb.getFirst<Record<string, unknown>>(
      'SELECT reason, device_id FROM maintenance_void WHERE op_id = ?', ['mvoid-mnt-001'],
    );
    expect(voidRow?.['reason']).toBe('Ошибка ввода, повтор');
    expect(voidRow?.['device_id']).toBe(DEVICE_ID);
  });
});

describe('backup-гейт: строгий отказ старым форматам', () => {
  it('manifest с backup_format_version = 5 отклоняется', async () => {
    const sourceDb = await createTestDb('maintenance-backup-old-source.db');
    await seedMaintenanceData(sourceDb);
    const backup = await buildFullBackup(sourceDb, { nowIso: () => NOW_ISO });

    const tampered = await rebuildArchiveWithMutation(backup.zipBytes, (name, text) => {
      if (name !== 'manifest.json') {
        return text;
      }
      return text.replace(/"backup_format_version":\s*7/, '"backup_format_version": 5');
    });
    const tamperedManifest = readZip(tampered).entries.find(
      (entry) => entry.name === 'manifest.json',
    );
    expect(DECODER.decode(tamperedManifest!.data))
      .toMatch(/"backup_format_version":\s*5/);

    const targetDb = await createTestDb('maintenance-backup-old-target.db');
    const error = await restoreFullBackup(targetDb, tampered)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RestoreError);
    expect((error as RestoreError).code).toBe('RESTORE_MANIFEST_ERROR');
  });

  it('manifest с backup_format_version = 8 (будущий) отклоняется', async () => {
    const sourceDb = await createTestDb('maintenance-backup-future-source.db');
    await seedMaintenanceData(sourceDb);
    const backup = await buildFullBackup(sourceDb, { nowIso: () => NOW_ISO });

    const tampered = await rebuildArchiveWithMutation(backup.zipBytes, (name, text) => {
      if (name !== 'manifest.json') {
        return text;
      }
      return text.replace(/"backup_format_version":\s*7/, '"backup_format_version": 8');
    });

    const targetDb = await createTestDb('maintenance-backup-future-target.db');
    const error = await restoreFullBackup(targetDb, tampered)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RestoreError);
    expect((error as RestoreError).code).toBe('RESTORE_MANIFEST_ERROR');
  });
});

describe('maintenance restore delete-order на пересечении данных', () => {
  it('restore поверх конфликтующих данных: старые строки удалены в верном порядке', async () => {
    // Источник: maintenance-данные поверх своего equipment.
    const sourceDb = await createTestDb('maintenance-backup-order-source.db');
    await seedMaintenanceData(sourceDb);
    const backup = await buildFullBackup(sourceDb, { nowIso: () => NOW_ISO });

    // Цель: уже содержит equipment с теми же id (конфликт удаления/вставки).
    const targetDb = await createTestDb('maintenance-backup-order-target.db');
    await targetDb.run(
      'INSERT INTO equipment (id, type_code, name, version, created_at, updated_at)'
        + ' VALUES (?,?,?,?,?,?)',
      ['eq-mnt-001', 'coffee_machine', 'Старая кофемашина', 1, NOW_ISO, NOW_ISO],
    );

    // Если бы delete-order нарушался (родитель раньше детей), FK RESTRICT
    // прервал бы транзакцию. Верный порядок:void → event → rule → ... → equipment.
    const result = await restoreFullBackup(targetDb, backup.zipBytes);
    expect(result.restoredCounts['maintenance_rule']).toBe(2);

    const eq1 = await targetDb.getFirst<Record<string, unknown>>(
      'SELECT name FROM equipment WHERE id = ?', ['eq-mnt-001'],
    );
    expect(eq1?.['name']).toBe('Кофемашина A');
  });
});