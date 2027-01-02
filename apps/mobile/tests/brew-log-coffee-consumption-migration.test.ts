/**
 * RB-CONS1: тесты миграции 007 «BrewLogCoffeeConsumption» (append-only, класс B).
 *
 * Проверяет: колонки и конвенции таблицы brew_log_coffee_consumption
 * (UNIQUE(brew_session_id, lot_id), typeof-CHECK grams > 0 и share_bps
 * 1..10000), BEFORE DELETE триггер RAISE(ABORT), FK RESTRICT ×2
 * (brew_session, coffee_lot — удаление родителя с детьми запрещено);
 * rebuild inventory_movement: строки v6 сохранены дословно, новый CHECK
 * CONSUMPTION (quantity < 0), сохранённые CHECK (integer <> 0; PURCHASE > 0),
 * новый FK brew_session_id → brew_session (NULL допустим, чужой id — ошибка);
 * user_version 8 и идемпотентный прогон. Образец — tests/brew-session-equipment-migration.test.ts.
 */

import { MigrationRunner } from '../src/db/migrations/runner';
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import type { RawSqlExecutor } from '../src/db/types';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';

const RECIPE_ID = '018f3b2e-7c4a-7abc-8cde-f01234567801';
const BREW_SESSION_ID = '018f3b2e-7c4a-7abc-8cde-f01234567802';
const LOT_ID = '018f3b2e-7c4a-7abc-8cde-f01234567805';
const DEVICE_ID = 'device-0001';
const TS = '2026-12-31T10:00:00.000Z';

const CONSUMPTION_COLUMNS = [
  'id',
  'brew_session_id',
  'lot_id',
  'grams',
  'share_bps',
  'created_at',
  'device_id',
];

async function readUserVersion(executor: RawSqlExecutor): Promise<number> {
  const row = await executor.getFirstAsync<Record<string, unknown>>('PRAGMA user_version');
  return Number(row?.['user_version']);
}

async function columnNames(executor: RawSqlExecutor, table: string): Promise<string[]> {
  const rows = await executor.getAllAsync<Record<string, unknown>>(`PRAGMA table_info(${table})`);
  return rows.map((row) => String(row['name']));
}

async function triggerNames(executor: RawSqlExecutor): Promise<string[]> {
  const rows = await executor.getAllAsync<Record<string, unknown>>(
    "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
  );
  return rows.map((row) => String(row['name']));
}

async function indexNames(executor: RawSqlExecutor): Promise<string[]> {
  const rows = await executor.getAllAsync<Record<string, unknown>>(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  return rows.map((row) => String(row['name']));
}

/** Вставляет строку brew_log_coffee_consumption с переопределением колонок. */
function insertConsumption(
  executor: RawSqlExecutor,
  overrides: Record<string, string | number | null> = {},
): Promise<unknown> {
  const columns: Record<string, string | number | null> = {
    id: '018f3b2e-7c4a-7abc-8cde-f01234567806',
    brew_session_id: BREW_SESSION_ID,
    lot_id: LOT_ID,
    grams: 18,
    share_bps: 10000,
    created_at: TS,
    device_id: DEVICE_ID,
    ...overrides,
  };
  const keys = Object.keys(columns);
  const sql = `INSERT INTO brew_log_coffee_consumption (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
  return executor.runAsync(sql, keys.map((key) => columns[key]));
}

/** Вставляет движение inventory_movement с переопределением колонок. */
function insertMovement(
  executor: RawSqlExecutor,
  overrides: Record<string, string | number | null> = {},
): Promise<unknown> {
  const columns: Record<string, string | number | null> = {
    op_id: 'mov-0001',
    lot_id: LOT_ID,
    type: 'MOVEMENT_PURCHASE',
    quantity_grams: 200,
    occurred_at: TS,
    brew_session_id: null,
    correction_of: null,
    device_id: DEVICE_ID,
    note: null,
    ...overrides,
  };
  const keys = Object.keys(columns);
  const sql = `INSERT INTO inventory_movement (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
  return executor.runAsync(sql, keys.map((key) => columns[key]));
}

/** Родительские строки (recipe → brew_session, coffee_lot) для FK-кейсов. */
async function insertParents(executor: RawSqlExecutor): Promise<void> {
  await executor.runAsync(
    'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status, created_at, updated_at, version)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [RECIPE_ID, 'Рецепт', 'V60', 18, 'ACTIVE', TS, TS, 1],
  );
  await executor.runAsync(
    'INSERT INTO brew_session (id, op_id, recipe_id, method_code, servings_count, total_dose, occurred_at, created_at, device_id)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [BREW_SESSION_ID, 'op-0001', RECIPE_ID, 'V60', 1, 18, TS, TS, DEVICE_ID],
  );
  await executor.runAsync(
    'INSERT INTO coffee_lot (id, name, purchase_weight_g, purchase_price, discount, shipping,'
      + ' currency, purchased_at, version, updated_at, deleted_at)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [LOT_ID, 'Партия', 1000, 120000, 0, 0, 'RUB', TS, 1, TS, null],
  );
}

/** Цепочка 001–006 (состояние ДО миграции 007) + FK ON + родители. */
async function executorAtV6(): Promise<RawSqlExecutor> {
  const executor = new NodeSqliteExecutor();
  const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS.filter((m) => m.version <= 6));
  const result = await runner.runAll();
  expect(result.userVersion).toBe(6);
  await executor.runAsync('PRAGMA foreign_keys = ON');
  await insertParents(executor);
  return executor;
}

/** Полная цепочка 001–008 + FK ON + родители. */
async function seededExecutor(): Promise<RawSqlExecutor> {
  const executor = new NodeSqliteExecutor();
  const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
  const result = await runner.runAll();
  expect(result.userVersion).toBe(9);
  await executor.runAsync('PRAGMA foreign_keys = ON');
  await insertParents(executor);
  return executor;
}

describe('Миграция 007 (BrewLogCoffeeConsumption): полный прогон', () => {
  it('runAll → user_version = 9', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    const result = await runner.runAll();
    expect(result.userVersion).toBe(9);
    expect(result.appliedVersions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(await readUserVersion(executor)).toBe(9);
  });

  it('создана таблица brew_log_coffee_consumption с ожидаемыми колонками', async () => {
    const executor = await seededExecutor();
    expect(await columnNames(executor, 'brew_log_coffee_consumption')).toEqual(CONSUMPTION_COLUMNS);
  });

  it('создан индекс idx_brew_log_cc_lot', async () => {
    const executor = await seededExecutor();
    expect(await indexNames(executor)).toContain('idx_brew_log_cc_lot');
  });

  it('создан append-only DELETE-триггер brew_log_coffee_consumption_no_physical_delete', async () => {
    const executor = await seededExecutor();
    expect(await triggerNames(executor)).toContain('brew_log_coffee_consumption_no_physical_delete');
    await insertConsumption(executor);
    await expect(
      executor.runAsync('DELETE FROM brew_log_coffee_consumption WHERE id = ?', [
        '018f3b2e-7c4a-7abc-8cde-f01234567806',
      ]),
    ).rejects.toThrow(/запрещено/);
  });

  it('UNIQUE(brew_session_id, lot_id): вторая строка на пару отклоняется', async () => {
    const executor = await seededExecutor();
    await insertConsumption(executor);
    await expect(
      insertConsumption(executor, { id: '018f3b2e-7c4a-7abc-8cde-f01234567807' }),
    ).rejects.toThrow(/UNIQUE constraint failed/i);
  });

  it('CHECK grams: не-целое и <= 0 отклоняются, целое > 0 допустимо', async () => {
    const executor = await seededExecutor();
    await expect(insertConsumption(executor, { grams: 0 })).rejects.toThrow(/CHECK constraint failed/i);
    await expect(insertConsumption(executor, { grams: -5 })).rejects.toThrow(/CHECK constraint failed/i);
    await expect(insertConsumption(executor, { grams: 1.5 })).rejects.toThrow(/CHECK constraint failed/i);
    await insertConsumption(executor, { grams: 1 });
  });

  it('CHECK share_bps: вне 1..10000 и не-целое отклоняются, граница допустима', async () => {
    const executor = await seededExecutor();
    await expect(insertConsumption(executor, { share_bps: 0 })).rejects.toThrow(/CHECK constraint failed/i);
    await expect(insertConsumption(executor, { share_bps: 10001 })).rejects.toThrow(/CHECK constraint failed/i);
    await expect(insertConsumption(executor, { share_bps: 100.5 })).rejects.toThrow(/CHECK constraint failed/i);
    await insertConsumption(executor, { share_bps: 1 });
    // Вторая граница — на другой партии: UNIQUE(brew_session_id, lot_id) требует уникальной пары.
    await executor.runAsync(
      'INSERT INTO coffee_lot (id, name, purchase_weight_g, purchase_price, discount, shipping,'
        + ' currency, purchased_at, version, updated_at, deleted_at)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['018f3b2e-7c4a-7abc-8cde-f01234567809', 'Партия 2', 1000, 0, 0, 0, 'RUB', TS, 1, TS, null],
    );
    await insertConsumption(executor, {
      id: '018f3b2e-7c4a-7abc-8cde-f01234567808',
      lot_id: '018f3b2e-7c4a-7abc-8cde-f01234567809',
      share_bps: 10000,
    });
  });

  it('FK RESTRICT: удаление brew_session с детьми запрещено', async () => {
    const executor = await seededExecutor();
    await insertConsumption(executor);
    // Снимаем append-only триггер, чтобы проверить именно FK RESTRICT.
    await executor.runAsync('DROP TRIGGER brew_session_no_physical_delete');
    await expect(
      executor.runAsync('DELETE FROM brew_session WHERE id = ?', [BREW_SESSION_ID]),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);
  });

  it('FK RESTRICT: удаление coffee_lot с детьми запрещено', async () => {
    const executor = await seededExecutor();
    await insertConsumption(executor);
    await executor.runAsync('DROP TRIGGER coffee_lot_no_physical_delete');
    await expect(
      executor.runAsync('DELETE FROM coffee_lot WHERE id = ?', [LOT_ID]),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);
  });
});

describe('Миграция 007: rebuild inventory_movement', () => {
  it('движения v6 (purchase/adjustment/void) сохранены дословно', async () => {
    const executor = await executorAtV6();
    await insertMovement(executor, { op_id: 'mov-p', type: 'MOVEMENT_PURCHASE', quantity_grams: 200 });
    await insertMovement(executor, {
      op_id: 'mov-a',
      type: 'MOVEMENT_ADJUSTMENT',
      quantity_grams: -15,
      note: 'Spill',
    });
    await insertMovement(executor, {
      op_id: 'mov-v',
      type: 'MOVEMENT_VOID',
      quantity_grams: -100,
      correction_of: 'mov-p',
    });
    const before = await executor.getAllAsync<Record<string, unknown>>(
      'SELECT * FROM inventory_movement ORDER BY op_id',
    );

    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    const result = await runner.runAll();
    expect(result.appliedVersions).toEqual([7, 8, 9]);

    const after = await executor.getAllAsync<Record<string, unknown>>(
      'SELECT * FROM inventory_movement ORDER BY op_id',
    );
    // Колонка brew_session_id добавлена rebuild-таблицей — сравниваем
    // дословно по всем колонкам v6 + новую колонку (NULL для старых строк).
    expect(after).toEqual(
      before.map((row) => ({ ...row, brew_session_id: null })),
    );
    // Триггер и индексы пересозданы.
    expect(await triggerNames(executor)).toContain('inventory_movement_no_physical_delete');
    const indexes = await indexNames(executor);
    expect(indexes).toContain('idx_inventory_movement_lot');
    expect(indexes).toContain('idx_inventory_movement_correction_of');
  });

  it('новый CHECK: CONSUMPTION с quantity > 0 запрещён, < 0 разрешён', async () => {
    const executor = await seededExecutor();
    await expect(
      insertMovement(executor, {
        op_id: 'mov-c1',
        type: 'MOVEMENT_CONSUMPTION',
        quantity_grams: 18,
        brew_session_id: BREW_SESSION_ID,
      }),
    ).rejects.toThrow(/CHECK constraint failed/i);
    await insertMovement(executor, {
      op_id: 'mov-c2',
      type: 'MOVEMENT_CONSUMPTION',
      quantity_grams: -18,
      brew_session_id: BREW_SESSION_ID,
    });
  });

  it('сохранённые CHECK: quantity integer <> 0 и PURCHASE > 0', async () => {
    const executor = await seededExecutor();
    await expect(
      insertMovement(executor, { op_id: 'mov-z', quantity_grams: 0 }),
    ).rejects.toThrow(/CHECK constraint failed/i);
    await expect(
      insertMovement(executor, { op_id: 'mov-np', type: 'MOVEMENT_PURCHASE', quantity_grams: -5 }),
    ).rejects.toThrow(/CHECK constraint failed/i);
    await expect(
      insertMovement(executor, { op_id: 'mov-f', quantity_grams: 1.5 }),
    ).rejects.toThrow(/CHECK constraint failed/i);
  });

  it('новый FK brew_session_id: чужой id отклоняется, NULL допустим', async () => {
    const executor = await seededExecutor();
    await expect(
      insertMovement(executor, {
        op_id: 'mov-x',
        type: 'MOVEMENT_CONSUMPTION',
        quantity_grams: -18,
        brew_session_id: '018f3b2e-7c4a-7abc-8cde-f01234567899',
      }),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);
    await insertMovement(executor, { op_id: 'mov-null', quantity_grams: 50 });
  });

  it('append-only триггер inventory_movement сохранён после rebuild', async () => {
    const executor = await seededExecutor();
    await insertMovement(executor, { op_id: 'mov-p' });
    await expect(
      executor.runAsync('DELETE FROM inventory_movement WHERE op_id = ?', ['mov-p']),
    ).rejects.toThrow(/запрещено/);
  });
});

describe('Миграция 007: идемпотентность', () => {
  it('повторный runAll идемпотентен: user_version остаётся 9, appliedVersions пуст', async () => {
    const executor = await seededExecutor();
    await insertConsumption(executor);
    await insertMovement(executor, { op_id: 'mov-p' });
    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    const result = await runner.runAll();
    expect(result.userVersion).toBe(9);
    expect(result.appliedVersions).toEqual([]);
    expect(await readUserVersion(executor)).toBe(9);
    const consumptions = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT COUNT(*) AS cnt FROM brew_log_coffee_consumption',
    );
    expect(Number(consumptions?.['cnt'])).toBe(1);
    const movements = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT COUNT(*) AS cnt FROM inventory_movement',
    );
    expect(Number(movements?.['cnt'])).toBe(1);
  });
});