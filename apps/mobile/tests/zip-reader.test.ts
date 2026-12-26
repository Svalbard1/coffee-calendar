/**
 * Production ZIP reader (RB-BK2): структура, метод STORE, CRC32,
 * согласованность с тестовым reader'ом. Архив — недоверенный ввод
 * (§8 Stage 4.1): любые повреждения -> RestoreError(RESTORE_ARCHIVE_ERROR).
 */
import { buildZip } from '../src/backup/zip-writer';
import { readZipArchive } from '../src/backup/zip-reader';
import { RestoreError } from '../src/backup/errors';
import { readZip } from './test-utils/zip-reader';

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;

function entry(name: string, text: string): { name: string; bytes: Uint8Array } {
  return { name, bytes: ENCODER.encode(text) };
}

function expectArchiveErrorCode(fn: () => unknown): RestoreError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(RestoreError);
  const restoreError = caught as RestoreError;
  expect(restoreError.code).toBe('RESTORE_ARCHIVE_ERROR');
  return restoreError;
}

describe('readZipArchive: валидный архив', () => {
  it('round-trip: имена и байты идентичны входным, порядок сохранён', () => {
    const entries = [entry('manifest.json', '{"a":1}'), entry('recipe.csv', 'id,name\r\n')];
    const read = readZipArchive(buildZip(entries));
    expect(read.map((item) => item.name)).toEqual(['manifest.json', 'recipe.csv']);
    expect(DECODER.decode(read[0]!.data)).toBe('{"a":1}');
    expect(DECODER.decode(read[1]!.data)).toBe('id,name\r\n');
  });

  it('пустой архив (0 записей) -> пустой список', () => {
    expect(readZipArchive(buildZip([]))).toEqual([]);
  });

  it('согласованность с тестовым reader: те же имена, байты и CRC', () => {
    const entries = [entry('a.csv', 'x\r\n1\r\n'), entry('b.json', '{}')];
    const archive = buildZip(entries);
    const production = readZipArchive(archive);
    const testReader = readZip(archive).entries;
    expect(production.map((item) => item.name)).toEqual(
      testReader.map((item) => item.name),
    );
    for (let i = 0; i < production.length; i += 1) {
      expect(
        Buffer.from(production[i]!.data).equals(Buffer.from(testReader[i]!.data)),
      ).toBe(true);
    }
  });

  it('длинное имя записи round-trip', () => {
    const longName = 'x'.repeat(200) + '.csv';
    const read = readZipArchive(buildZip([entry(longName, 'data')]));
    expect(read[0]!.name).toBe(longName);
  });
});

describe('readZipArchive: недоверенный ввод (§8 Stage 4.1)', () => {
  it('повреждённое тело записи (CRC mismatch) -> RESTORE_ARCHIVE_ERROR', () => {
    const archive = buildZip([entry('a.txt', 'hello world')]);
    // Начало тела записи: local header (30) + имя (5) + extra (0) = 35.
    const corrupted = Uint8Array.from(archive);
    corrupted[35] = corrupted[35]! ^ 0xff;
    expectArchiveErrorCode(() => readZipArchive(corrupted));
  });

  it('повреждённая сигнатура local header -> RESTORE_ARCHIVE_ERROR', () => {
    const archive = buildZip([entry('a.txt', 'data')]);
    const corrupted = Uint8Array.from(archive);
    corrupted[0] = 0x00;
    expectArchiveErrorCode(() => readZipArchive(corrupted));
  });

  it('метод сжатия != STORE в central directory -> RESTORE_ARCHIVE_ERROR', () => {
    const archive = buildZip([entry('a.txt', 'data')]);
    const corrupted = Uint8Array.from(archive);
    const view = new DataView(corrupted.buffer);
    let eocdOffset = -1;
    for (let i = corrupted.length - 22; i >= 0; i -= 1) {
      if (view.getUint32(i, true) === END_OF_CENTRAL_DIRECTORY_SIGNATURE) {
        eocdOffset = i;
        break;
      }
    }
    expect(eocdOffset).toBeGreaterThanOrEqual(0);
    const cdOffset = view.getUint32(eocdOffset + 16, true);
    expect(view.getUint32(cdOffset, true)).toBe(CENTRAL_DIRECTORY_SIGNATURE);
    view.setUint16(cdOffset + 10, 1, true); // deflate вместо STORE
    expectArchiveErrorCode(() => readZipArchive(corrupted));
  });

  it('обрезанный архив (EOCD читается за границами) -> RESTORE_ARCHIVE_ERROR', () => {
    const archive = buildZip([entry('a.txt', 'data')]);
    // Убираем 10 хвостовых байт: сигнатура EOCD ещё находится обратным
    // поиском, но чтение полей central directory выходит за границу.
    expectArchiveErrorCode(() => readZipArchive(archive.slice(0, archive.length - 10)));
  });

  it('обрезанный архив (EOCD разрушен) -> RESTORE_ARCHIVE_ERROR', () => {
    const archive = buildZip([entry('a.txt', 'data')]);
    expectArchiveErrorCode(() => readZipArchive(archive.slice(0, archive.length - 30)));
  });

  it('слишком короткий вход -> RESTORE_ARCHIVE_ERROR', () => {
    expectArchiveErrorCode(() => readZipArchive(new Uint8Array(0)));
    expectArchiveErrorCode(() => readZipArchive(new Uint8Array(10)));
  });

  it('несоответствие CRC в central directory -> RESTORE_ARCHIVE_ERROR', () => {
    const archive = buildZip([entry('a.txt', 'data')]);
    const corrupted = Uint8Array.from(archive);
    const view = new DataView(corrupted.buffer);
    let eocdOffset = -1;
    for (let i = corrupted.length - 22; i >= 0; i -= 1) {
      if (view.getUint32(i, true) === END_OF_CENTRAL_DIRECTORY_SIGNATURE) {
        eocdOffset = i;
        break;
      }
    }
    const cdOffset = view.getUint32(eocdOffset + 16, true);
    view.setUint32(cdOffset + 16, 0xdeadbeef, true); // CRC в central directory
    expectArchiveErrorCode(() => readZipArchive(corrupted));
  });
});