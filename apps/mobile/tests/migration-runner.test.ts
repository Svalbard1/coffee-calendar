/**
 * Тесты Migration Runner (Stage 4.1 §6.6).
 *
 * Используют реальный SQLite (node:sqlite), поэтому проверяется настоящая
 * SQL-семантика: транзакционность DDL/DML, откат при ошибке, обновление
 * PRAGMA user_version в той же транзакции, запрет пропуска версий.
 */
import {
  MigrationFailedError,
  MigrationUnknownVersionError,
  MigrationVersionSkipError,
  isDatabaseInfrastructureError,
} from '../src/db/errors';
import { MigrationRunner } from '../src/db/migrations/runner';
import type { Migration } from '../src/db/migrations/runner';
import { infrastructureMetaMigration } from '../src/db/migrations/001-infrastructure-meta';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

async function readUserVersion(executor: NodeSqliteExecutor): Promise<number> {
  const row = await executor.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  return row?.user_version ?? 0;
}

describe('MigrationRunner', () => {
  it('применяет миграции последовательно и обновляет user_version', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, [infrastructureMetaMigration]);

    const result = await runner.runAll();

    expect(result.userVersion).toBe(1);
    expect(result.appliedVersions).toEqual([1]);
    expect(await readUserVersion(executor)).toBe(1);

    const meta = await executor.getAllAsync<{ meta_key: string; meta_value: string }>(
      'SELECT meta_key, meta_value FROM infrastructure_meta',
    );
    expect(meta).toEqual([{ meta_key: 'schema_baseline', meta_value: 'stage-4.1-foundation' }]);

    await executor.closeAsync();
  });

  it('повторный runAll идемпотентен: ничего не применяется', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, [infrastructureMetaMigration]);

    await runner.runAll();
    const second = await runner.runAll();

    expect(second.userVersion).toBe(1);
    expect(second.appliedVersions).toEqual([]);
    // Служебная таблица не дублируется (CREATE TABLE IF NOT EXISTS + одна строка baseline).
    const meta = await executor.getAllAsync('SELECT meta_key FROM infrastructure_meta');
    expect(meta).toHaveLength(1);

    await executor.closeAsync();
  });

  it('при ошибке миграции выполняется ROLLBACK: user_version и DDL не изменяются', async () => {
    const executor = new NodeSqliteExecutor();
    const brokenMigration: Migration = {
      version: 1,
      async up(exec) {
        await exec.execAsync('CREATE TABLE should_not_exist (a TEXT)');
        throw new Error('deliberate failure');
      },
    };
    const runner = new MigrationRunner(executor, [brokenMigration]);

    const error = await runner.runAll().catch((caught: unknown) => caught);

    expect(isDatabaseInfrastructureError(error)).toBe(true);
    if (isDatabaseInfrastructureError(error)) {
      expect(error.code).toBe('MIGRATION_FAILED');
    }
    expect(error).toBeInstanceOf(MigrationFailedError);
    expect(String((error as Error).message)).toContain('deliberate failure');

    // user_version не обновлён, DDL откатан.
    expect(await readUserVersion(executor)).toBe(0);
    const tables = await executor.getAllAsync<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE name = 'should_not_exist'",
    );
    expect(tables).toEqual([]);

    await executor.closeAsync();
  });

  it('ошибка второй миграции не откатывает уже закоммиченную первую', async () => {
    const executor = new NodeSqliteExecutor();
    const okMigration: Migration = {
      version: 1,
      async up(exec) {
        await exec.execAsync('CREATE TABLE first_table (a TEXT)');
      },
    };
    const brokenMigration: Migration = {
      version: 2,
      async up(exec) {
        await exec.execAsync('CREATE TABLE second_table (a TEXT)');
        throw new Error('second migration failure');
      },
    };
    const runner = new MigrationRunner(executor, [okMigration, brokenMigration]);

    const error = await runner.runAll().catch((caught: unknown) => caught);

    expect(isDatabaseInfrastructureError(error)).toBe(true);
    if (isDatabaseInfrastructureError(error)) {
      expect(error.code).toBe('MIGRATION_FAILED');
    }
    // Первая миграция закоммичена в своей транзакции; вторая откатана.
    expect(await readUserVersion(executor)).toBe(1);
    const tables = await executor.getAllAsync<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE name IN ('first_table', 'second_table')",
    );
    expect(tables.map((row) => row.name)).toEqual(['first_table']);

    await executor.closeAsync();
  });

  it('запрещает пропуск версий миграций', async () => {
    const executor = new NodeSqliteExecutor();
    const runner = new MigrationRunner(executor, [{ version: 2, up: async () => {} }]);

    const error = await runner.runAll().catch((caught: unknown) => caught);

    expect(isDatabaseInfrastructureError(error)).toBe(true);
    if (isDatabaseInfrastructureError(error)) {
      expect(error.code).toBe('MIGRATION_VERSION_SKIP');
    }
    expect(error).toBeInstanceOf(MigrationVersionSkipError);

    await executor.closeAsync();
  });

  it('неизвестная версия схемы (выше реестра) — явная ошибка', async () => {
    const executor = new NodeSqliteExecutor();
    await executor.execAsync('PRAGMA user_version = 5');
    const runner = new MigrationRunner(executor, [infrastructureMetaMigration]);

    const error = await runner.runAll().catch((caught: unknown) => caught);

    expect(isDatabaseInfrastructureError(error)).toBe(true);
    if (isDatabaseInfrastructureError(error)) {
      expect(error.code).toBe('MIGRATION_UNKNOWN_VERSION');
    }
    expect(error).toBeInstanceOf(MigrationUnknownVersionError);
    // Версия схемы не понижена автоматически.
    expect(await readUserVersion(executor)).toBe(5);

    await executor.closeAsync();
  });

  it('применяет цепочку миграций 1..3 по порядку', async () => {
    const executor = new NodeSqliteExecutor();
    const applied: number[] = [];
    const makeMigration = (version: number): Migration => ({
      version,
      async up() {
        applied.push(version);
        await delay(1);
      },
    });
    const runner = new MigrationRunner(executor, [makeMigration(1), makeMigration(2), makeMigration(3)]);

    const result = await runner.runAll();

    expect(applied).toEqual([1, 2, 3]);
    expect(result.userVersion).toBe(3);
    expect(result.appliedVersions).toEqual([1, 2, 3]);
    expect(await readUserVersion(executor)).toBe(3);

    await executor.closeAsync();
  });

  it('валидирует реестр миграций в конструкторе', () => {
    const executor = new NodeSqliteExecutor();
    const m1: Migration = { version: 1, up: async () => {} };
    const m2: Migration = { version: 2, up: async () => {} };

    expect(() => new MigrationRunner(executor, [m1, m1])).toThrow(/Duplicate migration version 1/);
    expect(() => new MigrationRunner(executor, [m2, m1])).toThrow(/sorted ascending/);
    expect(() => new MigrationRunner(executor, [{ version: 0, up: async () => {} }])).toThrow(
      /integer >= 1/,
    );
  });
});