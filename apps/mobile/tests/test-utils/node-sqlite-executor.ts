/**
 * Адаптер реального SQLite (node:sqlite) -> RawSqlExecutor (только для тестов).
 *
 * node:sqlite встроен в Node.js 24 и не требует нативных модулей Expo,
 * поэтому тесты Migration Runner и транзакционной сериализации получают
 * настоящую SQL-семантику (транзакции, PRAGMA user_version, откат DDL),
 * а не имитацию поведения.
 *
 * Синхронный API node:sqlite оборачивается в async-методы ради интерфейса
 * RawSqlExecutor. Именованные bind-параметры не поддерживаются: код проекта
 * использует только позиционную передачу данных (§8, параметризация).
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import type { RawSqlExecutor, SQLiteBindParams, SQLiteRunResult } from '../../src/db/types';

export class NodeSqliteExecutor implements RawSqlExecutor {
  private readonly db: DatabaseSync;

  constructor(path: string = ':memory:') {
    this.db = new DatabaseSync(path);
  }

  async execAsync(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  async runAsync(sql: string, params?: SQLiteBindParams): Promise<SQLiteRunResult> {
    const stmt = this.db.prepare(sql);
    const result = stmt.run(...this.toArgs(params));
    return {
      lastInsertRowId: Number(result.lastInsertRowid),
      changes: Number(result.changes),
    };
  }

  async getFirstAsync<T>(sql: string, params?: SQLiteBindParams): Promise<T | null> {
    const stmt = this.db.prepare(sql);
    const row = stmt.get(...this.toArgs(params));
    return row === undefined ? null : (row as unknown as T);
  }

  async getAllAsync<T>(sql: string, params?: SQLiteBindParams): Promise<T[]> {
    const stmt = this.db.prepare(sql);
    return stmt.all(...this.toArgs(params)) as unknown as T[];
  }

  async closeAsync(): Promise<void> {
    this.db.close();
  }

  private toArgs(params?: SQLiteBindParams): SQLInputValue[] {
    if (params === undefined) {
      return [];
    }
    if (!Array.isArray(params)) {
      throw new Error('Named bind parameters are not supported by NodeSqliteExecutor');
    }
    return params.map((value): SQLInputValue => {
      if (value === null || typeof value === 'string' || typeof value === 'number') {
        return value;
      }
      if (typeof value === 'boolean') {
        // node:sqlite не принимает boolean напрямую; SQLite хранит логические
        // значения как целые 0/1 — та же семантика, что у expo-sqlite.
        return value ? 1 : 0;
      }
      if (value instanceof Uint8Array) {
        return value;
      }
      if (value instanceof ArrayBuffer) {
        // node:sqlite принимает ArrayBufferView (Uint8Array), а не ArrayBuffer.
        return new Uint8Array(value);
      }
      throw new Error(`Неподдерживаемый тип bind-параметра: ${typeof value}`);
    });
  }
}