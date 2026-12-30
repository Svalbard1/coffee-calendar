/**
 * Минимальный ZIP-контейнер User Export (RB-UI5, Q3=(a), LO-7).
 *
 * Self-contained writer: НЕ использует src/backup/zip-writer.ts
 * (LO-7 запрещает общий код User Export с src/backup/). Формат:
 * ZIP STORE (без сжатия), имена записей в UTF-8 (bit 11), без data
 * descriptor и без zip64 — контейнер открывается любым стандартным
 * распаковщиком. Это НЕ формат Full Backup: у контейнера экспорта нет
 * manifest.json и нет записей сущностей Full Backup.
 *
 * Детерминизм: фиксированная DOS-метка (1980-01-01 00:00:00), порядок
 * записей = порядок входа; повторная упаковка одних и тех же артефактов
 * даёт байт-идентичный контейнер.
 *
 * Ошибки: DataFilesError(EXPORT_ZIP_ERROR) — пустой список, невалидное
 * имя записи (пустое, с разделителями пути или дубликат) или размер
 * записи сверх лимита u32.
 */
import { DataFilesError } from './errors';

/** Запись ZIP-контейнера: плоское имя файла и содержимое (текст → UTF-8). */
export interface ExportZipEntry {
  /** Имя записи (плоское, без разделителей пути): `<entityName>.csv`/`.json`. */
  readonly name: string;
  /** Содержимое файла (артефакты User Export — строки CSV/JSON). */
  readonly content: string;
}

const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
/** Требуемая версия: 2.0 (покрыта STORE без zip64). */
const VERSION_NEEDED = 20;
/** General purpose bit 11: имена записей в UTF-8. */
const FLAG_UTF8 = 0x0800;
/** Метод сжатия 0 — STORE. */
const METHOD_STORE = 0;
/** DOS-метка 1980-01-01 00:00:00 (детерминизм). */
const DOS_TIME = 0x0000;
const DOS_DATE = 0x0021;
const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;
const END_OF_CENTRAL_DIRECTORY_SIZE = 22;
/** Лимит размера записи: u32 (zip64 не поддерживается). */
const MAX_ENTRY_SIZE = 0xffffffff;

/** Таблица CRC32 (IEEE 802.3, polynomial 0xEDB88320). */
const CRC32_TABLE = buildCrc32Table();

function buildCrc32Table(): Uint32Array {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
}

function crc32(bytes: Uint8Array): number {
  let accumulator = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    const tableIndex = (accumulator ^ bytes[index]) & 0xff;
    accumulator = (CRC32_TABLE[tableIndex] as number) ^ (accumulator >>> 8);
  }
  return (accumulator ^ 0xffffffff) >>> 0;
}

function validateEntryName(name: string, seen: Set<string>): void {
  if (name.length === 0) {
    throw new DataFilesError('EXPORT_ZIP_ERROR', 'Имя записи контейнера пустое.');
  }
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw new DataFilesError('EXPORT_ZIP_ERROR', 'Имя записи должно быть плоским, без разделителей пути.');
  }
  if (seen.has(name)) {
    throw new DataFilesError('EXPORT_ZIP_ERROR', 'Дублирующееся имя записи контейнера.');
  }
  seen.add(name);
}

/**
 * Упаковывает артефакты User Export в ZIP-контейнер (STORE + CRC32).
 *
 * @param entries — записи в детерминированном порядке каталога
 *   (на каждую сущность — CSV, затем JSON; порядок сохраняется).
 * @returns байты контейнера (детерминированные: фиксированная DOS-метка).
 */
export function buildExportZip(entries: readonly ExportZipEntry[]): Uint8Array {
  if (entries.length === 0) {
    throw new DataFilesError('EXPORT_ZIP_ERROR', 'Список артефактов контейнера пуст.');
  }

  const encoder = new TextEncoder();
  const seen = new Set<string>();
  const encoded: { readonly nameBytes: Uint8Array; readonly contentBytes: Uint8Array; readonly crc: number }[] = [];
  for (const entry of entries) {
    validateEntryName(entry.name, seen);
    const nameBytes = encoder.encode(entry.name);
    const contentBytes = encoder.encode(entry.content);
    if (contentBytes.length > MAX_ENTRY_SIZE) {
      throw new DataFilesError('EXPORT_ZIP_ERROR', 'Размер записи превышает лимит ZIP-контейнера.');
    }
    encoded.push({ nameBytes, contentBytes, crc: crc32(contentBytes) });
  }

  let localSize = 0;
  for (const entry of encoded) {
    localSize += LOCAL_HEADER_SIZE + entry.nameBytes.length + entry.contentBytes.length;
  }
  let centralSize = 0;
  for (const entry of encoded) {
    centralSize += CENTRAL_HEADER_SIZE + entry.nameBytes.length;
  }
  const totalSize = localSize + centralSize + END_OF_CENTRAL_DIRECTORY_SIZE;

  const bytes = new Uint8Array(totalSize);
  const view = new DataView(bytes.buffer);
  let offset = 0;
  const localOffsets: number[] = [];

  // Локальные заголовки + данные записей.
  for (const entry of encoded) {
    localOffsets.push(offset);
    view.setUint32(offset, LOCAL_FILE_HEADER_SIGNATURE, true);
    view.setUint16(offset + 4, VERSION_NEEDED, true);
    view.setUint16(offset + 6, FLAG_UTF8, true);
    view.setUint16(offset + 8, METHOD_STORE, true);
    view.setUint16(offset + 10, DOS_TIME, true);
    view.setUint16(offset + 12, DOS_DATE, true);
    view.setUint32(offset + 14, entry.crc, true);
    view.setUint32(offset + 18, entry.contentBytes.length, true);
    view.setUint32(offset + 22, entry.contentBytes.length, true);
    view.setUint16(offset + 26, entry.nameBytes.length, true);
    view.setUint16(offset + 28, 0, true);
    offset += LOCAL_HEADER_SIZE;
    bytes.set(entry.nameBytes, offset);
    offset += entry.nameBytes.length;
    bytes.set(entry.contentBytes, offset);
    offset += entry.contentBytes.length;
  }

  // Central directory.
  const centralOffset = offset;
  for (let index = 0; index < encoded.length; index += 1) {
    const entry = encoded[index] as { readonly nameBytes: Uint8Array; readonly contentBytes: Uint8Array; readonly crc: number };
    view.setUint32(offset, CENTRAL_DIRECTORY_SIGNATURE, true);
    view.setUint16(offset + 4, VERSION_NEEDED, true);
    view.setUint16(offset + 6, VERSION_NEEDED, true);
    view.setUint16(offset + 8, FLAG_UTF8, true);
    view.setUint16(offset + 10, METHOD_STORE, true);
    view.setUint16(offset + 12, DOS_TIME, true);
    view.setUint16(offset + 14, DOS_DATE, true);
    view.setUint32(offset + 16, entry.crc, true);
    view.setUint32(offset + 20, entry.contentBytes.length, true);
    view.setUint32(offset + 24, entry.contentBytes.length, true);
    view.setUint16(offset + 28, entry.nameBytes.length, true);
    view.setUint16(offset + 30, 0, true);
    view.setUint16(offset + 32, 0, true);
    view.setUint16(offset + 34, 0, true);
    view.setUint32(offset + 36, 0, true);
    view.setUint32(offset + 38, 0, true);
    view.setUint32(offset + 42, localOffsets[index] as number, true);
    offset += CENTRAL_HEADER_SIZE;
    bytes.set(entry.nameBytes, offset);
    offset += entry.nameBytes.length;
  }

  // End of central directory.
  view.setUint32(offset, END_OF_CENTRAL_DIRECTORY_SIGNATURE, true);
  view.setUint16(offset + 4, 0, true);
  view.setUint16(offset + 6, 0, true);
  view.setUint16(offset + 8, encoded.length, true);
  view.setUint16(offset + 10, encoded.length, true);
  view.setUint32(offset + 12, centralSize, true);
  view.setUint32(offset + 16, centralOffset, true);
  view.setUint16(offset + 20, 0, true);

  return bytes;
}