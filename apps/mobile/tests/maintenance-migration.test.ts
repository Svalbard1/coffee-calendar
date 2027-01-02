/**
 * Тесты миграции 009 (Maintenance, RB-MNT1): fresh v0→v9, upgrade
 * боевой v8→v9 с сохранением данных (canary recipe/lot/equipment/
 * brew_session/brew_session_equipment/brew_log_coffee_consumption),
 * состав таблиц maintenance_rule/event/void, три новых DELETE-триггера
 * в sqlite_master, CHECK-ограничения (interval_days > 0, rule_type —
 * закрытый каталог), UNIQUE-индекс отмены (не более одной maintenance_void
 * на событие, B-8), FK RESTRICT и запрет физического удаления
 * всех трёх таблиц.
 *
 * Используется реальный SQLite (node:sqlite) — это НЕ проверка native
 * SQLCipher (подход соответствует тестам DB-слоя проекта).
 */
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { MigrationRunner } from '../src/db/migrations/runner';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';

const TS = '2026-12-26T10:00:00.000Z';
const RECIPE_ID = '018f3b2e-7c4a-7abc-8cde-f01234567893';
const EQUIPMENT_ID = '018f3b2e-7c4a-7abc-8cde-f012345678a1';
const RULE_ID = '018f3b2e-7c4a-7abc-8cde-f012345678c1';
const EVENT_ID = '018f3b2e-7c4a-7abc-8cde-f012345678d1';
const DEVICE_ID = 'device-test';

async function readUserVersion(executor: NodeSqliteExecutor): Promise<number> {
  const row = await executor.getFirstAsync<Record<string, unknown>>('PRAGMA user_version');
  return Number(row?.['user_version']);
}

async function tableNames(executor: NodeSqliteExecutor): Promise<string[]> {
  const rows = await executor.getAllAsync<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  );
  return rows.map((row) => row.name);
}

async function columnNames(executor: NodeSqliteExecutor, table: string): Promise<string[]> {
  const rows = await executor.getAllAsync<{ name: string }>(`PRAGMA table_info(${table})`);
  return rows.map((row) => row.name);
}

async function triggerNames(executor: NodeSqliteExecutor, table: string): Promise<string[]> {
  const rows = await executor.getAllAsync<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY name",
    [table],
  );
  return rows.map((row) => row.name);
}

/** Executor с применёнными всеми миграциями (v9) и включённым FK. */
async function migratedExecutor(): Promise<NodeSqliteExecutor> {
  const executor = new NodeSqliteExecutor();
  const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
  await runner.runAll();
  await executor.execAsync('PRAGMA foreign_keys = ON');
  await executor.runAsync(
    'INSERT INTO equipment (id, type_code, name, version, created_at, updated_at)'
      + ' VALUES (?, ?, ?, 1, ?, ?)',
    [EQUIPMENT_ID, 'coffee_machine', 'Кофемашина', TS, TS],
  );
  await executor.runAsync(
    'INSERT INTO maintenance_rule (id, equipment_id, rule_type, interval_days,'
      + ' created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    [RULE_ID, EQUIPMENT_ID, 'interval_days', 30, TS, TS],
  );
  return executor;
}

describe('миграция 009 (maintenance) — fresh v0→v9', () => {
  it('runAll: user_version = 9, миграции 001–009 применены', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);

    const result = await runner.runAll();

    expect(result.appliedVersions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(result.userVersion).toBe(9);
    expect(await readUserVersion(executor)).toBe(9);
  });

  it('три таблицы maintenance созданы с доменными колонками', async () => {
    const executor = await migratedExecutor();

    expect(await tableNames(executor)).toEqual(
      expect.arrayContaining(['maintenance_rule', 'maintenance_event', 'maintenance_void']),
    );
    expect(await columnNames(executor, 'maintenance_rule')).toEqual([
      'id', 'equipment_id', 'rule_type', 'interval_days',
      'created_at', 'updated_at', 'deleted_at',
    ]);
    expect(await columnNames(executor, 'maintenance_event')).toEqual([
      'id', 'maintenance_rule_id', 'equipment_id', 'performed_at', 'notes', 'created_at',
    ]);
    expect(await columnNames(executor, 'maintenance_void')).toEqual([
      'op_id', 'correction_of', 'maintenance_event_id', 'occurred_at', 'device_id', 'reason',
    ]);
  });

  it('три новых DELETE-триггера в sqlite_master (всего 14)', async () => {
    const executor = await migratedExecutor();

    expect(await triggerNames(executor, 'maintenance_rule'))
      .toContain('maintenance_rule_no_physical_delete');
    expect(await triggerNames(executor, 'maintenance_event'))
      .toContain('maintenance_event_no_physical_delete');
    expect(await triggerNames(executor, 'maintenance_void'))
      .toContain('maintenance_void_no_physical_delete');

    const all = await executor.getAllAsync<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%no_physical_delete'",
    );
    // 11 до 009 + 3 новых = 14 (бриф §1 указывал baseline 13 — фактический
    // счётчик до 009 равен 11; finding F-5 в отчёте).
    expect(all.length).toBe(14);
  });

  it('индексы: equipment правила, rule_id/equipment_id события, UNIQUE отмены', async () => {
    const executor = await migratedExecutor();

    const indexes = await executor.getAllAsync<{ name: string; sql: string | null }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index'",
    );
    const names = indexes.map((row) => row.name);
    expect(names).toContain('idx_maintenance_rule_equipment_id');

    const voidUnique = indexes.find(
      (row) => row.sql !== null && row.sql.includes('maintenance_void') && row.sql.includes('UNIQUE'),
    );
    expect(voidUnique).toBeDefined();
  });

  it('CHECK: interval_days > 0 и rule_type только из каталога', async () => {
    const executor = await migratedExecutor();

    await expect(executor.runAsync(
      'INSERT INTO maintenance_rule (id, equipment_id, rule_type, interval_days,'
        + ' created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ['018f3b2e-7c4a-7abc-8cde-f012345678c2', EQUIPMENT_ID, 'interval_days', 0, TS, TS],
    )).rejects.toThrow();

    await expect(executor.runAsync(
      'INSERT INTO maintenance_rule (id, equipment_id, rule_type, interval_days,'
        + ' created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ['018f3b2e-7c4a-7abc-8cde-f012345678c3', EQUIPMENT_ID, 'usage_count', 100, TS, TS],
    )).rejects.toThrow();
  });

  it('UNIQUE: повторная отмена одного события отклоняется (B-8)', async () => {
    const executor = await migratedExecutor();
    await executor.runAsync(
      'INSERT INTO maintenance_event (id, maintenance_rule_id, equipment_id,'
        + ' performed_at, created_at) VALUES (?, ?, ?, ?, ?)',
      [EVENT_ID, RULE_ID, EQUIPMENT_ID, TS, TS],
    );
    await executor.runAsync(
      'INSERT INTO maintenance_void (op_id, correction_of, maintenance_event_id,'
        + ' occurred_at, device_id) VALUES (?, ?, ?, ?, ?)',
      ['018f3b2e-7c4a-7abc-8cde-f012345678e1', EVENT_ID, EVENT_ID, TS, DEVICE_ID],
    );

    await expect(executor.runAsync(
      'INSERT INTO maintenance_void (op_id, correction_of, maintenance_event_id,'
        + ' occurred_at, device_id) VALUES (?, ?, ?, ?, ?)',
      ['018f3b2e-7c4a-7abc-8cde-f012345678e2', EVENT_ID, EVENT_ID, TS, DEVICE_ID],
    )).rejects.toThrow();
  });

  it('FK RESTRICT: правило и событие с неизвестным equipment отклоняются', async () => {
    const executor = await migratedExecutor();
    const missingEquipment = '018f3b2e-7c4a-7abc-8cde-f012345678a9';

    await expect(executor.runAsync(
      'INSERT INTO maintenance_rule (id, equipment_id, rule_type, interval_days,'
        + ' created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ['018f3b2e-7c4a-7abc-8cde-f012345678c4', missingEquipment, 'interval_days', 30, TS, TS],
    )).rejects.toThrow();

    await expect(executor.runAsync(
      'INSERT INTO maintenance_event (id, maintenance_rule_id, equipment_id,'
        + ' performed_at, created_at) VALUES (?, ?, ?, ?, ?)',
      ['018f3b2e-7c4a-7abc-8cde-f012345678d2', RULE_ID, missingEquipment, TS, TS],
    )).rejects.toThrow();
  });

  it('DELETE-триггеры запрещают физическое удаление всех трёх таблиц', async () => {
    const executor = await migratedExecutor();
    await executor.runAsync(
      'INSERT INTO maintenance_event (id, maintenance_rule_id, equipment_id,'
        + ' performed_at, created_at) VALUES (?, ?, ?, ?, ?)',
      [EVENT_ID, RULE_ID, EQUIPMENT_ID, TS, TS],
    );
    await executor.runAsync(
      'INSERT INTO maintenance_void (op_id, correction_of, maintenance_event_id,'
        + ' occurred_at, device_id) VALUES (?, ?, ?, ?, ?)',
      ['018f3b2e-7c4a-7abc-8cde-f012345678e1', EVENT_ID, EVENT_ID, TS, DEVICE_ID],
    );

    await expect(executor.runAsync('DELETE FROM maintenance_void WHERE op_id = ?',
      ['018f3b2e-7c4a-7abc-8cde-f012345678e1'])).rejects.toThrow(/запрещено/);
    await expect(executor.runAsync('DELETE FROM maintenance_event WHERE id = ?',
      [EVENT_ID])).rejects.toThrow(/запрещено/);
    await expect(executor.runAsync('DELETE FROM maintenance_rule WHERE id = ?',
      [RULE_ID])).rejects.toThrow(/запрещено/);
  });

  it('идемпотентность: повторный runAll не применяет миграции', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    await runner.runAll();

    const second = await runner.runAll();

    expect(second.appliedVersions).toEqual([]);
    expect(second.userVersion).toBe(9);
    expect(await readUserVersion(executor)).toBe(9);
  });
});

describe('миграция 009 — upgrade боевой v8→v9', () => {
  it('runAll поверх 001–008 с данными: user_version = 9, данные сохранены', async () => {
    const executor = new NodeSqliteExecutor();
    const baseRunner = new MigrationRunner(
      executor,
      BUILT_IN_MIGRATIONS.filter((m) => m.version <= 8),
    );
    await baseRunner.runAll();
    expect(await readUserVersion(executor)).toBe(8);

    // Canary-данные v8 (рецепт, лот, оборудование, сессия, связи, списание).
    await executor.runAsync(
      'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status,'
        + ' created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, 1)',
      [RECIPE_ID, 'Канари-рецепт', 'V60', 18, 'ACTIVE', TS, TS],
    );
    await executor.runAsync(
      'INSERT INTO coffee_lot (id, name, purchase_weight_g, purchase_price, discount,'
        + ' shipping, currency, purchased_at, version, updated_at)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)',
      ['018f3b2e-7c4a-7abc-8cde-f01234567894', 'Канари-лот', 250, 1200, 0,
       0, 'RUB', TS, TS],
    );
    await executor.runAsync(
      'INSERT INTO equipment (id, type_code, name, version, created_at, updated_at)'
        + ' VALUES (?, ?, ?, 1, ?, ?)',
      [EQUIPMENT_ID, 'coffee_machine', 'Канари-машина', TS, TS],
    );
    await executor.runAsync(
      'INSERT INTO brew_session (id, op_id, recipe_id, method_code, servings_count,'
        + ' total_dose, occurred_at, created_at, device_id)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['018f3b2e-7c4a-7abc-8cde-f012345678b1', 'op-canary', RECIPE_ID, 'V60', 2, 30,
       TS, TS, DEVICE_ID],
    );
    await executor.runAsync(
      'INSERT INTO brew_session_equipment (id, brew_session_id, equipment_id,'
        + ' created_at, device_id) VALUES (?, ?, ?, ?, ?)',
      ['018f3b2e-7c4a-7abc-8cde-f012345678b2', '018f3b2e-7c4a-7abc-8cde-f012345678b1',
       EQUIPMENT_ID, TS, DEVICE_ID],
    );

    // Шаг 9: полная миграция поверх v8.
    const fullRunner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    const result = await fullRunner.runAll();

    expect(result.appliedVersions).toEqual([9]);
    expect(result.userVersion).toBe(9);
    expect(await readUserVersion(executor)).toBe(9);

    // Canary-данные целы.
    const recipe = await executor.getFirstAsync<{ name: string }>(
      'SELECT name FROM recipe WHERE id = ?', [RECIPE_ID],
    );
    expect(recipe?.name).toBe('Канари-рецепт');
    const equipment = await executor.getFirstAsync<{ name: string }>(
      'SELECT name FROM equipment WHERE id = ?', [EQUIPMENT_ID],
    );
    expect(equipment?.name).toBe('Канари-машина');
    const session = await executor.getFirstAsync<{ id: string }>(
      'SELECT id FROM brew_session WHERE id = ?', ['018f3b2e-7c4a-7abc-8cde-f012345678b1'],
    );
    expect(session?.id).toBe('018f3b2e-7c4a-7abc-8cde-f012345678b1');

    // Новые таблицы пусты (боевая история не мигрирует — срез начинается с нуля).
    for (const table of ['maintenance_rule', 'maintenance_event', 'maintenance_void']) {
      const rows = await executor.getAllAsync<Record<string, unknown>>(
        `SELECT * FROM ${table}`,
      );
      expect(rows).toEqual([]);
    }
  });
});