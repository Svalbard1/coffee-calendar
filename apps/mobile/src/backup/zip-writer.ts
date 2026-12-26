/**
 * Минимальный ZIP-writer (RB-BK1, план §2.2; решение владельца
 * 2026-12-26: ручной writer, STORE, без новых зависимостей).
 *
 * Формат: ZIP 2.0, метод сжатия STORE (0) — «обычный незашифрованный
 * ZIP» (LO-3: без пароля, KDF и AES). Детерминированность: фиксированные
 * DOS-время и дата (1980-01-01 00:00:00), порядок записей = порядок
 * entries; повторная сборка на входах-инвариантах даёт байт-идентичный
 * архив (критерий приёмки §3.2).
 *
 * Структура (little-endian):
 * - local file header (30 байт + имя + данные) на каждую запись;
 * - central directory (46 байт + имя) на каждую запись;
 * - EOCD (22 байта) в конце.
 *
 * CRC32 — стандартный IEEE (полином 0xEDB88320, табличный): это часть
 * формата ZIP, а не «стратегия контрольных сумм» из открытых технических
 * вопросов части 7 OWNER_DECISIONS (та — про дополнительные
 * manifest-чексуммы, вне среза).
 */
import { BackupError } from './errors';
import type { ZipEntry } from './types';

/** Сигнатуры структур ZIP (little-endian). */
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;

/** Метод сжатия STORE (без сжатия). */
const COMPRESSION_METHOD_STORE = 0;
/** Версия заголовка (ZIP 2.0 — достаточно для STORE). */
const ZIP_VERSION = 20;

/**
 * Фиксированные DOS-время и дата (1980-01-01 00:00:00) — источник
 * детерминизма байтов архива; реальные времена записи в формате не
 * используются.
 */
const FIXED_DOS_TIME = 0x0000;
const FIXED_DOS_DATE = 0x0021;

/** Максимальный размер записи/архива для ZIP 2.0 (4 GiB - 1). */
const MAX_ZIP_SIZE = 0xffffffff;

const textEncoder = new TextEncoder();

/** Таблица CRC32 (IEEE 802.3, полином 0xEDB88320 в реверсивном виде). */
const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

/** Контрольная сумма CRC32 (IEEE) байтового блока. */
export function crc32(bytes: Uint8Array): number {
  let accumulator = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    accumulator = CRC32_TABLE[(accumulator ^ bytes[i]) & 0xff]! ^ (accumulator >>> 8);
  }
  return (accumulator ^ 0xffffffff) >>> 0;
}

/**
 * Собирает ZIP-архив (STORE) из записей.
 *
 * Пустой список записей допустим: результат — валидный пустой архив
 * (только EOCD, 22 байта). Пустое имя или дубликат имени — внутренняя
 * несогласованность → BACKUP_SERIALIZATION_ERROR.
 */
export function buildZip(entries: readonly ZipEntry[]): Uint8Array {
  const names = new Set<string>();
  for (const entry of entries) {
    if (entry.name === '') {
      throw new BackupError(
        'BACKUP_SERIALIZATION_ERROR',
        'Пустое имя записи ZIP-архива недопустимо.',
      );
    }
    if (names.has(entry.name)) {
      throw new BackupError(
        'BACKUP_SERIALIZATION_ERROR',
        `Дубликат имени записи ZIP-архива: ${entry.name}.`,
      );
    }
    names.add(entry.name);
    if (entry.bytes.length > MAX_ZIP_SIZE) {
      throw new BackupError(
        'BACKUP_SERIALIZATION_ERROR',
        `Размер записи ZIP-архива превышает предел формата (4 GiB - 1): ${entry.name}.`,
      );
    }
  }

  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const nameBytes = textEncoder.encode(entry.name);
    const data = entry.bytes;
    const checksum = crc32(data);

    const localHeader = new DataView(new ArrayBuffer(30));
    localHeader.setUint32(0, LOCAL_FILE_HEADER_SIGNATURE, true);
    localHeader.setUint16(4, ZIP_VERSION, true);
    localHeader.setUint16(6, 0, true); // флаги: без сжатия, UTF-8-имена ASCII
    localHeader.setUint16(8, COMPRESSION_METHOD_STORE, true);
    localHeader.setUint16(10, FIXED_DOS_TIME, true);
    localHeader.setUint16(12, FIXED_DOS_DATE, true);
    localHeader.setUint32(14, checksum, true);
    localHeader.setUint32(18, data.length, true); // compressed size == size (STORE)
    localHeader.setUint32(22, data.length, true); // uncompressed size
    localHeader.setUint16(26, nameBytes.length, true);
    localHeader.setUint16(28, 0, true); // extra field length

    localParts.push(
      new Uint8Array(localHeader.buffer),
      nameBytes,
      data,
    );

    const centralHeader = new DataView(new ArrayBuffer(46));
    centralHeader.setUint32(0, CENTRAL_DIRECTORY_SIGNATURE, true);
    centralHeader.setUint16(4, ZIP_VERSION, true); // version made by
    centralHeader.setUint16(6, ZIP_VERSION, true); // version needed
    centralHeader.setUint16(8, 0, true); // флаги
    centralHeader.setUint16(10, COMPRESSION_METHOD_STORE, true);
    centralHeader.setUint16(12, FIXED_DOS_TIME, true);
    centralHeader.setUint16(14, FIXED_DOS_DATE, true);
    centralHeader.setUint32(16, checksum, true);
    centralHeader.setUint32(20, data.length, true);
    centralHeader.setUint32(24, data.length, true);
    centralHeader.setUint16(28, nameBytes.length, true);
    centralHeader.setUint16(30, 0, true); // extra field length
    centralHeader.setUint16(32, 0, true); // file comment length
    centralHeader.setUint16(34, 0, true); // disk number start
    centralHeader.setUint16(36, 0, true); // internal attributes
    centralHeader.setUint32(38, 0, true); // external attributes
    centralHeader.setUint32(42, localOffset, true); // offset local header
    centralParts.push(new Uint8Array(centralHeader.buffer), nameBytes);

    localOffset += 30 + nameBytes.length + data.length;
  }

  const centralDirectorySize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const centralDirectoryOffset = localOffset;

  const endRecord = new DataView(new ArrayBuffer(22));
  endRecord.setUint32(0, END_OF_CENTRAL_DIRECTORY_SIGNATURE, true);
  endRecord.setUint16(4, 0, true); // disk number
  endRecord.setUint16(6, 0, true); // disk with central directory
  endRecord.setUint16(8, entries.length, true); // records on this disk
  endRecord.setUint16(10, entries.length, true); // total records
  endRecord.setUint32(12, centralDirectorySize, true);
  endRecord.setUint32(16, centralDirectoryOffset, true);
  endRecord.setUint16(20, 0, true); // comment length

  const totalSize =
    localOffset + centralDirectorySize + 22;
  const result = new Uint8Array(totalSize);
  let position = 0;
  for (const part of localParts) {
    result.set(part, position);
    position += part.length;
  }
  for (const part of centralParts) {
    result.set(part, position);
    position += part.length;
  }
  result.set(new Uint8Array(endRecord.buffer), position);
  return result;
}