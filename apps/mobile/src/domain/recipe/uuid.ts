/**
 * Генератор UUIDv7 (RFC 9562) для идентификаторов Recipe (§2.3: id задаётся
 * устройством; соглашение UUIDv7 — Inventory `op_id`/id, §2.6).
 *
 * Источник случайных байтов внедряется (конструктор repository / параметр
 * функции): в продакшене — expo-crypto `Crypto.getRandomBytesAsync`
 * (решение владельца 2026-12-24, см. src/db/csprng.ts; `Math.random()`
 * запрещён), в тестах — детерминированный источник. Домен не импортирует
 * expo-crypto напрямую: ядро остаётся тестируемым без нативных модулей
 * (тот же принцип, что src/db/connection.ts → RawSqlExecutor).
 */

/** Источник случайных байтов (совместим с src/db/csprng.ts Csprng). */
export interface RandomSource {
  getRandomBytes(length: number): Promise<Uint8Array>;
}

const HEX_DIGITS = '0123456789abcdef';

/**
 * Собирает UUIDv7 из 16 случайных байтов и текущей метки времени (ms):
 * - bytes 0..5 — unix timestamp в ms (48 бит, big-endian);
 * - bytes 6..7 — version 7 (4 бита) + rand_a (12 бит);
 * - byte 8 — variant (10xx, 2 бита) + rand_b (6 бит);
 * - bytes 9..15 — rand_b (остальные 48 бит).
 *
 * Формат: 8-4-4-4-12 hex-символов в нижнем регистре.
 */
export function formatUuidV7(timeMs: number, random: Uint8Array): string {
  if (random.length < 16) {
    throw new Error('uuid-v7: требуется не менее 16 случайных байтов');
  }
  const bytes = new Uint8Array(16);
  // 48-битная метка времени (ms since epoch).
  const ts = BigInt(Math.trunc(timeMs));
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);
  // Version 7: старшие 4 бита bytes[6] = 0b0111.
  bytes[6] = 0x70 | (random[6] & 0x0f);
  bytes[7] = random[7];
  // Variant RFC 4122: старшие 2 бита bytes[8] = 0b10.
  bytes[8] = 0x80 | (random[8] & 0x3f);
  for (let i = 9; i < 16; i += 1) {
    bytes[i] = random[i];
  }

  let hex = '';
  for (let i = 0; i < 16; i += 1) {
    const byte = bytes[i];
    hex += HEX_DIGITS[(byte >> 4) & 0x0f];
    hex += HEX_DIGITS[byte & 0x0f];
    if (i === 3 || i === 5 || i === 7 || i === 9) {
      hex += '-';
    }
  }
  return hex;
}

/**
 * Генерирует UUIDv7: метка времени — `Date.now()` (или внедрённые часы),
 * случайные байты — из внедрённого источника (не менее 16 байт).
 */
export async function generateUuidV7(
  randomSource: RandomSource,
  nowMs: number = Date.now(),
): Promise<string> {
  const random = await randomSource.getRandomBytes(16);
  if (random == null || random.length < 16) {
    throw new Error('uuid-v7: источник случайных байтов вернул недостаточную длину');
  }
  return formatUuidV7(nowMs, random);
}

/**
 * Проверка синтаксиса UUID (8-4-4-4-12, hex). Версию не проверяет:
 * доменный инвариант «id — UUIDv7» контролируется при генерации.
 */
export function isUuidFormat(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}