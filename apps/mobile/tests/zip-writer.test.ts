/**
 * Тесты ZIP-writer (RB-BK1, план §2.2; решение владельца 2026-12-26:
 * ручной STORE-writer без зависимостей): CRC32 по стандартным векторам,
 * структура архива (local headers / central directory / EOCD),
 * детерминированность байтов, валидация входов.
 *
 * Чтение и проверку CRC32 выполняет независимый zip-reader
 * (побитовая реализация CRC32 — cross-check табличной).
 */
import { BackupError } from '../src/backup/errors';
import { buildZip, crc32 } from '../src/backup/zip-writer';
import type { ZipEntry } from '../src/backup/types';
import { crc32Bitwise, readZip } from './test-utils/zip-reader';

const textEncoder = new TextEncoder();

function entry(name: string, content: string): ZipEntry {
  return { name, bytes: textEncoder.encode(content) };
}

describe('crc32 (стандартные векторы IEEE)', () => {
  it('пустой блок → 0', () => {
    expect(crc32(new Uint8Array(0))).toBe(0);
  });

  it("'a' → 0xE8B7BE43", () => {
    expect(crc32(textEncoder.encode('a'))).toBe(0xe8b7be43);
  });

  it("'123456789' → 0xCBF43926 (эталонный вектор)", () => {
    expect(crc32(textEncoder.encode('123456789'))).toBe(0xcbf43926);
  });

  it("'hello world' → 0x0D4A1185", () => {
    expect(crc32(textEncoder.encode('hello world'))).toBe(0x0d4a1185);
  });

  it('табличная и побитовая реализации совпадают на случайных данных', () => {
    // Детерминированный LCG-генератор байтов (без Math.random).
    let state = 12345;
    const bytes = new Uint8Array(1024);
    for (let i = 0; i < bytes.length; i += 1) {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      bytes[i] = state & 0xff;
    }
    expect(crc32(bytes)).toBe(crc32Bitwise(bytes));
  });
});

describe('buildZip: структура и содержимое', () => {
  it('пустой список записей → валидный пустой архив (только EOCD, 22 байта)', () => {
    const zip = buildZip([]);
    expect(zip.length).toBe(22);
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    expect(view.getUint32(0, true)).toBe(0x06054b50);
    expect(view.getUint16(8, true)).toBe(0); // записей на диске
    expect(view.getUint16(10, true)).toBe(0); // всего записей
    expect(view.getUint32(12, true)).toBe(0); // размер central directory
    // Пустой CD: смещение 0 (конвенция: Python zipfile пишет тот же
    // расклад для пустого архива — EOCD сразу за пустой local-областью).
    expect(view.getUint32(16, true)).toBe(0); // offset central directory
    expect(readZip(zip).entries).toEqual([]);
  });

  it('одна запись: имя, данные, STORE, размеры совпадают', () => {
    const zip = buildZip([entry('manifest.json', '{"a":1}')]);
    const { entries } = readZip(zip);
    expect(entries.length).toBe(1);
    expect(entries[0]!.name).toBe('manifest.json');
    expect(new TextDecoder().decode(entries[0]!.data)).toBe('{"a":1}');
    expect(entries[0]!.compressedSize).toBe(entries[0]!.uncompressedSize);
    expect(entries[0]!.localHeaderOffset).toBe(0);
  });

  it('фиксированные DOS-время/дата в local header (детерминизм)', () => {
    const zip = buildZip([entry('a.txt', 'x')]);
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    expect(view.getUint32(0, true)).toBe(0x04034b50); // local signature
    expect(view.getUint16(4, true)).toBe(20); // версия 2.0
    expect(view.getUint16(8, true)).toBe(0); // метод STORE
    expect(view.getUint16(10, true)).toBe(0x0000); // время 00:00:00
    expect(view.getUint16(12, true)).toBe(0x0021); // дата 1980-01-01
  });

  it('несколько записей: порядок сохраняется, бинарные данные round-trip', () => {
    const binary = new Uint8Array([0x00, 0xff, 0x7f, 0x80, 0x0d, 0x0a, 0x00]);
    const zip = buildZip([
      { name: 'first.bin', bytes: binary },
      entry('second.txt', 'plain, "quoted"\nvalue'),
      entry('empty.txt', ''),
    ]);
    const { entries } = readZip(zip);
    expect(entries.map((e) => e.name)).toEqual(['first.bin', 'second.txt', 'empty.txt']);
    expect(Array.from(entries[0]!.data)).toEqual(Array.from(binary));
    expect(new TextDecoder().decode(entries[1]!.data)).toBe('plain, "quoted"\nvalue');
    expect(entries[2]!.data.length).toBe(0);
    expect(entries[2]!.crc32).toBe(0); // CRC32 пустого блока
  });

  it('большая запись (100 КБ) round-trip', () => {
    const big = new Uint8Array(100 * 1024);
    for (let i = 0; i < big.length; i += 1) {
      big[i] = i % 251;
    }
    const zip = buildZip([{ name: 'big.bin', bytes: big }]);
    const { entries } = readZip(zip);
    expect(entries[0]!.data.length).toBe(big.length);
    expect(Array.from(entries[0]!.data)).toEqual(Array.from(big));
  });
});

describe('buildZip: детерминированность (критерий приёмки §3.2)', () => {
  it('повторная сборка на одинаковых входах → байт-идентичный архив', () => {
    const entries: ZipEntry[] = [
      entry('manifest.json', '{"backup_format_version":1}'),
      entry('recipe.csv', 'id,name\r\nr1,"Ethiopia, X"\r\n'),
      entry('brew_session.csv', 'id\r\nb1\r\n'),
    ];
    const first = buildZip(entries);
    const second = buildZip(entries);
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(true);
  });

  it('перестановка входов меняет байты (порядок значим)', () => {
    const a = entry('a.txt', 'a');
    const b = entry('b.txt', 'b');
    const ab = buildZip([a, b]);
    const ba = buildZip([b, a]);
    expect(Buffer.from(ab).equals(Buffer.from(ba))).toBe(false);
  });
});

describe('buildZip: валидация входов', () => {
  it('пустое имя записи → BACKUP_SERIALIZATION_ERROR', () => {
    try {
      buildZip([entry('', 'data')]);
      throw new Error('ожидалось исключение');
    } catch (error) {
      expect((error as BackupError).code).toBe('BACKUP_SERIALIZATION_ERROR');
    }
  });

  it('дубликат имени записи → BACKUP_SERIALIZATION_ERROR', () => {
    try {
      buildZip([entry('dup.txt', 'a'), entry('dup.txt', 'b')]);
      throw new Error('ожидалось исключение');
    } catch (error) {
      expect((error as BackupError).code).toBe('BACKUP_SERIALIZATION_ERROR');
    }
  });
});