/**
 * Тесты миграции 004 (Inventory, RB-INV1): применение v3→v4 поверх
 * существующей БД с сохранением данных v2/v3, состав таблиц/индексов/
 * триггеров, CHECK-ограничения схемы (UP-1, И-13, §1.4 знак × тип),
 * FK lot_id → coffee_lot (И-2), уникальность op_id (И-10/Б-12), запрет
 * физического удаления (И-4/И-6/И-7), идемпотентность повторного runAll.
 *
 * Используется реальный SQLite (node:sqlite) — это НЕ проверка native
 * SQLCipher (подход соответствует тестам DB-слоя проекта).
 */
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { MigrationRunner } from '../src/db/migrations/runner';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';

const LOT_ID = '018f3b2e-7c4a-7abc-8cde-f01234567890';
const MOVEMENT_OP_ID = '018f3b2e-7c4a-7abc-8cde-f01234567891';
const VOID_OP_ID = '018f3b2e-7c4a-7abc-8cde-f01234567892';
const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440000';
const RECIPE_ID = '018f3b2e-7c4a-7abc-8cde-f01234567893';
const SESSION_ID = '018f3b2e-7c4a-7abc-8cde-f01234567894';
const TS = '2026-12-26T10:00:00.000Z';
const LATER_TS = '2026-12-26T11:00:00.000Z';

const COFFEE_LOT_COLUMNS = [
  'id',
  'name',
  'purchase_weight_g',
  'purchase_price',
  'discount',
  'shipping',
  'currency',
  'purchased_at',
  'version',
  'updated_at',
  'deleted_at',
];

const INVENTORY_MOVEMENT_COLUMNS = [
  'op_id',
  'lot_id',
  'type',
  'quantity_grams',
  'occurred_at',
  'brew_session_id',
  'correction_of',
  'device_id',
  'note',
];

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

async function indexNames(executor: NodeSqliteExecutor, table: string): Promise<string[]> {
  const rows = await executor.getAllAsync<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name",
    [table],
  );
  return rows.map((row) => row.name);
}

async function triggerNames(executor: NodeSqliteExecutor, table: string): Promise<string[]> {
  const rows = await executor.getAllAsync<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY name",
    [table],
  );
  return rows.map((row) => row.name);
}

/** Executor с применёнными всеми миграциями (v4) и включённым FK. */
async function seededExecutor(): Promise<NodeSqliteExecutor> {
  const executor = new NodeSqliteExecutor();
  const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
  await runner.runAll();
  await executor.execAsync('PRAGMA foreign_keys = ON');
  await executor.runAsync(
    'INSERT INTO coffee_lot (id, name, purchase_weight_g, purchase_price, discount,'
      + ' shipping, currency, purchased_at, version, updated_at, deleted_at)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [LOT_ID, 'Партия Эфиопия', 1000, 120000, 0, 500, 'RUB', TS, 1, TS, null],
  );
  return executor;
}

/** Вставляет coffee_lot с переопределением отдельных колонок. */
function insertLot(
  executor: NodeSqliteExecutor,
  overrides: Record<string, string | number | null> = {},
): Promise<unknown> {
  const columns: Record<string, string | number | null> = {
    id: '018f3b2e-7c4a-7abc-8cde-f01234567895',
    name: 'Партия Бразилия',
    purchase_weight_g: 500,
    purchase_price: 80000,
    discount: 0,
    shipping: 0,
    currency: 'RUB',
    purchased_at: TS,
    version: 1,
    updated_at: TS,
    deleted_at: null,
    ...overrides,
  };
  const keys = Object.keys(columns);
  const sql = `INSERT INTO coffee_lot (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
  return executor.runAsync(sql, keys.map((key) => columns[key]));
}

/** Вставляет inventory_movement с переопределением отдельных колонок. */
function insertMovement(
  executor: NodeSqliteExecutor,
  overrides: Record<string, string | number | null> = {},
): Promise<unknown> {
  const columns: Record<string, string | number | null> = {
    op_id: MOVEMENT_OP_ID,
    lot_id: LOT_ID,
    type: 'MOVEMENT_PURCHASE',
    quantity_grams: 1000,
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

describe('Миграция 004 (Inventory): применение v3→v4 на существующей БД', () => {
  it('runAll поверх 001+002+003 с данными: user_version = 4, данные рецепта и сессии сохранены', async () => {
    const executor = new NodeSqliteExecutor();
    // Шаги 1–3: v1→v3 с реальными данными рецепта и сессии.
    const runner3 = new MigrationRunner(
      executor,
      BUILT_IN_MIGRATIONS.filter((m) => m.version <= 3),
    );
    const result3 = await runner3.runAll();
    expect(result3.userVersion).toBe(3);
    await executor.runAsync(
      'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status, created_at, updated_at, version)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [RECIPE_ID, 'Рецепт', 'brew_method_v60', 18, 'ACTIVE', TS, TS, 1],
    );
    await executor.runAsync(
      'INSERT INTO brew_session (id, op_id, recipe_id, method_code, servings_count,'
      + ' total_dose, occurred_at, created_at, device_id)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [SESSION_ID, '018f3b2e-7c4a-7abc-8cde-f01234567896', RECIPE_ID, 'brew_method_v60',
        2, 36, TS, TS, DEVICE_ID],
    );

    // Шаг 4: миграция 004 поверх v3 (реестр фильтруется до <=4, чтобы не
    // затрагивать 005 — его применение тестируется в equipment-migration.test.ts).
    const runner4 = new MigrationRunner(
      executor,
      BUILT_IN_MIGRATIONS.filter((m) => m.version <= 4),
    );
    const result4 = await runner4.runAll();

    expect(result4.userVersion).toBe(4);
    expect(result4.appliedVersions).toEqual([4]);
    expect(await readUserVersion(executor)).toBe(4);

    // Данные v2/v3 не затронуты.
    const recipe = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT name, dose_per_serving_g FROM recipe WHERE id = ?',
      [RECIPE_ID],
    );
    expect(recipe?.['name']).toBe('Рецепт');
    expect(recipe?.['dose_per_serving_g']).toBe(18);
    const session = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT id FROM brew_session WHERE id = ?',
      [SESSION_ID],
    );
    expect(session?.['id']).toBe(SESSION_ID);

    // Новые таблицы созданы и пусты.
    expect(await tableNames(executor)).toContain('coffee_lot');
    expect(await tableNames(executor)).toContain('inventory_movement');
    const lots = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT COUNT(*) AS cnt FROM coffee_lot',
    );
    expect(Number(lots?.['cnt'])).toBe(0);
    const movements = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT COUNT(*) AS cnt FROM inventory_movement',
    );
    expect(Number(movements?.['cnt'])).toBe(0);
  });

  it('созданы таблицы coffee_lot и inventory_movement с ожидаемыми колонками', async () => {
    const executor = await seededExecutor();
    expect(await columnNames(executor, 'coffee_lot')).toEqual(COFFEE_LOT_COLUMNS);
    expect(await columnNames(executor, 'inventory_movement')).toEqual(INVENTORY_MOVEMENT_COLUMNS);
  });

  it('созданы индексы idx_inventory_movement_lot и idx_inventory_movement_correction_of', async () => {
    const executor = await seededExecutor();
    const names = await indexNames(executor, 'inventory_movement');
    expect(names).toContain('idx_inventory_movement_lot');
    expect(names).toContain('idx_inventory_movement_correction_of');
  });

  it('созданы триггеры запрета физического удаления на coffee_lot и inventory_movement', async () => {
    const executor = await seededExecutor();
    expect(await triggerNames(executor, 'coffee_lot')).toEqual(['coffee_lot_no_physical_delete']);
    expect(await triggerNames(executor, 'inventory_movement')).toEqual(['inventory_movement_no_physical_delete']);
  });

  it('повторный runAll идемпотентен: user_version остаётся 6, appliedVersions пуст', async () => {
    const executor = await seededExecutor();
    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    const result = await runner.runAll();
    expect(result.userVersion).toBe(6);
    expect(result.appliedVersions).toEqual([]);
    expect(await readUserVersion(executor)).toBe(6);
  });
});

describe('Миграция 004: ограничения схемы coffee_lot (UP-1, И-13)', () => {
  it('purchase_weight_g: целое > 0; 0, отрицательное и float отклоняются (UP-1)', async () => {
    const executor = await seededExecutor();
    await expect(insertLot(executor, { purchase_weight_g: 0 })).rejects.toThrow();
    await expect(insertLot(executor, { purchase_weight_g: -100 })).rejects.toThrow();
    await expect(insertLot(executor, { purchase_weight_g: 1.5 })).rejects.toThrow();
    await expect(insertLot(executor, { id: '018f3b2e-7c4a-7abc-8cde-f01234567896', purchase_weight_g: 1 })).resolves.toBeDefined();
  });

  it('purchase_price/discount/shipping: целые minor units >= 0; отрицательные и float отклоняются (И-13)', async () => {
    const executor = await seededExecutor();
    await expect(insertLot(executor, { purchase_price: -1 })).rejects.toThrow();
    await expect(insertLot(executor, { purchase_price: 1.5 })).rejects.toThrow();
    await expect(insertLot(executor, { discount: -1 })).rejects.toThrow();
    await expect(insertLot(executor, { shipping: 0.5 })).rejects.toThrow();
    await expect(insertLot(executor, { id: '018f3b2e-7c4a-7abc-8cde-f01234567897', purchase_price: 0 })).resolves.toBeDefined();
  });

  it('version: целое >= 1; 0 и float отклоняются (класс A)', async () => {
    const executor = await seededExecutor();
    await expect(insertLot(executor, { version: 0 })).rejects.toThrow();
    await expect(insertLot(executor, { version: 1.5 })).rejects.toThrow();
  });

  it('tombstone допустим: UPDATE deleted_at выполняется (UPDATE-триггера нет)', async () => {
    const executor = await seededExecutor();
    await executor.runAsync('UPDATE coffee_lot SET deleted_at = ? WHERE id = ?', [LATER_TS, LOT_ID]);
    const row = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT deleted_at FROM coffee_lot WHERE id = ?',
      [LOT_ID],
    );
    expect(row?.['deleted_at']).toBe(LATER_TS);
  });

  it('физическое удаление партии запрещено триггером (И-7/P-3)', async () => {
    const executor = await seededExecutor();
    await expect(executor.runAsync('DELETE FROM coffee_lot WHERE id = ?', [LOT_ID])).rejects.toThrow(
      /физическое удаление coffee_lot запрещено/,
    );
  });
});

describe('Миграция 004: ограничения схемы inventory_movement (UP-1, И-2, И-10)', () => {
  it('type: неизвестный вид движения отклоняется (MOVEMENT_CONSUMPTION вне среза)', async () => {
    const executor = await seededExecutor();
    await expect(insertMovement(executor, { type: 'MOVEMENT_CONSUMPTION' })).rejects.toThrow();
    await expect(insertMovement(executor, { type: 'MOVEMENT_UNKNOWN' })).rejects.toThrow();
  });

  it('quantity_grams: целое ≠ 0; 0 и float отклоняются (UP-1)', async () => {
    const executor = await seededExecutor();
    await expect(insertMovement(executor, { quantity_grams: 0 })).rejects.toThrow();
    await expect(insertMovement(executor, { quantity_grams: 1.5 })).rejects.toThrow();
    await expect(insertMovement(executor, { type: 'MOVEMENT_ADJUSTMENT', quantity_grams: -250, note: 'корректировка' })).resolves.toBeDefined();
  });

  it('MOVEMENT_PURCHASE: количество > 0; 0 и отрицательное отклоняются (§1.4.1)', async () => {
    const executor = await seededExecutor();
    await expect(insertMovement(executor, { quantity_grams: 0 })).rejects.toThrow();
    await expect(insertMovement(executor, { quantity_grams: -100 })).rejects.toThrow();
  });

  it('FK: движение с неизвестным lot_id отклоняется (И-2)', async () => {
    const executor = await seededExecutor();
    await expect(insertMovement(executor, { lot_id: '018f3b2e-7c4a-7abc-8cde-f01234567899' })).rejects.toThrow();
  });

  it('UNIQUE op_id (PK): повторная вставка с тем же op_id отклоняется (И-10/Б-12)', async () => {
    const executor = await seededExecutor();
    await insertMovement(executor);
    await expect(insertMovement(executor)).rejects.toThrow();
  });

  it('MOVEMENT_VOID с correction_of и отрицательным количеством допустим (§1.4.4)', async () => {
    const executor = await seededExecutor();
    await insertMovement(executor, {
      op_id: VOID_OP_ID,
      type: 'MOVEMENT_VOID',
      quantity_grams: -1000,
      correction_of: MOVEMENT_OP_ID,
      occurred_at: LATER_TS,
    });
    const row = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT type, correction_of FROM inventory_movement WHERE op_id = ?',
      [VOID_OP_ID],
    );
    expect(row?.['type']).toBe('MOVEMENT_VOID');
    expect(row?.['correction_of']).toBe(MOVEMENT_OP_ID);
  });

  it('физическое удаление движения запрещено триггером (И-4/И-6: append-only)', async () => {
    const executor = await seededExecutor();
    await insertMovement(executor);
    await expect(executor.runAsync('DELETE FROM inventory_movement WHERE op_id = ?', [MOVEMENT_OP_ID])).rejects.toThrow(
      /append-only/,
    );
  });
});