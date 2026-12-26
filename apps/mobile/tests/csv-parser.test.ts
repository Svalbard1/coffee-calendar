/**
 * CSV parser (RB-BK2): обратная операция serializeCsv (RB-BK1).
 * Свойство round-trip: serializeCsv -> parseCsvRecords -> csvFieldToValue
 * возвращает исходные значения дословно (null / '' / кавычки / CRLF /
 * пробелы / числа-как-текст). Некорректный ввод — fail-closed
 * (RestoreError RESTORE_CSV_ERROR).
 */
import { serializeCsv } from '../src/backup/csv-serializer';
import { parseCsvRecords } from '../src/backup/csv-parser';
import { csvFieldToValue } from '../src/backup/restore-validation';
import { RestoreError } from '../src/backup/errors';

function expectCsvErrorCode(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(RestoreError);
  expect((caught as RestoreError).code).toBe('RESTORE_CSV_ERROR');
}

describe('parseCsvRecords: round-trip с serializeCsv', () => {
  it('спецсимволы: null, пустая строка, запятые, кавычки, CRLF, пробелы', () => {
    const values: (string | null)[] = [
      null,
      '',
      'simple',
      'with,comma',
      'with"quote',
      'with\nnewline',
      'with\r\ncrlf',
      ' padded ',
      '007',
      '123',
      'true',
      'ёжики',
      'tab\tchar',
      'a"b"c',
    ];
    const csv = serializeCsv(['v'], values.map((value) => [value]));
    const records = parseCsvRecords(csv);
    // Заголовок + строки данных; завершающий CRLF не создаёт запись.
    expect(records.length).toBe(values.length + 1);
    expect(records[0]!.map((field) => field.text)).toEqual(['v']);
    for (let i = 0; i < values.length; i += 1) {
      expect(csvFieldToValue(records[i + 1]![0]!)).toBe(values[i]);
    }
  });

  it('несколько полей: кавычкование только где нужно', () => {
    const csv = serializeCsv(['a', 'b', 'c'], [['x', 'y,z', 'q"q']]);
    const records = parseCsvRecords(csv);
    expect(records.length).toBe(2);
    expect(records[1]!.map((field) => csvFieldToValue(field))).toEqual(['x', 'y,z', 'q"q']);
  });

  it('заголовок не кавычкован (простые имена колонок)', () => {
    const records = parseCsvRecords('id,name\r\n');
    expect(records[0]!.map((field) => field.quoted)).toEqual([false, false]);
  });

  it('только заголовок -> одна запись', () => {
    const records = parseCsvRecords('id,name,notes\r\n');
    expect(records.length).toBe(1);
    expect(records[0]!.length).toBe(3);
  });

  it('пустой вход -> ноль записей', () => {
    expect(parseCsvRecords('')).toEqual([]);
  });

  it('пустая запись внутри файла -> одна запись с одним пустым полем', () => {
    const records = parseCsvRecords('a,b\r\n\r\nc,d\r\n');
    expect(records.length).toBe(3);
    expect(records[1]!.length).toBe(1);
    expect(csvFieldToValue(records[1]![0]!)).toBeNull();
  });

  it('многострочное кавычкованное поле сохраняет \\n', () => {
    const records = parseCsvRecords('"line1\nline2",x\r\n');
    expect(records.length).toBe(1);
    expect(csvFieldToValue(records[0]![0]!)).toBe('line1\nline2');
    expect(csvFieldToValue(records[0]![1]!)).toBe('x');
  });

  it('удвоенная кавычка внутри кавычкованного поля', () => {
    const records = parseCsvRecords('"say ""hi""",x\r\n');
    expect(csvFieldToValue(records[0]![0]!)).toBe('say "hi"');
  });

  it('одиночный \\r как разделитель записей (терпимо)', () => {
    const records = parseCsvRecords('a\rb\r');
    expect(records.length).toBe(2);
    expect(csvFieldToValue(records[0]![0]!)).toBe('a');
    expect(csvFieldToValue(records[1]![0]!)).toBe('b');
  });
});

describe('parseCsvRecords: некорректный ввод (fail-closed)', () => {
  it('кавычка внутри некавычкованного поля -> ошибка', () => {
    expectCsvErrorCode(() => parseCsvRecords('ab"cd\r\n'));
  });

  it('незакрытая кавычка -> ошибка', () => {
    expectCsvErrorCode(() => parseCsvRecords('"abc\r\n'));
  });

  it('содержимое после закрывающей кавычки -> ошибка', () => {
    expectCsvErrorCode(() => parseCsvRecords('"abc"def\r\n'));
  });

  it('кавычка после контента в некавычкованном поле -> ошибка', () => {
    expectCsvErrorCode(() => parseCsvRecords('abc"d,def\r\n'));
  });
});