/**
 * SQLCipher guard и работа с ключом на уровне RawSqlExecutor (Stage 4.1 §6.3, §6.5).
 *
 * Модуль намеренно НЕ импортирует expo-sqlite: все функции работают через
 * интерфейс RawSqlExecutor, поэтому ядро Database Layer тестируемо без
 * нативного модуля (юнит-тесты на реальном SQLite и на scripted-адаптерах).
 */
import { describeError } from './errors';
import { bytesToHex } from './key-provider';
import type { ProbeReadResult, RawSqlExecutor } from './types';

/**
 * Читает `PRAGMA cipher_version` ДО установки ключа (SQLCipher guard, §6.3).
 *
 * `PRAGMA key` сам по себе не подтверждает наличие шифрования, поэтому
 * проверка выполняется именно через cipher_version: если значение не получено —
 * SQLCipher отсутствует в собранном SQLite и открытие БД должно быть
 * прекращено (fail-closed). Переход к работе с незашифрованной БД недопустим.
 *
 * Возвращает null, если SQLCipher недоступен (pragma не вернула строку).
 */
export async function readCipherVersion(executor: RawSqlExecutor): Promise<string | null> {
  const row = await executor.getFirstAsync<Record<string, unknown>>('PRAGMA cipher_version');
  if (row === null) {
    return null;
  }
  const value = row['cipher_version'];
  if (value === null || value === undefined) {
    return null;
  }
  const text = String(value).trim();
  return text === '' ? null : text;
}

/**
 * Проверочное чтение: различает состояние файла БД (до установки ключа
 * либо для проверки ключа после его установки).
 *
 * - 'readable' — чтение успешно (новая пустая БД либо файл не зашифрован);
 * - 'not-database' — файл существует и зашифрован, но ключ не установлен
 *   либо не подошёл (типовая ошибка SQLCipher/SQLite: "file is not a database");
 * - 'other-error' — иная ошибка чтения (открывать БД нельзя).
 */
export async function probeDatabaseReadability(executor: RawSqlExecutor): Promise<ProbeReadResult> {
  try {
    await executor.getFirstAsync('SELECT name FROM sqlite_master LIMIT 1');
    return 'readable';
  } catch (error) {
    if (isNotDatabaseErrorMessage(describeError(error))) {
      return 'not-database';
    }
    return 'other-error';
  }
}

function isNotDatabaseErrorMessage(message: string): boolean {
  return message.toLowerCase().includes('file is not a database');
}

/**
 * Устанавливает ключ SQLCipher ДО первого чтения данных (§6.3, п.6).
 *
 * Формат raw key подтверждён официальной документацией SQLCipher:
 * `PRAGMA key = "x'<64 hex>'"` — 64-символьная hex-строка (32 байта)
 * используется как ключ напрямую, без key derivation.
 *
 * Значение встраивается в текст оператора только после валидации:
 * ключ кодируется в hex (только [0-9a-f], ровно 64 символа), поэтому
 * подстановка не открывает путь инъекции; параметризация для PRAGMA key
 * технически невозможна (PRAGMA не принимает bind-параметры).
 */
export async function applySqlCipherKey(executor: RawSqlExecutor, key: Uint8Array): Promise<void> {
  // Внутренний инвариант: ключ обязан быть 32 байта (64 hex-символа).
  // Гарантируется SecureStoreKeyProvider; проверяется здесь как защита формата.
  if (key.length !== 32) {
    throw new Error(`SQLCipher key must be 32 bytes, got ${key.length}`);
  }
  await executor.execAsync(`PRAGMA key = "x'${bytesToHex(key)}'";`);
}