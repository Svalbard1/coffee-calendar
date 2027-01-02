/**
 * RB-FIN1: тесты миграции 008 «BrewSessionCost».
 *
 * Проверяется: колонка brew_session.calculated_cost (INTEGER, nullable,
 * без CHECK в DDL — инвариант «NULL ИЛИ integer >= 0» на прикладном
 * слое), сохранение строк при переходе v7 → v8, calculated_cost IS NULL
 * у старых строк, идемпотентный повторный прогон; user_version 8.
 * Образец — tests/brew-log-coffee-consumption-migration.test.ts.
 */

import { MigrationRunner } from '../src/db/migrations/runner';
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import type { RawSqlExecutor } from '../src/db/types';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';

const RECIPE_ID = '018f3b2e-7c4a-7abc-8cde-f01234567801';
const BREW_SESSION_ID = '018f3b2e-7c4a-7abc-8cde-f01234567802';
const DEVICE_ID = 'device-0001';
const TS = '2026-12-31T10:00:00.000Z';

async function readUserVersion(executor: RawSqlExecutor): Promise<number> {
  const row = await executor.getFirstAsync<Record<string, unknown>>('PRAGMA user_version');
  return Number(row?.['user_version']);
}

/** Цепочка 001–007 (состояние до миграции 008) + рецепт и строка сессии. */
async function executorAtV7(): Promise<RawSqlExecutor> {
  const executor = new NodeSqliteExecutor();
  const runner = new MigrationRunner(
    executor,
    BUILT_IN_MIGRATIONS.filter((migration) => migration.version <= 7),
  );
  const result = await runner.runAll();
  expect(result.userVersion).toBe(7);

  await executor.runAsync('PRAGMA foreign_keys = ON');
  await executor.runAsync(
    'INSERT INTO recipe (id, name, method_code, dose_per_serving_g, status,'
      + ' created_at, updated_at, version)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [RECIPE_ID, 'Тестовый рецепт', 'brew_method_v60', 18, 'ACTIVE', TS, TS, 1],
  );
  await executor.runAsync(
    'INSERT INTO brew_session (id, op_id, recipe_id, method_code, servings_count,'
      + ' total_dose, occurred_at, created_at, device_id, rating, notes)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [BREW_SESSION_ID, 'op-bs-008', RECIPE_ID, 'brew_method_v60', 2, 36, TS, TS, DEVICE_ID, 5, 'Заметка'],
  );
  return executor;
}

describe('Миграция 008 (BrewSessionCost): применение и схема', () => {
  it('реестр BUILT_IN_MIGRATIONS содержит 008; runAll → user_version = 9', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    const result = await runner.runAll();

    expect(result.userVersion).toBe(9);
    expect(result.appliedVersions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(await readUserVersion(executor)).toBe(9);
  });

  it('brew_session получил колонку calculated_cost (INTEGER, nullable, без default)', async () => {
    const executor = await executorAtV7();
    await executor.runAsync('PRAGMA foreign_keys = ON');
    await new MigrationRunner(
      executor,
      BUILT_IN_MIGRATIONS.filter((migration) => migration.version <= 8),
    ).runAll();
    await executor.runAsync('PRAGMA foreign_keys = ON');

    const info = await executor.getAllAsync<Record<string, unknown>>(
      'PRAGMA table_info(brew_session)',
    );
    const column = info.find((row) => row['name'] === 'calculated_cost');
    expect(column).toBeDefined();
    expect(column?.['type']).toBe('INTEGER');
    expect(Number(column?.['notnull'])).toBe(0); // nullable
    expect(column?.['dflt_value']).toBeNull(); // без default
    expect(Number(column?.['pk'])).toBe(0);
  });

  it('переход v7 → v8: строки сохранены, у старых строк calculated_cost IS NULL', async () => {
    const executor = await executorAtV7();
    await executor.runAsync('PRAGMA foreign_keys = ON');
    await new MigrationRunner(
      executor,
      BUILT_IN_MIGRATIONS.filter((migration) => migration.version <= 8),
    ).runAll();
    await executor.runAsync('PRAGMA foreign_keys = ON');

    const sessions = await executor.getAllAsync<Record<string, unknown>>(
      'SELECT id, rating, notes, calculated_cost FROM brew_session WHERE id = ?',
      [BREW_SESSION_ID],
    );
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ id: BREW_SESSION_ID, rating: 5, notes: 'Заметка' });
    expect(sessions[0]?.['calculated_cost']).toBeNull();

    // Соседние таблицы 008 не трогает.
    const recipes = await executor.getAllAsync<Record<string, unknown>>(
      'SELECT id FROM recipe WHERE id = ?',
      [RECIPE_ID],
    );
    expect(recipes).toHaveLength(1);
  });

  it('повторный runAll идемпотентен: user_version остаётся 9, appliedVersions пуст', async () => {
    const executor = await executorAtV7();
    await executor.runAsync('PRAGMA foreign_keys = ON');

    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    await runner.runAll();

    const second = await runner.runAll();
    expect(second.appliedVersions).toEqual([]);
    expect(second.userVersion).toBe(9);
    expect(await readUserVersion(executor)).toBe(9);
  });
});