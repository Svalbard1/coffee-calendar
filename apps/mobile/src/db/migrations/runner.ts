/**
 * Собственный Migration Runner на `PRAGMA user_version` (Stage 4.1 §6.6).
 *
 * Требования:
 * - последовательное применение миграций;
 * - транзакционность каждой миграции (BEGIN IMMEDIATE ... COMMIT);
 * - rollback при ошибке (ROLLBACK, user_version не изменяется);
 * - обновление `user_version` в той же транзакции, что и DDL/DML миграции;
 * - запрет пропуска версий (непрерывная последовательность 1..N);
 * - явные ошибки при неизвестной версии схемы и при пропуске.
 *
 * Ограничение SQLite: PRAGMA не поддерживает bind-параметры (подтверждено
 * документацией SQLite и практикой), поэтому значение `user_version`
 * встраивается литералом. Значение — целое число из доверенного реестра
 * миграций, проверенное конструктором runner'а; риск инъекции отсутствует.
 */
import {
  MigrationFailedError,
  MigrationUnknownVersionError,
  MigrationVersionSkipError,
  describeError,
} from '../errors';
import type { RawSqlExecutor } from '../types';

/** Описание одной миграции. */
export interface Migration {
  /** Целевая версия схемы (`user_version` после применения). Целое >= 1. */
  readonly version: number;
  /**
   * Применяет миграцию через переданный executor.
   * Выполняется внутри транзакции runner'а; ошибки приводят к ROLLBACK.
   * Данные должны передаваться только параметризованными запросами.
   */
  up(executor: RawSqlExecutor): Promise<void>;
}

/** Результат применения миграций. */
export interface MigrationResult {
  /** Итоговая версия схемы после runAll(). */
  userVersion: number;
  /** Версии применённых миграций в порядке применения (пусто, если обновления нет). */
  appliedVersions: number[];
}

export class MigrationRunner {
  private readonly executor: RawSqlExecutor;

  private readonly migrations: Migration[];

  private readonly maxKnownVersion: number;

  constructor(executor: RawSqlExecutor, migrations: readonly Migration[]) {
    // Валидация реестра — программирующая ошибка конфигурации, не рантайм-состояние БД.
    const versions = new Set<number>();
    let previous = 0;
    for (const migration of migrations) {
      if (!Number.isInteger(migration.version) || migration.version < 1) {
        throw new Error(`Migration version must be an integer >= 1, got ${migration.version}`);
      }
      if (versions.has(migration.version)) {
        throw new Error(`Duplicate migration version ${migration.version}`);
      }
      if (migration.version <= previous) {
        throw new Error(`Migration versions must be sorted ascending, got ${previous} then ${migration.version}`);
      }
      versions.add(migration.version);
      previous = migration.version;
    }
    this.executor = executor;
    this.migrations = [...migrations];
    this.maxKnownVersion = previous;
  }

  /** Текущая версия схемы из `PRAGMA user_version` (0 — новая база). */
  async currentUserVersion(): Promise<number> {
    const row = await this.executor.getFirstAsync<Record<string, unknown>>('PRAGMA user_version');
    if (row === null) {
      return 0;
    }
    const value = row['user_version'];
    if (typeof value === 'number') {
      return value;
    }
    if (typeof value === 'string') {
      const parsed = Number.parseInt(value, 10);
      return Number.isNaN(parsed) ? 0 : parsed;
    }
    return 0;
  }

  /**
   * Последовательно применяет все миграции выше текущей версии схемы.
   *
   * Запрет пропуска версий: если текущая версия N, а следующая доступная
   * миграция имеет версию не N+1 — явная ошибка `MigrationVersionSkipError`.
   * Если версия схемы выше максимальная известная реестру —
   * `MigrationUnknownVersionError` (база создана другой схемой миграций).
   */
  async runAll(): Promise<MigrationResult> {
    const current = await this.currentUserVersion();
    if (current > this.maxKnownVersion) {
      throw new MigrationUnknownVersionError(current);
    }

    const pending = this.migrations.filter((migration) => migration.version > current);
    if (pending.length > 0 && pending[0].version !== current + 1) {
      throw new MigrationVersionSkipError(current, pending[0].version);
    }

    const appliedVersions: number[] = [];
    let version = current;
    for (const migration of pending) {
      await this.applyMigration(migration);
      appliedVersions.push(migration.version);
      version = migration.version;
    }
    return { userVersion: version, appliedVersions };
  }

  /**
   * Применяет одну миграцию в транзакции:
   * BEGIN IMMEDIATE -> up() -> PRAGMA user_version = N (та же транзакция) -> COMMIT.
   * При любой ошибке — ROLLBACK; user_version остаётся прежнему.
   */
  private async applyMigration(migration: Migration): Promise<void> {
    await this.executor.execAsync('BEGIN IMMEDIATE');
    try {
      await migration.up(this.executor);
      // user_version обновляется в той же транзакции (§6.6).
      // PRAGMA не принимает bind-параметры; значение — проверенное целое из реестра.
      await this.executor.execAsync(`PRAGMA user_version = ${migration.version}`);
      await this.executor.execAsync('COMMIT');
    } catch (error) {
      try {
        await this.executor.execAsync('ROLLBACK');
      } catch {
        // Ошибка ROLLBACK означает повреждённое соединение; закрытие соединения
        // на уровне Database Layer гарантированно откатывает открытую транзакцию.
        // Основная ошибка миграции сообщается вызывающей стороне.
      }
      throw new MigrationFailedError(migration.version, describeError(error));
    }
  }
}