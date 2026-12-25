/**
 * Provider ключа базы данных через expo-secure-store (Stage 4.1 §6.5).
 *
 * Базовые требования:
 * - ключ создаётся только при первом запуске новой БД;
 * - размер ключа — 32 байта;
 * - используется CSPRNG (см. csprng.ts): утверждённый владельцем 2026-12-24
 *   источник — expo-crypto ~58.0.9, `Crypto.getRandomBytesAsync`
 *   (синхронный `getRandomBytes` запрещён: задокументированный fallback на
 *   `Math.random` в development); `Math.random()` запрещён;
 * - ключ хранится отдельно от БД и резервных копий (SecureStore:
 *   Android Keystore / iOS Keychain);
 * - при последующих запусках используется существующий ключ;
 * - биометрия не включается.
 *
 * Критический сценарий (§6.5): если файл БД уже существует, а ключ в SecureStore
 * отсутствует, новый ключ НЕ генерируется и БД НЕ открывается:
 * выбрасывается `DatabaseKeyMissingError` для явной диагностики
 * (в будущем — предложение Full Restore).
 *
 * Кодирование ключа в хранилище: hex (64 символа для 32 байт).
 * Hex выбран осознанно: без внешних зависимостей и без base64-глобалов,
 * которых нет в стандартном окружении Hermes/RN.
 */
import {
  CsprngGenerationError,
  CsprngNotConfiguredError,
  DatabaseKeyCorruptedError,
  DatabaseKeyMissingError,
} from './errors';
import type { Csprng } from './csprng';

/** Размер ключа базы данных в байтах (256 бит). */
export const DATABASE_KEY_LENGTH_BYTES = 32;

/** Имя записи ключа в SecureStore. Версия суффикса — для будущей совместимости. */
export const DATABASE_KEY_STORE_ITEM = 'coffee-calendar.db-key.v1';

/**
 * Минимальный интерфейс хранилища, совместимый с expo-secure-store
 * (`getItemAsync` / `setItemAsync` / `deleteItemAsync`).
 * Реализация expo-secure-store подключается в runtime-сборке (src/db/runtime.ts);
 * в юнит-тестах используется fake (tests/test-utils/fake-secure-store.ts).
 */
export interface SecureStoreLike {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

const HEX_DIGITS = '0123456789abcdef';

/** Кодирование байтов ключа в hex-строку для SecureStore. */
export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i];
    out += HEX_DIGITS[(byte >> 4) & 0x0f];
    out += HEX_DIGITS[byte & 0x0f];
  }
  return out;
}

/**
 * Decoding hex-строки из SecureStore в байты ключа.
 * Бросает `DatabaseKeyCorruptedError` при неверном формате или чётности длины.
 */
export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) {
    throw new DatabaseKeyCorruptedError();
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    const hi = HEX_DIGITS.indexOf(hex[i].toLowerCase());
    const lo = HEX_DIGITS.indexOf(hex[i + 1].toLowerCase());
    if (hi === -1 || lo === -1) {
      throw new DatabaseKeyCorruptedError();
    }
    bytes[i / 2] = (hi << 4) | lo;
  }
  return bytes;
}

/** Результат резолвинга ключа. */
export interface KeyResolutionResult {
  /** 32-байтовый ключ для `PRAGMA key`. */
  key: Uint8Array;
  /** true только при первом запуске новой БД (ключ был сгенерирован сейчас). */
  createdNow: boolean;
}

/** Параметры резолвинга ключа. */
export interface EnsureKeyParams {
  /**
   * true, если проверочное чтение показало, что файл БД существует и зашифрован
   * (чтение без ключа вершило ошибку вида "file is not a database").
   * В этом случае автогенерация ключа ЗАПРЕЩЕНА (§6.5, критический сценарий).
   */
  databaseFileExistsEncrypted: boolean;
}

/**
 * Provider ключа БД поверх SecureStore.
 *
 * `csprng` подключается в runtime-сборке (src/db/runtime.ts): утверждённый
 * владельцем 2026-12-24 источник — expo-crypto `Crypto.getRandomBytesAsync`.
 * Значение `null` допустимо только в тестах и при ошибке подключения:
 * попытка создать ключ новой БД тогда завершается явной ошибкой
 * `CsprngNotConfiguredError` (без заглушек, выдающих успешный результат).
 */
export class SecureStoreKeyProvider {
  private readonly store: SecureStoreLike;

  private readonly csprng: Csprng | null;

  private readonly keyItemName: string;

  constructor(store: SecureStoreLike, csprng: Csprng | null, keyItemName: string = DATABASE_KEY_STORE_ITEM) {
    this.store = store;
    this.csprng = csprng;
    this.keyItemName = keyItemName;
  }

  /**
   * Загрузка существующего ключа из SecureStore.
   * Возвращает null, если записи нет; бросает DatabaseKeyCorruptedError,
   * если запись есть, но её формат неверен.
   */
  async loadExistingKey(): Promise<Uint8Array | null> {
    const raw = await this.store.getItemAsync(this.keyItemName);
    if (raw === null) {
      return null;
    }
    const key = hexToBytes(raw);
    if (key.length !== DATABASE_KEY_LENGTH_BYTES) {
      throw new DatabaseKeyCorruptedError();
    }
    return key;
  }

  /**
   * Резолвинг ключа для открытия БД:
   * - существующий ключ используется (последующие запуски);
   * - если ключа нет и БД уже существует (зашифрована) — критическая ошибка,
   *   открытие прекращается, БД не перезаписывается, новая БД не создаётся;
   * - если ключа нет и БД новая — асинхронная генерация ровно 32 байт через
   *   CSPRNG и сохранение в SecureStore; при отсутствии CSPRNG-провайдера,
   *   сбое генерации или неверной длине вывода — явная ошибка без сохранения
   *   некорректного ключа (без заглушек).
   */
  async ensureKey(params: EnsureKeyParams): Promise<KeyResolutionResult> {
    const existing = await this.loadExistingKey();
    if (existing !== null) {
      return { key: existing, createdNow: false };
    }

    if (params.databaseFileExistsEncrypted) {
      // Критический сценарий §6.5: автогенерация запрещена.
      throw new DatabaseKeyMissingError();
    }

    if (this.csprng === null) {
      throw new CsprngNotConfiguredError();
    }

    // Генерация выполняется ДО сохранения: некорректный результат
    // (сбой или длина, отличная от 32 байт) не попадает в SecureStore.
    const key = await this.generateKeyBytes();
    await this.store.setItemAsync(this.keyItemName, bytesToHex(key));
    return { key, createdNow: true };
  }

  /**
   * Генерация ключа через CSPRNG с контролем результата.
   *
   * Бросает `CsprngGenerationError` (код `CSPRNG_GENERATION_FAILED`), если
   * генератор:
   * - завершился ошибкой (reject) — формируется фиксированное безопасное
   *   сообщение; произвольный текст ошибки генератора (.message/.name/
   *   String(error)) не копируется и не передаётся как `cause` (§8);
   * - вернул null/undefined или массив длины, отличной от ожидаемых
   *   32 байт, — безопасная структурная диагностика с ожидаемой и
   *   фактической длиной.
   *
   * Предусловие: `csprng` отличен от null (проверяется в ensureKey до вызова).
   */
  private async generateKeyBytes(): Promise<Uint8Array> {
    const csprng = this.csprng;
    if (csprng === null) {
      throw new CsprngNotConfiguredError();
    }

    let bytes: Uint8Array;
    try {
      bytes = await csprng.getRandomBytes(DATABASE_KEY_LENGTH_BYTES);
    } catch {
      // Безопасная диагностика (§8): произвольный текст ошибки генератора
      // может содержать пользовательские данные и SQL-подобные фрагменты —
      // он не копируется и не передаётся как `cause`; объект ошибки
      // не используется вовсе (достигается только факт сбоя вызова).
      throw new CsprngGenerationError({ kind: 'generator-rejected' });
    }

    if (bytes == null || bytes.length !== DATABASE_KEY_LENGTH_BYTES) {
      // Безопасная структурная диагностика: ожидаемая и фактическая длины
      // (числа) — без материалов ключа и без произвольных текстов.
      throw new CsprngGenerationError({
        kind: 'invalid-length',
        expectedBytes: DATABASE_KEY_LENGTH_BYTES,
        receivedBytes: bytes == null ? null : bytes.length,
      });
    }
    return bytes;
  }
}