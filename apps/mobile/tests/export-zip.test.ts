/**
 * Тесты ZIP-контейнера User Export (RB-UI5, Q3=(a), LO-7): структура
 * STORE + CRC32 проверяется НЕЗАВИСИМЫМ читателем (readZip из
 * test-utils + побитовый CRC32 cross-check) и производственным
 * readZipArchive; порядок записей сохраняется; содержимое UTF-8;
 * детерминированность (повторная упаковка байт-идентична); валидация
 * входа (пустой список, невалидные и дублирующиеся имена).
 *
 * Контейнер — НЕ формат Full Backup: manifest.json не требуется,
 * src/backup/zip-writer.ts не используется (LO-7).
 */
import { readZipArchive } from '../src/backup/zip-reader';
import { DataFilesError } from '../src/files/errors';
import { buildExportZip } from '../src/files/export-zip';
import { crc32Bitwise, readZip } from './test-utils/zip-reader';

const TEXT_DECODER = new TextDecoder();

function expectZipError(action: () => Uint8Array): void {
  let error: unknown = null;
  try {
    action();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(DataFilesError);
  expect((error as DataFilesError).code).toBe('EXPORT_ZIP_ERROR');
}

describe('buildExportZip', () => {
  test('упаковывает записи и читается независимым читателем', () => {
    const entries = [
      { name: 'recipe.csv', content: 'id,name\nrec-001,Ethiopia\n' },
      { name: 'recipe.json', content: '[{"id":"rec-001"}]\n' },
    ];
    const container = buildExportZip(entries);

    // Независимый читатель: сигнатуры, имена, длины, CRC32 (побитовый).
    const { entries: read } = readZip(container);
    expect(read.map((entry) => entry.name)).toEqual(['recipe.csv', 'recipe.json']);
    expect(TEXT_DECODER.decode(read[0]?.data ?? new Uint8Array())).toBe(entries[0]?.content ?? '');
    expect(TEXT_DECODER.decode(read[1]?.data ?? new Uint8Array())).toBe(entries[1]?.content ?? '');
    for (const entry of read) {
      expect(entry.crc32).toBe(crc32Bitwise(entry.data));
    }

    // Производственный читатель формата (структура валидна для readZipArchive).
    const production = readZipArchive(container);
    expect(production.map((entry) => entry.name)).toEqual(['recipe.csv', 'recipe.json']);
    expect(TEXT_DECODER.decode(production[0]?.data ?? new Uint8Array())).toBe(entries[0]?.content ?? '');
  });

  test('детерминированность: повторная упаковка байт-идентична', () => {
    const entries = [
      { name: 'recipe.csv', content: 'id,name\nrec-001,Ethiopia\n' },
      { name: 'recipe.json', content: '[{"id":"rec-001"}]\n' },
    ];
    const first = buildExportZip(entries);
    const second = buildExportZip(entries);
    expect(second).toEqual(first);
  });

  test('пустое содержимое валидно (нулевая длина, CRC32 пустого массива)', () => {
    const container = buildExportZip([{ name: 'brew_void.csv', content: '' }]);
    const { entries } = readZip(container);
    expect(entries.length).toBe(1);
    expect(entries[0]?.data.length).toBe(0);
    expect(entries[0]?.crc32).toBe(crc32Bitwise(new Uint8Array()));
  });

  test('UTF-8 содержимое round-trip (кириллица и эмодзи)', () => {
    // Содержимое смешивает кириллицу, латиницу и эмодзи — проверка UTF-8 round-trip.
    const content = 'Эфиопия «Иргачеффе»\nname,notes\n☕ хорошо\n';
    const container = buildExportZip([{ name: 'recipe.csv', content }]);
    const { entries } = readZip(container);
    expect(TEXT_DECODER.decode(entries[0]?.data ?? new Uint8Array())).toBe(content);
  });

  test('контейнер не требует manifest.json (не формат Full Backup)', () => {
    // LO-7: один ZIP-контейнер экспорта — простая упаковка без манифеста
    // формата RB-BK1; любая структура валидна для readZip.
    const container = buildExportZip([{ name: 'anything.csv', content: 'a\n' }]);
    const { entries } = readZip(container);
    expect(entries.map((entry) => entry.name)).toEqual(['anything.csv']);
    expect(entries.some((entry) => entry.name === 'manifest.json')).toBe(false);
  });

  test('пустой список записей — EXPORT_ZIP_ERROR', () => {
    expectZipError(() => buildExportZip([]));
  });

  test('пустое имя записи — EXPORT_ZIP_ERROR', () => {
    expectZipError(() => buildExportZip([{ name: '', content: 'a' }]));
  });

  test('имя с разделителями пути — EXPORT_ZIP_ERROR', () => {
    expectZipError(() => buildExportZip([{ name: 'dir/recipe.csv', content: 'a' }]));
    expectZipError(() => buildExportZip([{ name: 'dir\\recipe.csv', content: 'a' }]));
  });

  test('дублирующееся имя записи — EXPORT_ZIP_ERROR', () => {
    expectZipError(() =>
      buildExportZip([
        { name: 'recipe.csv', content: 'a' },
        { name: 'recipe.csv', content: 'b' },
      ]),
    );
  });
});