/**
 * Production ZIP reader (RB-BK2, план §3.3 фаза 1): разбор архива,
 * собранного buildZip (RB-BK1, формат LO-2: ZIP STORE, CRC32 IEEE).
 *
 * Отличия от test-utils/zip-reader.ts (test-only cross-check):
 * - ошибки — RestoreError(RESTORE_ARCHIVE_ERROR) с типизированным кодом;
 * - сообщения не содержат имён записей архива (данные архива — недоверенный
 *   ввод; §8 Stage 4.1): только индекс записи и внутренний идентификатор;
 * - дополнительно проверяются метод сжатия и согласованность размеров
 *   в central directory (test-reader проверяет метод только в local header).
 *
 * Читатель fail-closed: любое расхождение структуры, границ или CRC32
 * — ошибка; частичное извлечение запрещено (LO-6: проверка ДО замены).
 */
import { RestoreError } from './errors';
import { crc32 } from './zip-writer';

/** Запись, извлечённая из ZIP-архива (имя + данные). */
export interface ZipArchiveEntry {
  readonly name: string;
  readonly data: Uint8Array;
}

const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;

/** Минимальный размер архива: EOCD без комментария. */
const MIN_ZIP_SIZE = 22;

/**
 * Читает ZIP-архив (только STORE) и возвращает записи в порядке
 * central directory. Бросает RestoreError(RESTORE_ARCHIVE_ERROR) при
 * любом нарушении структуры, границ, метода сжатия или CRC32.
 */
export function readZipArchive(bytes: Uint8Array): readonly ZipArchiveEntry[] {
  if (bytes.length < MIN_ZIP_SIZE) {
    throw new RestoreError(
      'RESTORE_ARCHIVE_ERROR',
      'Архив меньше минимального EOCD (22 байта).',
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const textDecoder = new TextDecoder();

  const readU16 = (offset: number): number => {
    if (offset < 0 || offset + 2 > bytes.length) {
      throw new RestoreError('RESTORE_ARCHIVE_ERROR', 'Чтение за границами архива (uint16).');
    }
    return view.getUint16(offset, true);
  };
  const readU32 = (offset: number): number => {
    if (offset < 0 || offset + 4 > bytes.length) {
      throw new RestoreError('RESTORE_ARCHIVE_ERROR', 'Чтение за границами архива (uint32).');
    }
    return view.getUint32(offset, true);
  };
  const readSignature = (offset: number): number => readU32(offset);

  // 1. EOCD: поиск сигнатуры обратным ходом (архив может содержать комментарий).
  let eocdOffset = -1;
  for (let i = bytes.length - MIN_ZIP_SIZE; i >= 0; i -= 1) {
    if (readSignature(i) === END_OF_CENTRAL_DIRECTORY_SIGNATURE) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new RestoreError(
      'RESTORE_ARCHIVE_ERROR',
      'EOCD не найден (сигнатура 0x06054b50 отсутствует).',
    );
  }

  const entryCount = readU16(eocdOffset + 10);
  const centralDirectorySize = readU32(eocdOffset + 12);
  const centralDirectoryOffset = readU32(eocdOffset + 16);
  if (
    centralDirectoryOffset + centralDirectorySize > eocdOffset
    || centralDirectoryOffset + centralDirectorySize > bytes.length
  ) {
    throw new RestoreError(
      'RESTORE_ARCHIVE_ERROR',
      'Central directory выходит за границы архива.',
    );
  }

  // 2. Обход central directory: проверка структур каждой записи.
  const entries: ZipArchiveEntry[] = [];
  let position = centralDirectoryOffset;
  for (let n = 0; n < entryCount; n += 1) {
    if (position + 46 > bytes.length || readSignature(position) !== CENTRAL_DIRECTORY_SIGNATURE) {
      throw new RestoreError(
        'RESTORE_ARCHIVE_ERROR',
        `Central directory entry #${n}: сигнатура не совпадает или запись вне границ.`,
      );
    }
    const method = readU16(position + 10);
    if (method !== 0) {
      throw new RestoreError(
        'RESTORE_ARCHIVE_ERROR',
        `Central directory entry #${n}: метод сжатия ${method} != STORE (0).`,
      );
    }
    const crc32Expected = readU32(position + 16);
    const compressedSize = readU32(position + 20);
    const uncompressedSize = readU32(position + 24);
    if (compressedSize !== uncompressedSize) {
      throw new RestoreError(
        'RESTORE_ARCHIVE_ERROR',
        `Central directory entry #${n}: размеры сжатых и исходных данных не совпадают (STORE).`,
      );
    }
    const nameLength = readU16(position + 28);
    const extraLength = readU16(position + 30);
    const commentLength = readU16(position + 32);
    const localHeaderOffset = readU32(position + 42);
    const nameEnd = position + 46 + nameLength;
    if (nameEnd + extraLength + commentLength > bytes.length) {
      throw new RestoreError(
        'RESTORE_ARCHIVE_ERROR',
        `Central directory entry #${n}: поле name/extra/comment выходит за границы.`,
      );
    }
    const name = textDecoder.decode(bytes.subarray(position + 46, nameEnd));

    // 3. Local header: сигнатура, метод, согласование имени.
    if (
      localHeaderOffset + 30 > bytes.length
      || readSignature(localHeaderOffset) !== LOCAL_FILE_HEADER_SIGNATURE
    ) {
      throw new RestoreError(
        'RESTORE_ARCHIVE_ERROR',
        `Запись #${n}: сигнатура local header не совпадает или вне границ.`,
      );
    }
    const localMethod = readU16(localHeaderOffset + 8);
    if (localMethod !== 0) {
      throw new RestoreError(
        'RESTORE_ARCHIVE_ERROR',
        `Запись #${n}: метод сжатия local header ${localMethod} != STORE (0).`,
      );
    }
    const localNameLength = readU16(localHeaderOffset + 26);
    const localExtraLength = readU16(localHeaderOffset + 28);
    const localNameEnd = localHeaderOffset + 30 + localNameLength;
    if (localNameEnd + localExtraLength > bytes.length) {
      throw new RestoreError(
        'RESTORE_ARCHIVE_ERROR',
        `Запись #${n}: name/extra local header выходят за границы.`,
      );
    }
    const localName = textDecoder.decode(bytes.subarray(localHeaderOffset + 30, localNameEnd));
    if (localName !== name) {
      throw new RestoreError(
        'RESTORE_ARCHIVE_ERROR',
        `Запись #${n}: имя в local header не совпадает с central directory.`,
      );
    }

    // 4. Данные: границы + CRC32 (табличный IEEE, та же реализация, что writer).
    const dataStart = localNameEnd + localExtraLength;
    const dataEnd = dataStart + uncompressedSize;
    if (dataEnd > bytes.length) {
      throw new RestoreError(
        'RESTORE_ARCHIVE_ERROR',
        `Запись #${n}: данные короче заявленного размера.`,
      );
    }
    const data = bytes.subarray(dataStart, dataEnd);
    const crc32Actual = crc32(data);
    if (crc32Actual !== crc32Expected) {
      throw new RestoreError(
        'RESTORE_ARCHIVE_ERROR',
        `Запись #${n}: CRC32 не совпадает.`,
      );
    }

    entries.push({ name, data });
    position += 46 + nameLength + extraLength + commentLength;
  }

  if (position !== centralDirectoryOffset + centralDirectorySize) {
    throw new RestoreError(
      'RESTORE_ARCHIVE_ERROR',
      'Размер central directory не совпадает с фактической обходной длиной.',
    );
  }

  return entries;
}