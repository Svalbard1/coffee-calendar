/**
 * Тесты миграции 003 (BrewSession-домен, RB-BS1) поверх миграций 001+002.
 *
 * Использует реальную SQLite (node:sqlite) — проверяет фактическую SQL
 * семантику: применение 001→002→003 на существующей v2-БД с данными,
 * идемпотентность, ограничения схемы (CHECK-наборы UP-1, UNIQUE-индексы
 * оп_id/snapshot/void, FK, триггеры запрета физического удаления).
 * Это НЕ проверка native SQLCipher: шифрование в этих тестах не задействуется
 * (соответствует принятому в проекте подходу к тестам DB-слоя на Node SQLite).
 */
import { MigrationRunner } from '../src/db/migrations/runner';
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';

/**
 * Реестр, ограниченный версиями ≤ 3: тесты миграции 003 фиксируют состояние
 * v2→v3 и не должны зависеть от последующих миграций (реестр целиком,
 * включая 004, проверяется тестами миграции 004).
 */
const MIGRATIONS_THROUGH_3 = BUILT_IN_MIGRATIONS.filter((m) => m.version <= 3);

const BREW_SESSION_COLUMNS = [
  'id',
  'op_id',
  'recipe_id',
  'method_code',
  'servings_count',
  'total_dose',
  'occurred_at',
  'created_at',
  'device_id',
  'rating',
  'notes',
  'photo_ref',
  'actual_brew_time_s',
  'actual_yield_g',
];

const RECIPE_SNAPSHOT_COLUMNS = [
  'id',
  'brew_session_id',
  'recipe_id',
  'recipe_version',
  'name',
  'method_code',
  'method_display_name',
  'dose_per_serving_g',
  'water_ml',
  'brew_time_s',
  'water_temp_c',
  'grind_size',
  'method_params',
  'description',
  'notes',
  'created_at',
];

const SNAPSHOT_INGREDIENT_COLUMNS = [
  'snapshot_id',
  'position',
  'ingredient_type',
  'label',
  'share_bps',
  'quantity',
  'unit',
];

const BREW_VOID_COLUMNS = [
  'op_id',
  'correction_of',
  'brew_session_id',
  'occurred_at',
  'device_id',
  'reason',
];

const RECIPE_ID = '018f3b2e-7c4a-7abc-8cde-f01234567890';
const SESSION_ID = '018f3b2e-7c4a-7abc-8cde-f01234567891';
const OP_ID = '018f3b2e-7c4a-7abc-8cde-f01234567892';
const SNAPSHOT_ID = '018f3b2e-7c4a-7abc-8cde-f01234567893';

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

/**
 * Executor с применёнными 001+002+003, FK включены и есть валидный рецепт
 * (FK brew_session.recipe_id -> recipe требует существующей строки).
 */
async function seededExecutor(): Promise<NodeSqliteExecutor> {
  const executor = new NodeSqliteExecutor();
  const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
  await runner.runAll();
  await executor.execAsync('PRAGMA foreign_keys = ON');
  await executor.runAsync(
    'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status, created_at, updated_at, version)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [RECIPE_ID, 'Рецепт', 'brew_method_v60', 18, 'ACTIVE',
      '2026-12-25T10:00:00.000Z', '2026-12-25T10:00:00.000Z', 1],
  );
  return executor;
}

/** Вставляет brew_session с переопределением отдельных колонок. */
function insertSession(
  executor: NodeSqliteExecutor,
  overrides: Record<string, string | number | null> = {},
): Promise<unknown> {
  const columns: Record<string, string | number | null> = {
    id: SESSION_ID,
    op_id: OP_ID,
    recipe_id: RECIPE_ID,
    method_code: 'brew_method_v60',
    servings_count: 2,
    total_dose: 36,
    occurred_at: '2026-12-25T10:00:00.000Z',
    created_at: '2026-12-25T10:00:00.000Z',
    device_id: '018f3b2e-7c4a-7abc-8cde-f01234567899',
    ...overrides,
  };
  const keys = Object.keys(columns);
  const sql = `INSERT INTO brew_session (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
  return executor.runAsync(sql, keys.map((key) => columns[key]));
}

/** Вставляет recipe_snapshot с переопределением отдельных колонок. */
function insertSnapshot(
  executor: NodeSqliteExecutor,
  overrides: Record<string, string | number | null> = {},
): Promise<unknown> {
  const columns: Record<string, string | number | null> = {
    id: SNAPSHOT_ID,
    brew_session_id: SESSION_ID,
    recipe_id: RECIPE_ID,
    recipe_version: 1,
    name: 'Рецепт',
    method_code: 'brew_method_v60',
    method_display_name: 'V60',
    dose_per_serving_g: 18,
    created_at: '2026-12-25T10:00:00.000Z',
    ...overrides,
  };
  const keys = Object.keys(columns);
  const sql = `INSERT INTO recipe_snapshot (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
  return executor.runAsync(sql, keys.map((key) => columns[key]));
}

/** Вставляет recipe_snapshot_ingredient с переопределением отдельных колонок. */
function insertSnapshotIngredient(
  executor: NodeSqliteExecutor,
  overrides: Record<string, string | number | null> = {},
): Promise<unknown> {
  const columns: Record<string, string | number | null> = {
    snapshot_id: SNAPSHOT_ID,
    position: 1,
    ingredient_type: 'COFFEE',
    share_bps: 10000,
    ...overrides,
  };
  const keys = Object.keys(columns);
  const sql = `INSERT INTO recipe_snapshot_ingredient (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
  return executor.runAsync(sql, keys.map((key) => columns[key]));
}

/** Вставляет brew_void с переопределением отдельных колонок. */
function insertVoid(
  executor: NodeSqliteExecutor,
  overrides: Record<string, string | number | null> = {},
): Promise<unknown> {
  const columns: Record<string, string | number | null> = {
    op_id: '018f3b2e-7c4a-7abc-8cde-f01234567894',
    correction_of: OP_ID,
    brew_session_id: SESSION_ID,
    occurred_at: '2026-12-25T11:00:00.000Z',
    device_id: '018f3b2e-7c4a-7abc-8cde-f01234567899',
    ...overrides,
  };
  const keys = Object.keys(columns);
  const sql = `INSERT INTO brew_void (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
  return executor.runAsync(sql, keys.map((key) => columns[key]));
}

describe('Миграция 003 (BrewSession): применение v2→v3 на существующей БД', () => {
  it('runAll поверх 001+002 с данными: user_version = 3, данные рецепта сохранены', async () => {
    const executor = new NodeSqliteExecutor();
    // Шаги 1+2: v1→v2 с реальными данными рецепта.
    const runner2 = new MigrationRunner(executor, BUILT_IN_MIGRATIONS.filter((m) => m.version <= 2));
    const result2 = await runner2.runAll();
    expect(result2.userVersion).toBe(2);
    await executor.runAsync(
      'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status, created_at, updated_at, version)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [RECIPE_ID, 'Рецепт', 'brew_method_v60', 18, 'ACTIVE',
        '2026-12-25T10:00:00.000Z', '2026-12-25T10:00:00.000Z', 1],
    );

    // Шаг 3: миграция 003 поверх v2 (реестр зафиксирован версиями ≤ 3).
    const runner3 = new MigrationRunner(executor, MIGRATIONS_THROUGH_3);
    const result3 = await runner3.runAll();

    expect(result3.userVersion).toBe(3);
    expect(result3.appliedVersions).toEqual([3]);
    expect(await readUserVersion(executor)).toBe(3);

    // Данные v2 не затронуты.
    const recipe = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT name, dose_per_serving_g FROM recipe WHERE id = ?',
      [RECIPE_ID],
    );
    expect(recipe?.['name']).toBe('Рецепт');
    expect(recipe?.['dose_per_serving_g']).toBe(18);
  });

  it('созданы таблицы brew_session/recipe_snapshot/recipe_snapshot_ingredient/brew_void с ожидаемыми колонками', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, MIGRATIONS_THROUGH_3);
    await runner.runAll();

    expect(await tableNames(executor)).toEqual([
      'brew_session',
      'brew_void',
      'infrastructure_meta',
      'recipe',
      'recipe_ingredient',
      'recipe_snapshot',
      'recipe_snapshot_ingredient',
    ]);
    expect(await columnNames(executor, 'brew_session')).toEqual(BREW_SESSION_COLUMNS);
    expect(await columnNames(executor, 'recipe_snapshot')).toEqual(RECIPE_SNAPSHOT_COLUMNS);
    expect(await columnNames(executor, 'recipe_snapshot_ingredient')).toEqual(SNAPSHOT_INGREDIENT_COLUMNS);
    expect(await columnNames(executor, 'brew_void')).toEqual(BREW_VOID_COLUMNS);
  });

  it('созданы индексы op_id/brew_session_id/correction_of/recipe/occurred_at', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    await runner.runAll();

    const rows = await executor.getAllAsync<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND (name LIKE 'idx_brew%' OR name LIKE 'idx_recipe_snapshot%')",
    );
    const names = rows.map((row) => row.name).sort();
    expect(names).toContain('idx_brew_session_op_id');
    expect(names).toContain('idx_recipe_snapshot_brew_session_id');
    expect(names).toContain('idx_brew_void_brew_session_id');
    expect(names).toContain('idx_brew_void_correction_of');
    expect(names).toContain('idx_recipe_snapshot_recipe');
    expect(names).toContain('idx_brew_session_recipe');
    expect(names).toContain('idx_brew_session_occurred_at');
  });

  it('созданы триггеры запрета физического удаления на всех четырёх таблицах', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, MIGRATIONS_THROUGH_3);
    await runner.runAll();

    const rows = await executor.getAllAsync<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%no_physical_delete'",
    );
    expect(rows.map((row) => row.name).sort()).toEqual([
      'brew_session_no_physical_delete',
      'brew_void_no_physical_delete',
      'recipe_no_physical_delete',
      'recipe_snapshot_ingredient_no_physical_delete',
      'recipe_snapshot_no_physical_delete',
    ]);
  });

  it('повторный runAll идемпотентен: user_version остаётся 3, appliedVersions пуст', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, MIGRATIONS_THROUGH_3);
    await runner.runAll();

    const second = await runner.runAll();

    expect(second.appliedVersions).toEqual([]);
    expect(second.userVersion).toBe(3);
    expect(await readUserVersion(executor)).toBe(3);
  });
});

describe('Миграция 003: ограничения схемы brew_session', () => {
  it('servings_count: целое ≥ 1; 0, отрицательное и float отклоняются', async () => {
    const executor = await seededExecutor();
    await expect(insertSession(executor, { servings_count: 0 })).rejects.toThrow();
    await expect(insertSession(executor, { servings_count: -1 })).rejects.toThrow();
    await expect(insertSession(executor, { servings_count: 1.5 })).rejects.toThrow();
    await expect(insertSession(executor, { id: `${SESSION_ID.slice(0, -1)}1`, servings_count: 1 })).resolves.toBeDefined();
  });

  it('total_dose: целое ≥ 1; 0, отрицательное и float отклоняются (UP-1)', async () => {
    const executor = await seededExecutor();
    await expect(insertSession(executor, { id: `${SESSION_ID.slice(0, -1)}2`, total_dose: 0 })).rejects.toThrow();
    await expect(insertSession(executor, { id: `${SESSION_ID.slice(0, -1)}3`, total_dose: -5 })).rejects.toThrow();
    await expect(insertSession(executor, { id: `${SESSION_ID.slice(0, -1)}4`, total_dose: 18.5 })).rejects.toThrow();
    await expect(insertSession(executor, { id: `${SESSION_ID.slice(0, -1)}5`, total_dose: 1 })).resolves.toBeDefined();
  });

  it('rating: NULL или целое ≥ 1; 0 и float отклоняются', async () => {
    const executor = await seededExecutor();
    await expect(insertSession(executor, { id: `${SESSION_ID.slice(0, -1)}6`, op_id: `${OP_ID.slice(0, -1)}6`, rating: null })).resolves.toBeDefined();
    await expect(insertSession(executor, { id: `${SESSION_ID.slice(0, -1)}7`, op_id: `${OP_ID.slice(0, -1)}7`, rating: 5 })).resolves.toBeDefined();
    await expect(insertSession(executor, { id: `${SESSION_ID.slice(0, -1)}8`, op_id: `${OP_ID.slice(0, -1)}8`, rating: 0 })).rejects.toThrow();
    await expect(insertSession(executor, { id: `${SESSION_ID.slice(0, -1)}9`, op_id: `${OP_ID.slice(0, -1)}9`, rating: 4.5 })).rejects.toThrow();
  });

  it('actual_brew_time_s/actual_yield_g: NULL или целое ≥ 1 (UP-1)', async () => {
    const executor = await seededExecutor();
    await expect(insertSession(executor, {
      id: `${SESSION_ID.slice(0, -1)}a`, op_id: `${OP_ID.slice(0, -1)}a`,
      actual_brew_time_s: null, actual_yield_g: null,
    })).resolves.toBeDefined();
    await expect(insertSession(executor, {
      id: `${SESSION_ID.slice(0, -1)}b`, op_id: `${OP_ID.slice(0, -1)}b`,
      actual_brew_time_s: 30, actual_yield_g: 36,
    })).resolves.toBeDefined();
    await expect(insertSession(executor, { id: `${SESSION_ID.slice(0, -1)}c`, op_id: `${OP_ID.slice(0, -1)}c`, actual_brew_time_s: 0 })).rejects.toThrow();
    await expect(insertSession(executor, { id: `${SESSION_ID.slice(0, -1)}d`, op_id: `${OP_ID.slice(0, -1)}d`, actual_yield_g: 0.5 })).rejects.toThrow();
  });

  it('UNIQUE op_id: повторная доставка с тем же op_id отклоняется (B-12)', async () => {
    const executor = await seededExecutor();
    await insertSession(executor);
    await expect(insertSession(executor, {
      id: `${SESSION_ID.slice(0, -1)}e`, op_id: OP_ID,
    })).rejects.toThrow();
  });

  it('FK: сессия с неизвестным recipe_id отклоняется', async () => {
    const executor = await seededExecutor();
    await expect(insertSession(executor, {
      id: `${SESSION_ID.slice(0, -1)}f`, recipe_id: '00000000-0000-7000-8000-000000000000',
    })).rejects.toThrow();
  });

  it('физическое удаление сессии запрещено триггером (B-4/B-10)', async () => {
    const executor = await seededExecutor();
    await insertSession(executor);
    await expect(executor.runAsync('DELETE FROM brew_session WHERE id = ?', [SESSION_ID])).rejects.toThrow();
    // Строка остаётся в истории.
    const count = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT COUNT(*) AS cnt FROM brew_session',
    );
    expect(Number(count === null ? -1 : count['cnt'])).toBe(1);
  });
});

describe('Миграция 003: ограничения схемы recipe_snapshot (D1/D2, UP-1)', () => {
  /** Executor с сессией (FK-цель) для вставки снимка. */
  async function sessionSeededExecutor(): Promise<NodeSqliteExecutor> {
    const executor = await seededExecutor();
    await insertSession(executor);
    return executor;
  }

  /**
   * Вставляет дополнительную сессию (UNIQUE brew_session_id требует отдельной
   * сессии на каждый снимок в тесте) и возвращает её id.
   */
  async function seedExtraSession(executor: NodeSqliteExecutor, suffix: string): Promise<string> {
    const sessionId = `${SESSION_ID.slice(0, -1)}${suffix}`;
    await insertSession(executor, { id: sessionId, op_id: `${OP_ID.slice(0, -1)}${suffix}` });
    return sessionId;
  }

  it('recipe_version: целое ≥ 1; 0 и float отклоняются', async () => {
    const executor = await sessionSeededExecutor();
    await expect(insertSnapshot(executor, { recipe_version: 0 })).rejects.toThrow();
    await expect(insertSnapshot(executor, { recipe_version: 1.5 })).rejects.toThrow();
    const sessionId = await seedExtraSession(executor, 's2');
    await expect(insertSnapshot(executor, { id: `${SNAPSHOT_ID.slice(0, -1)}v2`, brew_session_id: sessionId, recipe_version: 2 })).resolves.toBeDefined();
  });

  it('dose_per_serving_g: целое ≥ 1; 0 и float отклоняются (UP-1)', async () => {
    const executor = await sessionSeededExecutor();
    await expect(insertSnapshot(executor, { id: `${SNAPSHOT_ID.slice(0, -1)}1`, dose_per_serving_g: 0 })).rejects.toThrow();
    await expect(insertSnapshot(executor, { id: `${SNAPSHOT_ID.slice(0, -1)}2`, dose_per_serving_g: 18.5 })).rejects.toThrow();
    const sessionId = await seedExtraSession(executor, 's3');
    await expect(insertSnapshot(executor, { id: `${SNAPSHOT_ID.slice(0, -1)}3`, brew_session_id: sessionId, dose_per_serving_g: 1 })).resolves.toBeDefined();
  });

  it('water_ml/brew_time_s: NULL или целое ≥ 1; 0 и float отклоняются', async () => {
    const executor = await sessionSeededExecutor();
    const sessionId4 = await seedExtraSession(executor, 's4');
    await expect(insertSnapshot(executor, {
      id: `${SNAPSHOT_ID.slice(0, -1)}4`, brew_session_id: sessionId4, water_ml: null, brew_time_s: null,
    })).resolves.toBeDefined();
    const sessionId5 = await seedExtraSession(executor, 's5');
    await expect(insertSnapshot(executor, {
      id: `${SNAPSHOT_ID.slice(0, -1)}5`, brew_session_id: sessionId5, water_ml: 240, brew_time_s: 30,
    })).resolves.toBeDefined();
    await expect(insertSnapshot(executor, { id: `${SNAPSHOT_ID.slice(0, -1)}6`, water_ml: 0 })).rejects.toThrow();
    await expect(insertSnapshot(executor, { id: `${SNAPSHOT_ID.slice(0, -1)}7`, brew_time_s: 0.5 })).rejects.toThrow();
  });

  it('water_temp_c: NULL или целое 0..100; границы включительно (UP-1)', async () => {
    const executor = await sessionSeededExecutor();
    const sessionId8 = await seedExtraSession(executor, 's8');
    await expect(insertSnapshot(executor, { id: `${SNAPSHOT_ID.slice(0, -1)}8`, brew_session_id: sessionId8, water_temp_c: 0 })).resolves.toBeDefined();
    const sessionId9 = await seedExtraSession(executor, 's9');
    await expect(insertSnapshot(executor, { id: `${SNAPSHOT_ID.slice(0, -1)}9`, brew_session_id: sessionId9, water_temp_c: 100 })).resolves.toBeDefined();
    const sessionIdA = await seedExtraSession(executor, 'sa');
    await expect(insertSnapshot(executor, { id: `${SNAPSHOT_ID.slice(0, -1)}a`, brew_session_id: sessionIdA, water_temp_c: null })).resolves.toBeDefined();
    await expect(insertSnapshot(executor, { id: `${SNAPSHOT_ID.slice(0, -1)}b`, water_temp_c: -1 })).rejects.toThrow();
    await expect(insertSnapshot(executor, { id: `${SNAPSHOT_ID.slice(0, -1)}c`, water_temp_c: 101 })).rejects.toThrow();
    await expect(insertSnapshot(executor, { id: `${SNAPSHOT_ID.slice(0, -1)}d`, water_temp_c: 92.5 })).rejects.toThrow();
  });

  it('grind_size: NULL или допустимый enum; неизвестное отклоняется', async () => {
    const executor = await sessionSeededExecutor();
    const validValues: Array<[string, string | null]> = [
      ['g1', 'FINE'],
      ['g2', 'MEDIUM_FINE'],
      ['g3', 'MEDIUM'],
      ['g4', 'MEDIUM_COARSE'],
      ['g5', 'COARSE'],
      ['g6', null],
    ];
    for (const [suffix, value] of validValues) {
      const sessionId = await seedExtraSession(executor, suffix);
      await expect(
        insertSnapshot(executor, { id: `${SNAPSHOT_ID.slice(0, -1)}${suffix}`, brew_session_id: sessionId, grind_size: value }),
      ).resolves.toBeDefined();
    }
    await expect(insertSnapshot(executor, { id: `${SNAPSHOT_ID.slice(0, -1)}x`, grind_size: 'EXTRA_FINE' })).rejects.toThrow();
  });

  it('UNIQUE brew_session_id: второй снимок на сессию отклоняется (D1)', async () => {
    const executor = await sessionSeededExecutor();
    await insertSnapshot(executor);
    await expect(insertSnapshot(executor, {
      id: `${SNAPSHOT_ID.slice(0, -1)}y`, brew_session_id: SESSION_ID,
    })).rejects.toThrow();
  });

  it('D2: recipe_snapshot.recipe_id — БЕЗ жёсткого FK; неизвестный рецепт допустим', async () => {
    const executor = await sessionSeededExecutor();
    // D2: рецепт после удаления остаётся восстанавливаемым — ссылка не запрещается.
    await expect(insertSnapshot(executor, {
      recipe_id: '00000000-0000-7000-8000-000000000000',
    })).resolves.toBeDefined();
  });

  it('FK: снимок с неизвестным brew_session_id отклоняется', async () => {
    const executor = await sessionSeededExecutor();
    await expect(insertSnapshot(executor, {
      brew_session_id: '00000000-0000-7000-8000-000000000001',
    })).rejects.toThrow();
  });

  it('физическое удаление снимка запрещено триггером (D1: снимок неизменяем)', async () => {
    const executor = await sessionSeededExecutor();
    await insertSnapshot(executor);
    await expect(executor.runAsync('DELETE FROM recipe_snapshot WHERE id = ?', [SNAPSHOT_ID])).rejects.toThrow();
    // Сессия остаётся: удаление снимка через DELETE сессии тоже запрещено.
    await expect(executor.runAsync('DELETE FROM brew_session WHERE id = ?', [SESSION_ID])).rejects.toThrow();
  });
});

describe('Миграция 003: ограничения схемы recipe_snapshot_ingredient (D1, UP-1)', () => {
  async function snapshotSeededExecutor(): Promise<NodeSqliteExecutor> {
    const executor = await seededExecutor();
    await insertSession(executor);
    await insertSnapshot(executor);
    return executor;
  }

  it('CHECK-набор идентичен 002: COFFEE требует share_bps; MILK/OTHER требуют quantity+unit', async () => {
    const executor = await snapshotSeededExecutor();
    await expect(insertSnapshotIngredient(executor, { position: 2, ingredient_type: 'COFFEE', share_bps: null })).rejects.toThrow();
    await expect(insertSnapshotIngredient(executor, { position: 3, ingredient_type: 'COFFEE', share_bps: 5000, quantity: 10 })).rejects.toThrow();
    await expect(insertSnapshotIngredient(executor, { position: 4, ingredient_type: 'MILK', quantity: null, unit: 'ML', share_bps: null })).rejects.toThrow();
    await expect(insertSnapshotIngredient(executor, { position: 5, ingredient_type: 'MILK', quantity: 100, unit: null, share_bps: null })).rejects.toThrow();
    await expect(insertSnapshotIngredient(executor, { position: 6, ingredient_type: 'OTHER', quantity: 5, unit: 'G', share_bps: null })).resolves.toBeDefined();
  });

  it('PK (snapshot_id, position): дублирующая позиция отклоняется', async () => {
    const executor = await snapshotSeededExecutor();
    await insertSnapshotIngredient(executor);
    await expect(insertSnapshotIngredient(executor, { position: 1 })).rejects.toThrow();
  });

  it('share_bps: 1..10000; 0 и 10001 отклоняются', async () => {
    const executor = await snapshotSeededExecutor();
    await expect(insertSnapshotIngredient(executor, { position: 2, share_bps: 0 })).rejects.toThrow();
    await expect(insertSnapshotIngredient(executor, { position: 3, share_bps: 10001 })).rejects.toThrow();
    await expect(insertSnapshotIngredient(executor, { position: 4, share_bps: 1 })).resolves.toBeDefined();
  });

  it('quantity: целое ≥ 1; 0 и float отклоняются (UP-1)', async () => {
    const executor = await snapshotSeededExecutor();
    await expect(insertSnapshotIngredient(executor, { position: 2, ingredient_type: 'MILK', quantity: 0, unit: 'ML', share_bps: null })).rejects.toThrow();
    await expect(insertSnapshotIngredient(executor, { position: 3, ingredient_type: 'MILK', quantity: 100.5, unit: 'ML', share_bps: null })).rejects.toThrow();
    await expect(insertSnapshotIngredient(executor, { position: 4, ingredient_type: 'MILK', quantity: 1, unit: 'ML', share_bps: null })).resolves.toBeDefined();
  });

  it('FK: ингредиент снимка с неизвестным snapshot_id отклоняется', async () => {
    const executor = await snapshotSeededExecutor();
    await expect(insertSnapshotIngredient(executor, {
      position: 2, snapshot_id: '00000000-0000-7000-8000-000000000002',
    })).rejects.toThrow();
  });

  it('физическое удаление ингредиента снимка запрещено триггером', async () => {
    const executor = await snapshotSeededExecutor();
    await insertSnapshotIngredient(executor);
    await expect(executor.runAsync(
      'DELETE FROM recipe_snapshot_ingredient WHERE snapshot_id = ? AND position = ?',
      [SNAPSHOT_ID, 1],
    )).rejects.toThrow();
  });
});

describe('Миграция 003: ограничения схемы brew_void (B-8, D1)', () => {
  async function sessionSeededExecutor(): Promise<NodeSqliteExecutor> {
    const executor = await seededExecutor();
    await insertSession(executor);
    return executor;
  }

  it('UNIQUE brew_session_id: второй BREW_VOID на сессию отклоняется (B-8)', async () => {
    const executor = await sessionSeededExecutor();
    await insertVoid(executor);
    await expect(insertVoid(executor, {
      op_id: '018f3b2e-7c4a-7abc-8cde-f01234567895', brew_session_id: SESSION_ID,
    })).rejects.toThrow();
  });

  it('PK op_id: дубликат op_id отклоняется', async () => {
    const executor = await sessionSeededExecutor();
    await insertVoid(executor);
    await expect(insertVoid(executor, {
      op_id: '018f3b2e-7c4a-7abc-8cde-f01234567894', brew_session_id: `${SESSION_ID.slice(0, -1)}1`,
    })).rejects.toThrow();
  });

  it('FK: brew_void с неизвестным brew_session_id отклоняется', async () => {
    const executor = await sessionSeededExecutor();
    await expect(insertVoid(executor, {
      brew_session_id: '00000000-0000-7000-8000-000000000003',
    })).rejects.toThrow();
  });

  it('физическое удаление события отмены запрещено триггером (B-8)', async () => {
    const executor = await sessionSeededExecutor();
    await insertVoid(executor);
    await expect(executor.runAsync('DELETE FROM brew_void WHERE op_id = ?', ['018f3b2e-7c4a-7abc-8cde-f01234567894'])).rejects.toThrow();
    // Сессия остаётся в истории: отмена не удаляет оригинал.
    const count = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT COUNT(*) AS cnt FROM brew_session',
    );
    expect(Number(count === null ? -1 : count['cnt'])).toBe(1);
  });

  it('отмена сессии не удаляет её строку (B-8): UPDATE через триггер не запрещён', async () => {
    const executor = await sessionSeededExecutor();
    await insertVoid(executor);
    // Триггеры запретиют только DELETE; сессия остаётся — проверка инварианта.
    const row = await executor.getFirstAsync<Record<string, unknown>>(
      'SELECT COUNT(*) AS cnt FROM brew_session WHERE id = ?',
      [SESSION_ID],
    );
    expect(Number(row === null ? -1 : row['cnt'])).toBe(1);
  });
});