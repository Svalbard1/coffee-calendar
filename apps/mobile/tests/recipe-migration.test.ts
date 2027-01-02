/**
 * Тесты миграции 002 (Recipe-домен, RB-1) поверх миграции 001.
 *
 * Использует реальную SQLite (node:sqlite) — проверяет фактическую SQL
 * семантику: применение 001→002, идемпотентность, rollback при ошибке
 * миграции, ограничения схемы (PK (recipe_id, position), FK ON DELETE
 * RESTRICT, CHECK-ограничения доменных инвариантов, BEFORE DELETE-триггер,
 * запрещающий физическое удаление Recipe). Это НЕ проверка native SQLCipher:
 * шифрование в этих тестах не задействуется
 * (соответствует принятому в проекте подходу к тестам DB-слоя на Node SQLite).
 */
import { MigrationFailedError } from '../src/db/errors';
import { MigrationRunner } from '../src/db/migrations/runner';
import type { Migration } from '../src/db/migrations/runner';
import { infrastructureMetaMigration } from '../src/db/migrations/001-infrastructure-meta';
import { recipesMigration } from '../src/db/migrations/002-recipes';
import { brewSessionMigration } from '../src/db/migrations/003-brew-session';
import { inventoryMigration } from '../src/db/migrations/004-inventory';
import { equipmentMigration } from '../src/db/migrations/005-equipment';
import { brewSessionEquipmentMigration } from '../src/db/migrations/006-brew-session-equipment';
import { brewLogCoffeeConsumptionMigration } from '../src/db/migrations/007-brew-log-coffee-consumption';
import { brewSessionCostMigration } from '../src/db/migrations/008-brew-session-cost';
import { maintenanceMigration } from '../src/db/migrations/009-maintenance';
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';

const RECIPE_COLUMNS = [
  'id',
  'name',
  'method_code',
  'dose_per_serving_g',
  'status',
  'created_at',
  'updated_at',
  'version',
  'description',
  'default_servings',
  'water_ml',
  'brew_time_s',
  'water_temp_c',
  'grind_size',
  'method_params',
  'notes',
  'deleted_at',
];

const INGREDIENT_COLUMNS = [
  'recipe_id',
  'position',
  'ingredient_type',
  'label',
  'share_bps',
  'quantity',
  'unit',
];

async function readUserVersion(executor: NodeSqliteExecutor): Promise<number> {
  const row = await executor.getFirstAsync<Record<string, unknown>>('PRAGMA user_version');
  return Number(row === null ? 0 : row['user_version']);
}

async function tableNames(executor: NodeSqliteExecutor): Promise<string[]> {
  const rows = await executor.getAllAsync<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  );
  return rows.map((row) => row.name).sort();
}

async function columnNames(executor: NodeSqliteExecutor, table: string): Promise<string[]> {
  const rows = await executor.getAllAsync<{ name: string }>(`PRAGMA table_info(${table})`);
  return rows.map((row) => row.name);
}

describe('Миграция 002 (Recipe): применение v1→v2', () => {
  it('реестр BUILT_IN_MIGRATIONS содержит 001–009 в порядке возрастания версий', () => {
    expect(BUILT_IN_MIGRATIONS.map((migration) => migration.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(BUILT_IN_MIGRATIONS).toContain(infrastructureMetaMigration);
    expect(BUILT_IN_MIGRATIONS).toContain(recipesMigration);
    expect(BUILT_IN_MIGRATIONS).toContain(brewSessionMigration);
    expect(BUILT_IN_MIGRATIONS).toContain(inventoryMigration);
    expect(BUILT_IN_MIGRATIONS).toContain(equipmentMigration);
    expect(BUILT_IN_MIGRATIONS).toContain(brewSessionEquipmentMigration);
    expect(BUILT_IN_MIGRATIONS).toContain(brewLogCoffeeConsumptionMigration);
    expect(BUILT_IN_MIGRATIONS).toContain(brewSessionCostMigration);
    expect(BUILT_IN_MIGRATIONS).toContain(maintenanceMigration);
  });

  it('runAll поверх 001: user_version = 9, все миграции применены', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);

    const result = await runner.runAll();

    expect(result.userVersion).toBe(9);
    expect(result.appliedVersions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(await readUserVersion(executor)).toBe(9);
  });

  it('созданы таблицы recipe и recipe_ingredient с ожидаемыми колонками', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    await runner.runAll();

    // 003 добавляет brew_session, recipe_snapshot, recipe_snapshot_ingredient, brew_void;
    // 004 добавляет coffee_lot и inventory_movement;
    // 005 добавляет equipment и recipe_equipment (RB-EQ1);
    // 006 добавляет brew_session_equipment (RB-EQ3);
    // 007 добавляет brew_log_coffee_consumption (RB-CONS1);
    // 008 добавляет calculated_cost в brew_session (RB-FIN1);
    // 009 добавляет maintenance_rule/event/void (RB-MNT1).
    expect(await tableNames(executor)).toEqual([
      'brew_log_coffee_consumption',
      'brew_session',
      'brew_session_equipment',
      'brew_void',
      'coffee_lot',
      'equipment',
      'infrastructure_meta',
      'inventory_movement',
      'maintenance_event',
      'maintenance_rule',
      'maintenance_void',
      'recipe',
      'recipe_equipment',
      'recipe_ingredient',
      'recipe_snapshot',
      'recipe_snapshot_ingredient',
    ]);
    expect(await columnNames(executor, 'recipe')).toEqual(RECIPE_COLUMNS);
    expect(await columnNames(executor, 'recipe_ingredient')).toEqual(INGREDIENT_COLUMNS);
  });

  it('смысл 001 не изменён: infrastructure_meta с базовой меткой на месте', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    await runner.runAll();

    const rows = await executor.getAllAsync<Record<string, string>>(
      'SELECT meta_key, meta_value FROM infrastructure_meta ORDER BY meta_key',
    );
    expect(rows).toEqual([{ meta_key: 'schema_baseline', meta_value: 'stage-4.1-foundation' }]);
  });

  it('повторный runAll идемпотентен: user_version остаётся 9, метка не дублируется', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    await runner.runAll();

    const second = await runner.runAll();

    expect(second.appliedVersions).toEqual([]);
    expect(second.userVersion).toBe(9);
    const count = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT COUNT(*) AS cnt FROM infrastructure_meta',
    );
    expect(Number(count === null ? -1 : count['cnt'])).toBe(1);
  });
});

describe('Миграция 002 (Recipe): rollback при ошибке миграции', () => {
  it('ошибка в миграции 002: 001 закоммичена, DDL 002 откачен, user_version = 1', async () => {
    const executor = new NodeSqliteExecutor();
    const brokenMigration: Migration = {
      version: 2,
      async up(target): Promise<void> {
        // Частичный DDL до ошибки — должен быть откачен вместе с user_version.
        await target.execAsync('CREATE TABLE recipe (id TEXT PRIMARY KEY NOT NULL)');
        await target.execAsync('CREATE TABLE half_done (x TEXT)');
        throw new Error('deliberate migration failure');
      },
    };
    const runner = new MigrationRunner(executor, [infrastructureMetaMigration, brokenMigration]);

    const error = await runner.runAll().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MigrationFailedError);
    expect(await readUserVersion(executor)).toBe(1);
    // Таблицы 002 (и реальная, и половинчатая) отсутствуют — DDL откачен.
    expect(await tableNames(executor)).toEqual(['infrastructure_meta']);
    // 001 закоммичена и не затронута.
    const meta = await executor.getFirstAsync<Record<string, string>>(
      "SELECT meta_value FROM infrastructure_meta WHERE meta_key = 'schema_baseline'",
    );
    expect(meta?.['meta_value']).toBe('stage-4.1-foundation');
  });

  it('ошибка после полного DDL 002: обе таблицы откачены, user_version = 1', async () => {
    const executor = new NodeSqliteExecutor();
    const brokenMigration: Migration = {
      version: 2,
      async up(target): Promise<void> {
        // Полный DDL реальной 002, затем ошибка — обе таблицы должны быть откачены.
        await target.execAsync('CREATE TABLE recipe (id TEXT PRIMARY KEY NOT NULL)');
        await target.execAsync('CREATE TABLE recipe_ingredient (recipe_id TEXT NOT NULL)');
        throw new Error('failure after full DDL');
      },
    };
    const runner = new MigrationRunner(executor, [infrastructureMetaMigration, brokenMigration]);

    const error = await runner.runAll().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MigrationFailedError);
    expect(await readUserVersion(executor)).toBe(1);
    expect(await tableNames(executor)).toEqual(['infrastructure_meta']);
  });
});

describe('Миграция 002 (Recipe): ограничения схемы', () => {
  it('PK (recipe_id, position): дублирующая позиция отклоняется', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    await runner.runAll();
    await executor.execAsync('PRAGMA foreign_keys = ON');

    await executor.runAsync(
      'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status, created_at, updated_at, version)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ['018f3b2e-7c4a-7abc-8cde-f01234567890', 'Рецепт', 'brew_method_v60', 18, 'ACTIVE',
        '2026-12-25T10:00:00.000Z', '2026-12-25T10:00:00.000Z', 1],
    );
    await executor.runAsync(
      'INSERT INTO recipe_ingredient (recipe_id, position, ingredient_type, share_bps)'
        + ' VALUES (?, ?, ?, ?)',
      ['018f3b2e-7c4a-7abc-8cde-f01234567890', 1, 'COFFEE', 10000],
    );

    await expect(executor.runAsync(
      'INSERT INTO recipe_ingredient (recipe_id, position, ingredient_type, share_bps)'
        + ' VALUES (?, ?, ?, ?)',
      ['018f3b2e-7c4a-7abc-8cde-f01234567890', 1, 'COFFEE', 10000],
    )).rejects.toThrow();
  });

  it('FK: ингредиент с неизвестным recipe_id отклоняется', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    await runner.runAll();
    await executor.execAsync('PRAGMA foreign_keys = ON');

    await expect(executor.runAsync(
      'INSERT INTO recipe_ingredient (recipe_id, position, ingredient_type, share_bps)'
        + ' VALUES (?, ?, ?, ?)',
      ['00000000-0000-7000-8000-000000000000', 1, 'COFFEE', 10000],
    )).rejects.toThrow();
  });

  it('физическое удаление Recipe отклоняется триггером: и с живыми ингредиентами, и после их удаления', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    await runner.runAll();
    await executor.execAsync('PRAGMA foreign_keys = ON');

    const recipeId = '018f3b2e-7c4a-7abc-8cde-f01234567890';
    await executor.runAsync(
      'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status, created_at, updated_at, version)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [recipeId, 'Рецепт', 'brew_method_v60', 18, 'ACTIVE',
        '2026-12-25T10:00:00.000Z', '2026-12-25T10:00:00.000Z', 1],
    );
    await executor.runAsync(
      'INSERT INTO recipe_ingredient (recipe_id, position, ingredient_type, share_bps)'
        + ' VALUES (?, ?, ?, ?)',
      [recipeId, 1, 'COFFEE', 10000],
    );

    // BEFORE DELETE-триггер прерывает удаление независимо от ингредиентов
    // (FK ON DELETE RESTRICT остаётся в схеме как defense-in-depth, но
    // триггер срабатывает раньше и блокирует безусловно).
    await expect(executor.runAsync('DELETE FROM recipe WHERE id = ?', [recipeId])).rejects.toThrow();
    // Даже после удаления ингредиентов физическое удаление отклоняется (§2.2).
    await executor.runAsync('DELETE FROM recipe_ingredient WHERE recipe_id = ?', [recipeId]);
    await expect(executor.runAsync('DELETE FROM recipe WHERE id = ?', [recipeId])).rejects.toThrow();
  });
});

describe('Миграция 002 (Recipe): CHECK-ограничения схемы (F1)', () => {
  const RECIPE_ID = '018f3b2e-7c4a-7abc-8cde-f01234567890';

  /** Вставляет строку recipe с переопределением отдельных колонок. */
  function insertRecipe(
    executor: NodeSqliteExecutor,
    overrides: Record<string, string | number | null> = {},
  ): Promise<unknown> {
    const columns: Record<string, string | number | null> = {
      id: RECIPE_ID,
      name: 'Рецепт',
      method_code: 'brew_method_v60',
      dose_per_serving_g: 18,
      status: 'ACTIVE',
      created_at: '2026-12-25T10:00:00.000Z',
      updated_at: '2026-12-25T10:00:00.000Z',
      version: 1,
      ...overrides,
    };
    const keys = Object.keys(columns);
    const sql = `INSERT INTO recipe (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
    return executor.runAsync(sql, keys.map((key) => columns[key]));
  }

  /** Вставляет строку recipe_ingredient с переопределением отдельных колонок. */
  function insertIngredient(
    executor: NodeSqliteExecutor,
    overrides: Record<string, string | number | null> = {},
  ): Promise<unknown> {
    const columns: Record<string, string | number | null> = {
      recipe_id: RECIPE_ID,
      position: 1,
      ingredient_type: 'COFFEE',
      share_bps: 10000,
      ...overrides,
    };
    const keys = Object.keys(columns);
    const sql = `INSERT INTO recipe_ingredient (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
    return executor.runAsync(sql, keys.map((key) => columns[key]));
  }

  /** Executor с применёнными 001+002, FK включены и есть валидный рецепт. */
  async function seededExecutor(): Promise<NodeSqliteExecutor> {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    await runner.runAll();
    await executor.execAsync('PRAGMA foreign_keys = ON');
    await insertRecipe(executor);
    return executor;
  }

  it('status: допустимы только ACTIVE/ARCHIVED; DELETED отклоняется (INSERT и UPDATE)', async () => {
    const executor = await seededExecutor();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}1`, status: 'DELETED' })).rejects.toThrow();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}2`, status: 'ACTIVE' })).resolves.toBeDefined();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}3`, status: 'ARCHIVED' })).resolves.toBeDefined();
    await expect(
      executor.runAsync('UPDATE recipe SET status = ? WHERE id = ?', ['DELETED', RECIPE_ID]),
    ).rejects.toThrow();
  });

  it('dose_per_serving_g и version: целые ≥ 1; 0, отрицательное и float отклоняются', async () => {
    const executor = await seededExecutor();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}4`, dose_per_serving_g: 0 })).rejects.toThrow();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}5`, dose_per_serving_g: -5 })).rejects.toThrow();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}6`, dose_per_serving_g: 18.5 })).rejects.toThrow();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}7`, dose_per_serving_g: 1 })).resolves.toBeDefined();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}8`, version: 0 })).rejects.toThrow();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}9`, version: 1.5 })).rejects.toThrow();
    await expect(insertRecipe(executor, { id: '018f3b2e-7c4a-7abc-8cde-f0123456789a', version: 2 })).resolves.toBeDefined();
  });

  it('nullable-целые: NULL или целое ≥ 1; default_servings/water_ml/brew_time_s', async () => {
    const executor = await seededExecutor();
    // NULL допустим (колонки опциональны).
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}b`, default_servings: null, water_ml: null, brew_time_s: null })).resolves.toBeDefined();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}c`, default_servings: 2, water_ml: 240, brew_time_s: 30 })).resolves.toBeDefined();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}d`, default_servings: 0 })).rejects.toThrow();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}e`, water_ml: -1 })).rejects.toThrow();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}f`, brew_time_s: 0.5 })).rejects.toThrow();
  });

  it('water_temp_c: NULL или целое 0..100 (границы включительно)', async () => {
    const executor = await seededExecutor();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}1`, water_temp_c: 0 })).resolves.toBeDefined();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}2`, water_temp_c: 100 })).resolves.toBeDefined();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}3`, water_temp_c: null })).resolves.toBeDefined();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}4`, water_temp_c: -1 })).rejects.toThrow();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}5`, water_temp_c: 101 })).rejects.toThrow();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}6`, water_temp_c: 92.5 })).rejects.toThrow();
  });

  it('ingredient_type и unit: допустимые значения; прочее отклоняется', async () => {
    const executor = await seededExecutor();
    await expect(insertIngredient(executor, { position: 2, ingredient_type: 'WATER' })).rejects.toThrow();
    await expect(insertIngredient(executor, { position: 3, ingredient_type: 'MILK', quantity: 100, unit: 'OZ', share_bps: null })).rejects.toThrow();
    // Все три типа с корректным сочетанием полей проходят.
    await expect(insertIngredient(executor, { position: 4, ingredient_type: 'MILK', quantity: 100, unit: 'ML', share_bps: null })).resolves.toBeDefined();
    await expect(insertIngredient(executor, { position: 5, ingredient_type: 'OTHER', quantity: 5, unit: 'G', share_bps: null })).resolves.toBeDefined();
    await expect(insertIngredient(executor, { position: 6, ingredient_type: 'COFFEE', share_bps: 5000 })).resolves.toBeDefined();
  });

  it('position/share_bps/quantity: целые ≥ 1; float и 0 отклоняются', async () => {
    const executor = await seededExecutor();
    await expect(insertIngredient(executor, { position: 0 })).rejects.toThrow();
    await expect(insertIngredient(executor, { position: -1 })).rejects.toThrow();
    await expect(insertIngredient(executor, { position: 7.5 })).rejects.toThrow();
    await expect(insertIngredient(executor, { position: 8, share_bps: 0 })).rejects.toThrow();
    await expect(insertIngredient(executor, { position: 9, share_bps: 10000.5 })).rejects.toThrow();
    await expect(insertIngredient(executor, { position: 10, ingredient_type: 'MILK', quantity: 0, unit: 'ML', share_bps: null })).rejects.toThrow();
    await expect(insertIngredient(executor, { position: 11, ingredient_type: 'MILK', quantity: 100.5, unit: 'ML', share_bps: null })).rejects.toThrow();
    await expect(insertIngredient(executor, { position: 12, ingredient_type: 'MILK', quantity: 1, unit: 'ML', share_bps: null })).resolves.toBeDefined();
  });

  it('share_bps: верхняя граница 10000 — 10001 отклоняется; 1 и 10000 проходят', async () => {
    const executor = await seededExecutor();
    await expect(insertIngredient(executor, { position: 2, share_bps: 10001 })).rejects.toThrow();
    await expect(insertIngredient(executor, { position: 3, share_bps: 1 })).resolves.toBeDefined();
    await expect(insertIngredient(executor, { position: 4, share_bps: 10000 })).resolves.toBeDefined();
  });

  it('grind_size: NULL или FINE/MEDIUM_FINE/MEDIUM/MEDIUM_COARSE/COARSE; неизвестное отклоняется', async () => {
    const executor = await seededExecutor();
    const validValues: Array<[string, string | null]> = [
      ['g1', 'FINE'],
      ['g2', 'MEDIUM_FINE'],
      ['g3', 'MEDIUM'],
      ['g4', 'MEDIUM_COARSE'],
      ['g5', 'COARSE'],
      ['g6', null],
    ];
    for (const [suffix, value] of validValues) {
      await expect(
        insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}${suffix}`, grind_size: value }),
      ).resolves.toBeDefined();
    }
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}x1`, grind_size: 'EXTRA_FINE' })).rejects.toThrow();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}x2`, grind_size: 'medium' })).rejects.toThrow();
    await expect(insertRecipe(executor, { id: `${RECIPE_ID.slice(0, -1)}x3`, grind_size: 'FINE_GRIND' })).rejects.toThrow();
  });

  it('tombstone через UPDATE deleted_at разрешён триггером; строка остаётся в таблице', async () => {
    const executor = await seededExecutor();
    await expect(
      executor.runAsync(
        'UPDATE recipe SET deleted_at = ? WHERE id = ?',
        ['2026-12-25T12:00:00.000Z', RECIPE_ID],
      ),
    ).resolves.toBeDefined();

    const row = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT deleted_at FROM recipe WHERE id = ?',
      [RECIPE_ID],
    );
    expect(row?.['deleted_at']).toBe('2026-12-25T12:00:00.000Z');

    // Физическое удаление по-прежнему отклоняется: tombstone — единственный путь.
    await expect(executor.runAsync('DELETE FROM recipe WHERE id = ?', [RECIPE_ID])).rejects.toThrow();
  });

  it('сочетание COFFEE/MILK/OTHER: quantity/share_bps/unit только по типу (§2.4)', async () => {
    const executor = await seededExecutor();
    // COFFEE: share_bps обязателен; quantity/unit запрещены.
    await expect(insertIngredient(executor, { position: 2, ingredient_type: 'COFFEE', share_bps: null })).rejects.toThrow();
    await expect(insertIngredient(executor, { position: 3, ingredient_type: 'COFFEE', share_bps: 5000, quantity: 10 })).rejects.toThrow();
    await expect(insertIngredient(executor, { position: 4, ingredient_type: 'COFFEE', share_bps: 5000, unit: 'G' })).rejects.toThrow();
    // MILK/OTHER: quantity+unit обязательны; share_bps запрещён.
    await expect(insertIngredient(executor, { position: 5, ingredient_type: 'MILK', quantity: null, unit: 'ML', share_bps: null })).rejects.toThrow();
    await expect(insertIngredient(executor, { position: 6, ingredient_type: 'MILK', quantity: 100, unit: null, share_bps: null })).rejects.toThrow();
    await expect(insertIngredient(executor, { position: 7, ingredient_type: 'MILK', quantity: 100, unit: 'ML', share_bps: 5000 })).rejects.toThrow();
    await expect(insertIngredient(executor, { position: 8, ingredient_type: 'OTHER', quantity: null, unit: null, share_bps: 5000 })).rejects.toThrow();
  });

  it('штатная запись проходит CHECK: полный рецепт с валидными значениями всех колонок', async () => {
    const executor = await seededExecutor();
    // Рецепт со всеми опциональными колонками (валидные значения).
    await expect(insertRecipe(executor, {
      id: '018f3b2e-7c4a-7abc-8cde-f012345678ff',
      name: 'Полный рецепт',
      method_code: 'brew_method_espresso',
      dose_per_serving_g: 18,
      status: 'ARCHIVED',
      version: 3,
      description: 'Описание',
      default_servings: 2,
      water_ml: 240,
      brew_time_s: 30,
      water_temp_c: 93,
      grind_size: 'MEDIUM_FINE',
      method_params: '{"yield_g": 36}',
      notes: 'Заметки',
    })).resolves.toBeDefined();
    // Состав из всех трёх типов с корректными сочетаниями полей (§2.4).
    await expect(insertIngredient(executor, { recipe_id: '018f3b2e-7c4a-7abc-8cde-f012345678ff', position: 1, ingredient_type: 'COFFEE', share_bps: 9000 })).resolves.toBeDefined();
    await expect(insertIngredient(executor, { recipe_id: '018f3b2e-7c4a-7abc-8cde-f012345678ff', position: 2, ingredient_type: 'MILK', quantity: 100, unit: 'ML', share_bps: null })).resolves.toBeDefined();
    await expect(insertIngredient(executor, { recipe_id: '018f3b2e-7c4a-7abc-8cde-f012345678ff', position: 3, ingredient_type: 'OTHER', quantity: 5, unit: 'G', share_bps: null })).resolves.toBeDefined();
    const count = await executor.getFirstAsync<Record<string, unknown>>(
      "SELECT COUNT(*) AS cnt FROM recipe_ingredient WHERE recipe_id = '018f3b2e-7c4a-7abc-8cde-f012345678ff'",
    );
    expect(Number(count === null ? -1 : count['cnt'])).toBe(3);
  });
});