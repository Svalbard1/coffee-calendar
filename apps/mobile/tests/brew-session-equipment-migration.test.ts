/**
 * RB-EQ3: тесты миграции 006 «BrewSessionEquipment» (append-only, класс B).
 *
 * Проверяет схему таблицы brew_session_equipment: колонки, typeof-CHECK,
 * полный UNIQUE-индекс пары (brew_session_id, equipment_id), BEFORE DELETE
 * триггер RAISE(ABORT), FK RESTRICT ×2 (brew_session, equipment),
 * user_version 8 и идемпотентный прогон. Образец — tests/equipment-migration.test.ts.
 */

import { MigrationRunner } from '../src/db/migrations/runner';
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import type { RawSqlExecutor } from '../src/db/types';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';

const RECIPE_ID = '018f3b2e-7c4a-7abc-8cde-f01234567801';
const BREW_SESSION_ID = '018f3b2e-7c4a-7abc-8cde-f01234567802';
const EQUIPMENT_ID = '018f3b2e-7c4a-7abc-8cde-f01234567803';
const LINK_ID = '018f3b2e-7c4a-7abc-8cde-f01234567804';
const DEVICE_ID = 'device-0001';
const TS = '2026-12-31T10:00:00.000Z';

const LINK_COLUMNS = ['id', 'brew_session_id', 'equipment_id', 'settings_snapshot', 'created_at', 'device_id'];

async function readUserVersion(executor: RawSqlExecutor): Promise<number> {
  const row = await executor.getFirstAsync<Record<string, unknown>>('PRAGMA user_version');
  return Number(row?.['user_version']);
}

async function tableNames(executor: RawSqlExecutor): Promise<string[]> {
  const rows = await executor.getAllAsync<Record<string, unknown>>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  return rows.map((row) => String(row['name']));
}

async function columnNames(executor: RawSqlExecutor, table: string): Promise<string[]> {
  const rows = await executor.getAllAsync<Record<string, unknown>>(`PRAGMA table_info(${table})`);
  return rows.map((row) => String(row['name']));
}

async function indexNames(executor: RawSqlExecutor): Promise<string[]> {
  const rows = await executor.getAllAsync<Record<string, unknown>>(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  return rows.map((row) => String(row['name']));
}

async function triggerNames(executor: RawSqlExecutor): Promise<string[]> {
  const rows = await executor.getAllAsync<Record<string, unknown>>(
    "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
  );
  return rows.map((row) => String(row['name']));
}

/** Полная цепочка 001–008 + FK ON + родительские строки (recipe/brew_session/equipment). */
async function seededExecutor(): Promise<RawSqlExecutor> {
  const executor = new NodeSqliteExecutor();
  const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
  const result = await runner.runAll();
  expect(result.userVersion).toBe(9);
  await executor.runAsync('PRAGMA foreign_keys = ON');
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
    'INSERT INTO equipment (id, type_code, name, version, created_at, updated_at)'
      + ' VALUES (?, ?, ?, ?, ?, ?)',
    [EQUIPMENT_ID, 'coffee_machine', 'Кофемашина', 1, TS, TS],
  );
  return executor;
}

/** Вставка строки связи (id по умолчанию LINK_ID). */
async function insertLink(
  executor: RawSqlExecutor,
  overrides: Partial<{
    id: string;
    brew_session_id: string;
    equipment_id: string;
    settings_snapshot: string | null;
    created_at: string;
    device_id: string;
  }> = {},
): Promise<void> {
  await executor.runAsync(
    'INSERT INTO brew_session_equipment (id, brew_session_id, equipment_id, settings_snapshot, created_at, device_id)'
      + ' VALUES (?, ?, ?, ?, ?, ?)',
    [
      overrides.id ?? LINK_ID,
      overrides.brew_session_id ?? BREW_SESSION_ID,
      overrides.equipment_id ?? EQUIPMENT_ID,
      overrides.settings_snapshot ?? null,
      overrides.created_at ?? TS,
      overrides.device_id ?? DEVICE_ID,
    ],
  );
}

describe('Миграция 006 (BrewSessionEquipment): применение и схема', () => {
  it('реестр BUILT_IN_MIGRATIONS содержит 006; runAll → user_version = 9', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, BUILT_IN_MIGRATIONS);
    const result = await runner.runAll();
    expect(result.userVersion).toBe(9);
    expect(result.appliedVersions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(await readUserVersion(executor)).toBe(9);
  });

  it('таблица brew_session_equipment создана с ожидаемыми колонками', async () => {
    const executor = await seededExecutor();
    expect(await tableNames(executor)).toContain('brew_session_equipment');
    expect(await columnNames(executor, 'brew_session_equipment')).toEqual(LINK_COLUMNS);
  });

  it('создан полный UNIQUE-индекс пары brew_session_equipment_pair_unique', async () => {
    const executor = await seededExecutor();
    expect(await indexNames(executor)).toContain('brew_session_equipment_pair_unique');
  });

  it('создан триггер brew_session_equipment_no_physical_delete', async () => {
    const executor = await seededExecutor();
    expect(await triggerNames(executor)).toContain('brew_session_equipment_no_physical_delete');
  });

  it('UNIQUE-пара: повторная вставка (brew_session_id, equipment_id) блокируется', async () => {
    const executor = await seededExecutor();
    await insertLink(executor);
    await expect(
      insertLink(executor, { id: '018f3b2e-7c4a-7abc-8cde-f01234567805' }),
    ).rejects.toThrow(/UNIQUE|constraint/i);
  });

  it('typeof-CHECK: BLOB в текстовой колонке отклоняется', async () => {
    const executor = await seededExecutor();
    await expect(
      insertLink(executor, { created_at: new Uint8Array([1, 2, 3]) as unknown as string }),
    ).rejects.toThrow(/CHECK|constraint/i);
  });

  it('settings_snapshot: NULL допустим, BLOB отклоняется, текст допустим', async () => {
    const executor = await seededExecutor();
    // Полная пара (brew_session_id, equipment_id) уникальна — для трёх вставок
    // нужны три разные пары; добавляем два equipment (иначе UNIQUE пары
    // конфликтует раньше CHECK settings_snapshot).
    await executor.runAsync(
      'INSERT INTO equipment (id, type_code, name, version, created_at, updated_at)'
        + ' VALUES (?,?,?,?,?,?)',
      ['018f3b2e-7c4a-7abc-8cde-f012345678a1', 'grinder', 'Grinder B', 1, TS, TS],
    );
    await executor.runAsync(
      'INSERT INTO equipment (id, type_code, name, version, created_at, updated_at)'
        + ' VALUES (?,?,?,?,?,?)',
      ['018f3b2e-7c4a-7abc-8cde-f012345678a2', 'grinder', 'Grinder C', 1, TS, TS],
    );
    const EQ_B = '018f3b2e-7c4a-7abc-8cde-f012345678a1';
    const EQ_C = '018f3b2e-7c4a-7abc-8cde-f012345678a2';

    // NULL — OK (пара BREW_SESSION_ID + EQUIPMENT_ID).
    await insertLink(executor, { settings_snapshot: null });
    // Текст (JSON) — OK (другая пара: + EQ_B).
    await insertLink(executor, {
      id: '018f3b2e-7c4a-7abc-8cde-f01234567806',
      equipment_id: EQ_B,
      settings_snapshot: '{"grind_size":"MEDIUM"}',
    });
    // BLOB — отклоняется CHECK typeof (третья пара: + EQ_C, UNIQUE не мешает).
    await expect(
      insertLink(executor, {
        id: '018f3b2e-7c4a-7abc-8cde-f01234567807',
        equipment_id: EQ_C,
        settings_snapshot: new Uint8Array([1]) as unknown as string,
      }),
    ).rejects.toThrow(/CHECK|constraint/i);
  });

  it('FK RESTRICT: неизвестный brew_session_id отклоняется', async () => {
    const executor = await seededExecutor();
    await expect(
      insertLink(executor, { brew_session_id: '018f3b2e-7c4a-7abc-8cde-f012345678ff' }),
    ).rejects.toThrow(/FOREIGN KEY|constraint/i);
  });

  it('FK RESTRICT: неизвестный equipment_id отклоняется', async () => {
    const executor = await seededExecutor();
    await expect(
      insertLink(executor, { equipment_id: '018f3b2e-7c4a-7abc-8cde-f012345678ff' }),
    ).rejects.toThrow(/FOREIGN KEY|constraint/i);
  });

  it('BEFORE DELETE: физическое удаление связи блокируется триггером (RAISE ABORT)', async () => {
    const executor = await seededExecutor();
    await insertLink(executor);
    await expect(
      executor.runAsync('DELETE FROM brew_session_equipment WHERE id = ?', [LINK_ID]),
    ).rejects.toThrow(/запрещено|append-only/i);
  });

  it('FK ON DELETE RESTRICT: удаление родителя со связью блокируется', async () => {
    const executor = await seededExecutor();
    await insertLink(executor);
    // Родители сами защищены no_physical_delete-триггерами; удаление со
    // ссылкой всё равно отклоняется (защита в глубину: триггер + RESTRICT).
    await expect(
      executor.runAsync('DELETE FROM equipment WHERE id = ?', [EQUIPMENT_ID]),
    ).rejects.toThrow();
    await expect(
      executor.runAsync('DELETE FROM brew_session WHERE id = ?', [BREW_SESSION_ID]),
    ).rejects.toThrow();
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