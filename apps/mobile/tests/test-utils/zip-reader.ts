/**
 * Test-only ZIP reader (RB-BK1): разбирает архивы, собранные
 * buildZip, и проверяет CRC32 НЕЗАВИСИМОЙ побитовой реализацией
 * (cross-check табличного CRC32 writer'а: две реализации алгоритма
 * не должны расходиться).
 *
 * Читатель строже writer'а: проверяет сигнатуры local/central header,
 * совпадение имён, длины данных и CRC32 каждой записи.
 */

/** Запись, извлечённая из ZIP-архива. */
export interface ZipReadEntry {
  readonly name: string;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly data: Uint8Array;
}

/** Результат разбора ZIP-архива. */
export interface ZipReadResult {
  readonly entries: ZipReadEntry[];
}

const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;

/**
 * Побитовый CRC32 (IEEE) — независимая реализация для cross-check
 * (в отличие от табличной в zip-writer.ts).
 */
export function crc32Bitwise(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Разбирает ZIP-архив (STORE): находит EOCD, обходит central directory,
 * для каждой записи читает local header и данные, сверяет CRC32.
 * Любое расхождение бросает Error (тест падает с сообщением).
 */
export function readZip(bytes: Uint8Array): ZipReadResult {
  if (bytes.length < 22) {
    throw new Error('Архив меньше минимального EOCD (22 байта).');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const textDecoder = new TextDecoder();

  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= 0; i -= 1) {
    if (view.getUint32(i, true) === END_OF_CENTRAL_DIRECTORY_SIGNATURE) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('EOCD не найден (сигнатура 0x06054b50 отсутствует).');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirectorySize = view.getUint32(eocdOffset + 12, true);
  const centralDirectoryOffset = view.getUint32(eocdOffset + 16, true);
  if (centralDirectoryOffset + centralDirectorySize > eocdOffset) {
    throw new Error('Central directory выходит за границы EOCD.');
  }

  const entries: ZipReadEntry[] = [];
  let position = centralDirectoryOffset;
  for (let n = 0; n < totalEntries; n += 1) {
    if (view.getUint32(position, true) !== CENTRAL_DIRECTORY_SIGNATURE) {
      throw new Error(`Central directory entry #${n}: сигнатура не совпадает.`);
    }
    const crc32 = view.getUint32(position + 16, true);
    const compressedSize = view.getUint32(position + 20, true);
    const uncompressedSize = view.getUint32(position + 24, true);
    const nameLength = view.getUint16(position + 28, true);
    const localHeaderOffset = view.getUint32(position + 42, true);
    const name = textDecoder.decode(
      bytes.subarray(position + 46, position + 46 + nameLength),
    );

    if (view.getUint32(localHeaderOffset, true) !== LOCAL_FILE_HEADER_SIGNATURE) {
      throw new Error(`Запись "${name}": сигнатура local header не совпадает.`);
    }
    const method = view.getUint16(localHeaderOffset + 8, true);
    if (method !== 0) {
      throw new Error(`Запись "${name}": метод сжатия ${method} != STORE (0).`);
    }
    const localNameLength = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLength = view.getUint16(localHeaderOffset + 28, true);
    const localName = textDecoder.decode(
      bytes.subarray(localHeaderOffset + 30, localHeaderOffset + 30 + localNameLength),
    );
    if (localName !== name) {
      throw new Error(`Запись #${n}: имя в local header не совпадает с central directory.`);
    }

    const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength;
    const data = bytes.subarray(dataStart, dataStart + uncompressedSize);
    if (data.length !== uncompressedSize) {
      throw new Error(`Запись "${name}": данные короче заявленного размера.`);
    }
    const actualCrc = crc32Bitwise(data);
    if (actualCrc !== crc32) {
      throw new Error(
        `Запись "${name}": CRC32 не совпадает (ожидалось 0x${crc32.toString(16)}, получено 0x${actualCrc.toString(16)}).`,
      );
    }

    entries.push({
      name,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      data,
    });
    position += 46 + nameLength;
  }

  if (position !== centralDirectoryOffset + centralDirectorySize) {
    throw new Error('Размер central directory не совпадает с фактической обходной длиной.');
  }
  return { entries };
}