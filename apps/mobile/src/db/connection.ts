/**
 * Боевая реализация RawSqlExecutor поверх expo-sqlite (Stage 4.1 §6.3).
 *
 * Единственное место кода Database Layer, импортирующее expo-sqlite как
 * runtime-зависимость. Ядро слоя (database-layer.ts, sqlcipher-guard.ts,
 * migrations/, key-provider.ts) не зависит от expo-sqlite: оно работает
 * через интерфейс RawSqlExecutor, что позволяет тестировать инфраструктуру
 * без нативного модуля.
 */
import * as SQLite from 'expo-sqlite';

import type { RawSqlExecutor } from './types';
import type { SQLiteBindParams, SQLiteRunResult } from 'expo-sqlite';

/** Адаптер expo-sqlite -> RawSqlExecutor. */
export class ExpoSqliteAdapter implements RawSqlExecutor {
  private readonly db: SQLite.SQLiteDatabase;

  constructor(db: SQLite.SQLiteDatabase) {
    this.db = db;
  }

  execAsync(sql: string): Promise<void> {
    return this.db.execAsync(sql);
  }

  runAsync(sql: string, params?: SQLiteBindParams): Promise<SQLiteRunResult> {
    return params !== undefined
      ? this.db.runAsync(sql, params)
      : this.db.runAsync(sql);
  }

  getFirstAsync<T>(sql: string, params?: SQLiteBindParams): Promise<T | null> {
    return params !== undefined
      ? this.db.getFirstAsync<T>(sql, params)
      : this.db.getFirstAsync<T>(sql);
  }

  getAllAsync<T>(sql: string, params?: SQLiteBindParams): Promise<T[]> {
    return params !== undefined
      ? this.db.getAllAsync<T>(sql, params)
      : this.db.getAllAsync<T>(sql);
  }

  closeAsync(): Promise<void> {
    return this.db.closeAsync();
  }
}

/**
 * Открывает базу данных expo-sqlite и оборачивает её в адаптер.
 *
 * Файл БД создаётся SQLite лениво (при первой записи). Различие между
 * «новая БД» и «существующая зашифрованная БД без ключа» определяется
 * probe-чтением в Database Layer (sqlcipher-guard.ts), а не фс-существованием
 * файла: на уровне expo-sqlite API существования файла БД не предоставляется.
 */
export async function openExpoSqliteDatabase(databaseName: string): Promise<RawSqlExecutor> {
  const db = await SQLite.openDatabaseAsync(databaseName);
  return new ExpoSqliteAdapter(db);
}