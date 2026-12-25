/**
 * Гибридный executor для тестов Database Layer.
 *
 * Делегирует реальную SQL-работу настоящему SQLite (NodeSqliteExecutor),
 * а поведение SQLCipher (guard `PRAGMA cipher_version` и probe-чтения)
 * задаётся сценарием теста. Это позволяет проверять fail-closed логику
 * (§6.3, §6.5) без нативного SQLCipher: реальное шифрование проверяется
 * только на Development Build (блокер зафиксирован в отчёте).
 */
import type { ProbeReadResult, RawSqlExecutor, SQLiteBindParams, SQLiteRunResult } from '../../src/db/types';

export interface ScriptedExecutorOptions {
  /** Значение для `PRAGMA cipher_version`; null/undefined — SQLCipher отсутствует. */
  cipherVersion?: string | null;
  /**
   * Последовательность результатов probe-чтения: первое — до установки ключа,
   * второе — после. Если элементов меньше, последний используется для всех
   * последующих probe'ов. По умолчанию — обе чтения успешны (новая БД).
   */
  probes?: ProbeReadResult[];
}

export class ScriptedExecutor implements RawSqlExecutor {
  /** Все SQL-операторы, переданные executor'у (для проверок порядка и состава). */
  readonly executed: string[] = [];

  private readonly delegate: RawSqlExecutor;

  private readonly cipherVersion: string | null;

  private readonly probes: ProbeReadResult[];

  private probeCalls = 0;

  constructor(delegate: RawSqlExecutor, options: ScriptedExecutorOptions = {}) {
    this.delegate = delegate;
    this.cipherVersion = options.cipherVersion ?? null;
    this.probes = options.probes ?? ['readable', 'readable'];
  }

  async execAsync(sql: string): Promise<void> {
    this.executed.push(sql);
    return this.delegate.execAsync(sql);
  }

  async runAsync(sql: string, params?: SQLiteBindParams): Promise<SQLiteRunResult> {
    this.executed.push(sql);
    return this.delegate.runAsync(sql, params);
  }

  async getFirstAsync<T>(sql: string, params?: SQLiteBindParams): Promise<T | null> {
    if (sql === 'PRAGMA cipher_version') {
      if (this.cipherVersion === null) {
        return null;
      }
      return { cipher_version: this.cipherVersion } as unknown as T;
    }
    if (sql.startsWith('SELECT name FROM sqlite_master')) {
      const scripted =
        this.probes[Math.min(this.probeCalls, this.probes.length - 1)] ?? 'readable';
      this.probeCalls += 1;
      if (scripted === 'not-database') {
        throw new Error('file is not a database');
      }
      if (scripted === 'other-error') {
        throw new Error('scripted probe failure');
      }
    }
    return this.delegate.getFirstAsync<T>(sql, params);
  }

  async getAllAsync<T>(sql: string, params?: SQLiteBindParams): Promise<T[]> {
    return this.delegate.getAllAsync<T>(sql, params);
  }

  async closeAsync(): Promise<void> {
    return this.delegate.closeAsync();
  }
}