/**
 * Граница между Database Layer и expo-sqlite (Stage 4.1 §6.3).
 *
 * `RawSqlExecutor` — минимальный интерфейс выполнения SQL, который использует
 * централизованный Database Layer. Реализации:
 * - `ExpoSqliteAdapter` (src/db/connection.ts) — боевая реализация поверх expo-sqlite;
 * - тестовые адаптеры (tests/test-utils/) — для юнит-тестов на реальном SQLite
 *   (node:sqlite) и для сценариев с заданным поведением (orchestration-тесты).
 *
 * Типы параметров совпадают с expo-sqlite (`SQLiteBindParams`), чтобы адаптер
 * не выполнял лишнего преобразования данных. Импорт типов — type-only:
 * рантайм-зависимости от expo-sqlite в ядре слоя нет, что позволяет тестировать
 * Database Layer без нативного модуля.
 */
import type { SQLiteBindParams, SQLiteRunResult } from 'expo-sqlite';

export type { SQLiteBindParams, SQLiteRunResult };

/**
 * Минимальный асинхронный интерфейс выполнения SQL.
 *
 * Все данные передаются только параметризованными запросами (`params`);
 * подстановка значений в текст SQL запрещена (Stage 4.1 §6.3, §8).
 */
export interface RawSqlExecutor {
  /** Выполняет одну или несколько SQL-операторов без результата (DDL, PRAGMA). */
  execAsync(sql: string): Promise<void>;

  /** Выполняет запись (INSERT/UPDATE/DELETE/DDL) с параметрами; возвращает результат выполнения. */
  runAsync(sql: string, params?: SQLiteBindParams): Promise<SQLiteRunResult>;

  /** Возвращает первую строку результата или null. */
  getFirstAsync<T>(sql: string, params?: SQLiteBindParams): Promise<T | null>;

  /** Возвращает все строки результата. */
  getAllAsync<T>(sql: string, params?: SQLiteBindParams): Promise<T[]>;

  /** Закрывает соединение. */
  closeAsync(): Promise<void>;
}

/** Результат проверочного чтения до установки ключа. */
export type ProbeReadResult =
  /** Чтение успешно: файл БД новый (пустая схема) или не зашифрован. */
  | 'readable'
  /** Чтение не удалось с признаком зашифрованного файла ("file is not a database"). */
  | 'not-database'
  /** Иная ошибка чтения — диагностическая, открывать БД нельзя. */
  | 'other-error';