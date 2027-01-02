/**
 * Тесты миграции 005 (Equipment, RB-EQ1): применение v4→v5 поверх
 * существующей БД с сохранением данных, состав таблиц/индексов/
 * триггеров, CHECK-ограничения схемы (version >= 1, typeof-текст),
 * FK recipe_id → recipe и equipment_id → equipment (ON DELETE
 * RESTRICT), частичный уникальный индекс активной пары (EQ-13),
 * запрет физического удаления equipment и recipe_equipment
 * (О-1/EQ-10), идемпотентность повторного runAll.
 *
 * CHECK на type_code НЕ вводится (каталог — данные релиза, RD-1/EQ-1;
 * проверка кода — доменный слой) — фиксируется тестом.
 *
 * Используется реальный SQLite (node:sqlite) — это НЕ проверка native
 * SQLCipher (подход соответствует тестам DB-слоя проекта).
 */
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { MigrationRunner } from '../src/db/migrations/runner';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';

const RECIPE_ID = '018f3b2e-7c4a-7abc-8cde-f01234567893';
const EQUIPMENT_ID = '018f3b2e-7c4a-7abc-8cde-f012345678a1';
const EQUIPMENT_ID_2 = '018f3b2e-7c4a-7abc-8cde-f012345678a2';
const LINK_ID = '018f3b2e-7c4a-7abc-8cde-f012345678b1';
const LINK_ID_2 = '018f3b2e-7c4a-7abc-8cde-f012345678b2';
const TS = '2026-12-26T10:00:00.000Z';
const LATER_TS = '2026-12-26T11:00:00.000Z';

const EQUIPMENT_COLUMNS = [
  'id',
  'type_code',
  'name',
  'manufacturer',
  'model',
  'purchased_at',
  'notes',
  'settings',
  'version',
  'created_at',
  'updated_at',
  'deleted_at',
];

const RECIPE_EQUIPMENT_COLUMNS = [
  'id',
  'recipe_id',
  'equipment_id',
  'version',
  'created_at',
  'updated_at',
  'deleted_at',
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

/** Executor с применёнными всеми миграциями (v5) и включённым FK. */
async function seededExecutor(): Promise<NodeSqliteExecutor> {
  const executor = new NodeSqliteExecutor();
  const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
  await runner.runAll();
  await executor.execAsync('PRAGMA foreign_keys = ON');
  // Рецепт для FK recipe_equipment.recipe_id (ACTIVE).
  await executor.runAsync(
    'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status,'
      + ' created_at, updated_at, version)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [RECIPE_ID, 'Рецепт', 'V60', 18, 'ACTIVE', TS, TS, 1],
  );
  return executor;
}

/** Вставляет equipment с переопределением отдельных колонок. */
function insertEquipment(
  executor: NodeSqliteExecutor,
  overrides: Record<string, string | number | null> = {},
): Promise<unknown> {
  const columns: Record<string, string | number | null> = {
    id: EQUIPMENT_ID,
    type_code: 'coffee_machine',
    name: 'Кофемашина',
    manufacturer: null,
    model: null,
    purchased_at: '2026-11-01',
    notes: null,
    settings: null,
    version: 1,
    created_at: TS,
    updated_at: TS,
    deleted_at: null,
    ...overrides,
  };
  const keys = Object.keys(columns);
  const sql = `INSERT INTO equipment (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
  return executor.runAsync(sql, keys.map((key) => columns[key]));
}

/** Вставляет recipe_equipment с переопределением отдельных колонок. */
function insertLink(
  executor: NodeSqliteExecutor,
  overrides: Record<string, string | number | null> = {},
): Promise<unknown> {
  const columns: Record<string, string | number | null> = {
    id: LINK_ID,
    recipe_id: RECIPE_ID,
    equipment_id: EQUIPMENT_ID,
    version: 1,
    created_at: TS,
    updated_at: TS,
    deleted_at: null,
    ...overrides,
  };
  const keys = Object.keys(columns);
  const sql = `INSERT INTO recipe_equipment (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
  return executor.runAsync(sql, keys.map((key) => columns[key]));
}

describe('Миграция 005 (Equipment): применение v4→v5 на существующей БД', () => {
  it('runAll поверх 001+002+003+004 с данными: user_version = 9, данные сохранены', async () => {
    const executor = new NodeSqliteExecutor();
    // Шаги 1–4: v1→v4 с реальными данными рецепта и партии.
    const runner4 = new MigrationRunner(
      executor,
      BUILT_IN_MIGRATIONS.filter((m) => m.version <= 4),
    );
    const result4 = await runner4.runAll();
    expect(result4.userVersion).toBe(4);
    await executor.runAsync(
      'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status,'
        + ' created_at, updated_at, version)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [RECIPE_ID, 'Рецепт', 'V60', 18, 'ACTIVE', TS, TS, 1],
    );
    await executor.runAsync(
      'INSERT INTO coffee_lot (id, name, purchase_weight_g, purchase_price, discount,'
        + ' shipping, currency, purchased_at, version, updated_at, deleted_at)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['018f3b2e-7c4a-7abc-8cde-f01234567890', 'Партия', 1000, 120000, 0, 0, 'RUB', TS, 1, TS, null],
    );

    // Шаги 5–6: миграции 005+006 поверх v4 (полный реестр).
    const runner5 = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    const result5 = await runner5.runAll();

    expect(result5.userVersion).toBe(9);
    expect(result5.appliedVersions).toEqual([5, 6, 7, 8, 9]);
    expect(await readUserVersion(executor)).toBe(9);

    // Данные v2/v3/v4 не затронуты.
    const recipe = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT name FROM recipe WHERE id = ?',
      [RECIPE_ID],
    );
    expect(recipe?.['name']).toBe('Рецепт');
    const lot = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT name FROM coffee_lot',
    );
    expect(lot?.['name']).toBe('Партия');

    // Новые таблицы созданы и пусты.
    expect(await tableNames(executor)).toContain('equipment');
    expect(await tableNames(executor)).toContain('recipe_equipment');
    expect(await tableNames(executor)).toContain('brew_session_equipment');
    const equipmentCount = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT COUNT(*) AS cnt FROM equipment',
    );
    expect(Number(equipmentCount?.['cnt'])).toBe(0);
    const linkCount = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT COUNT(*) AS cnt FROM recipe_equipment',
    );
    expect(Number(linkCount?.['cnt'])).toBe(0);
  });

  it('созданы таблицы equipment и recipe_equipment с ожидаемыми колонками', async () => {
    const executor = await seededExecutor();
    expect(await columnNames(executor, 'equipment')).toEqual(EQUIPMENT_COLUMNS);
    expect(await columnNames(executor, 'recipe_equipment')).toEqual(RECIPE_EQUIPMENT_COLUMNS);
  });

  it('создан частичный уникальный индекс активной пары (EQ-13)', async () => {
    const executor = await seededExecutor();
    const names = await indexNames(executor, 'recipe_equipment');
    expect(names).toContain('recipe_equipment_active_pair_unique');
  });

  it('созданы триггеры запрета физического удаления на equipment и recipe_equipment', async () => {
    const executor = await seededExecutor();
    expect(await triggerNames(executor, 'equipment')).toEqual(['equipment_no_physical_delete']);
    expect(await triggerNames(executor, 'recipe_equipment')).toEqual(['recipe_equipment_no_physical_delete']);
  });

  it('повторный runAll идемпотентен: user_version остаётся 9, appliedVersions пуст', async () => {
    const executor = await seededExecutor();
    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    const result = await runner.runAll();
    expect(result.userVersion).toBe(9);
    expect(result.appliedVersions).toEqual([]);
    expect(await readUserVersion(executor)).toBe(9);
  });
});

describe('Миграция 005: ограничения схемы equipment', () => {
  it('version: целое >= 1; 0 и float отклоняются (класс A)', async () => {
    const executor = await seededExecutor();
    await expect(insertEquipment(executor, { version: 0 })).rejects.toThrow();
    await expect(insertEquipment(executor, { version: 1.5 })).rejects.toThrow();
    await expect(insertEquipment(executor, { id: EQUIPMENT_ID_2, version: 1 })).resolves.toBeDefined();
  });

  it('typeof CHECK: BLOB в текстовой колонке отклоняется (schema-level)', async () => {
    const executor = await seededExecutor();
    // Числа приводятся affinity TEXT-колонки к тексту до CHECK (семантика SQLite),
    // поэтому schema-level typeof отклоняет только не-скалярное значение (BLOB).
    await expect(
      insertEquipment(executor, { name: new Uint8Array([1, 2, 3]) as unknown as string }),
    ).rejects.toThrow();
  });

  it('CHECK на type_code НЕ вводится: произвольный код проходит схему (О-2 — домен)', async () => {
    const executor = await seededExecutor();
    await expect(
      insertEquipment(executor, { id: EQUIPMENT_ID_2, type_code: 'custom_type' }),
    ).resolves.toBeDefined();
  });

  it('tombstone допустим: UPDATE deleted_at выполняется (UPDATE-триггера нет)', async () => {
    const executor = await seededExecutor();
    await insertEquipment(executor);
    await executor.runAsync('UPDATE equipment SET deleted_at = ? WHERE id = ?', [LATER_TS, EQUIPMENT_ID]);
    const row = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT deleted_at FROM equipment WHERE id = ?',
      [EQUIPMENT_ID],
    );
    expect(row?.['deleted_at']).toBe(LATER_TS);
  });

  it('физическое удаление equipment запрещено триггером (О-1/EQ-10)', async () => {
    const executor = await seededExecutor();
    await insertEquipment(executor);
    await expect(executor.runAsync('DELETE FROM equipment WHERE id = ?', [EQUIPMENT_ID])).rejects.toThrow(
      /физическое удаление equipment запрещено/,
    );
  });
});

describe('Миграция 005: ограничения схемы recipe_equipment (EQ-6, EQ-13, О-10)', () => {
  it('FK: связь с неизвестным recipe_id отклоняется', async () => {
    const executor = await seededExecutor();
    await insertEquipment(executor);
    await expect(
      insertLink(executor, { recipe_id: '018f3b2e-7c4a-7abc-8cde-f01234567899' }),
    ).rejects.toThrow();
  });

  it('FK: связь с неизвестным equipment_id отклоняется', async () => {
    const executor = await seededExecutor();
    await expect(
      insertLink(executor, { equipment_id: '018f3b2e-7c4a-7abc-8cde-f01234567899' }),
    ).rejects.toThrow();
  });

  it('EQ-13: повторная активная пара (recipe_id, equipment_id) отклоняется индексом', async () => {
    const executor = await seededExecutor();
    await insertEquipment(executor);
    await insertLink(executor);
    await expect(
      insertLink(executor, { id: LINK_ID_2, recipe_id: RECIPE_ID, equipment_id: EQUIPMENT_ID }),
    ).rejects.toThrow();
  });

  it('EQ-13: после tombstone связи повторное добавление пары допустимо (новый id)', async () => {
    const executor = await seededExecutor();
    await insertEquipment(executor);
    await insertLink(executor);
    await executor.runAsync('UPDATE recipe_equipment SET deleted_at = ? WHERE id = ?', [LATER_TS, LINK_ID]);
    await expect(
      insertLink(executor, { id: LINK_ID_2, recipe_id: RECIPE_ID, equipment_id: EQUIPMENT_ID }),
    ).resolves.toBeDefined();
  });

  it('version: целое >= 1; 0 и float отклоняются (класс A)', async () => {
    const executor = await seededExecutor();
    await insertEquipment(executor);
    await expect(insertLink(executor, { version: 0 })).rejects.toThrow();
    await expect(insertLink(executor, { version: 1.5 })).rejects.toThrow();
  });

  it('tombstone связи допустим: UPDATE deleted_at выполняется', async () => {
    const executor = await seededExecutor();
    await insertEquipment(executor);
    await insertLink(executor);
    await executor.runAsync('UPDATE recipe_equipment SET deleted_at = ? WHERE id = ?', [LATER_TS, LINK_ID]);
    const row = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT deleted_at FROM recipe_equipment WHERE id = ?',
      [LINK_ID],
    );
    expect(row?.['deleted_at']).toBe(LATER_TS);
  });

  it('физическое удаление связи запрещено триггером (EQ-13)', async () => {
    const executor = await seededExecutor();
    await insertEquipment(executor);
    await insertLink(executor);
    await expect(executor.runAsync('DELETE FROM recipe_equipment WHERE id = ?', [LINK_ID])).rejects.toThrow(
      /физическое удаление recipe_equipment запрещено/,
    );
  });

  it('FK ON DELETE RESTRICT: удаление equipment с активной связью заблокировано', async () => {
    const executor = await seededExecutor();
    await insertEquipment(executor);
    await insertLink(executor);
    await expect(executor.runAsync('DELETE FROM equipment WHERE id = ?', [EQUIPMENT_ID])).rejects.toThrow();
  });
});