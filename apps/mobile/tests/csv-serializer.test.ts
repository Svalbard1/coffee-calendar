/**
 * Тесты CSV-сериализатора (RB-BK1, план §2.1; proposal утверждён
 * владельцем 2026-12-26): RFC 4180 кавычкование, отличие null от пустой
 * строки, запрет float (UP-1/UP-2/RD-B1), CRLF-разделители, коды ошибок.
 */
import { BackupError } from '../src/backup/errors';
import { formatCsvValue, quoteCsvField, serializeCsv } from '../src/backup/csv-serializer';

describe('formatCsvValue (план §2.1)', () => {
  it('null → пустое поле без кавычек', () => {
    expect(formatCsvValue(null)).toBe('');
  });

  it('пустая строка → кавычкованная "" (отличие от null сохранено)', () => {
    expect(formatCsvValue('')).toBe('""');
  });

  it('обычная строка без спецсимволов → без кавычек', () => {
    expect(formatCsvValue('Ethiopia Yirgacheffe')).toBe('Ethiopia Yirgacheffe');
  });

  it('строка с запятой → в кавычках', () => {
    expect(formatCsvValue('a,b')).toBe('"a,b"');
  });

  it('строка с кавычкой → кавычка удваивается и поле в кавычках', () => {
    expect(formatCsvValue('say "hi"')).toBe('"say ""hi"""');
  });

  it('строка с LF и CR → в кавычках (RFC 4180 multiline)', () => {
    expect(formatCsvValue('line1\nline2')).toBe('"line1\nline2"');
    expect(formatCsvValue('carriage\rreturn')).toBe('"carriage\rreturn"');
  });

  it('смесь запятой, кавычек и переводов строки', () => {
    expect(formatCsvValue('Ethiopia, "natural"\nsecond'))
      .toBe('"Ethiopia, ""natural""\nsecond"');
  });

  it('целые числа → десятичная запись без exponent-формы', () => {
    expect(formatCsvValue(0)).toBe('0');
    expect(formatCsvValue(42)).toBe('42');
    expect(formatCsvValue(-15)).toBe('-15');
    expect(formatCsvValue(125000)).toBe('125000');
  });

  it('bigint → десятичная запись', () => {
    expect(formatCsvValue(BigInt('9007199254740993'))).toBe('9007199254740993');
  });

  it('нецелое число → BACKUP_INVALID_ROW (float запрещён, UP-1/UP-2/RD-B1)', () => {
    expect(() => formatCsvValue(1.5)).toThrow(BackupError);
    expect(() => formatCsvValue(1.5)).toThrow(/UP-1/);
    try {
      formatCsvValue(1.5);
      throw new Error('ожидалось исключение');
    } catch (error) {
      expect((error as BackupError).code).toBe('BACKUP_INVALID_ROW');
    }
  });

  it('NaN и Infinity → BACKUP_INVALID_ROW', () => {
    expect(() => formatCsvValue(Number.NaN)).toThrow(BackupError);
    expect(() => formatCsvValue(Number.POSITIVE_INFINITY)).toThrow(BackupError);
  });

  it('undefined → BACKUP_INVALID_ROW (undefined не является значением SQLite)', () => {
    try {
      formatCsvValue(undefined);
      throw new Error('ожидалось исключение');
    } catch (error) {
      expect((error as BackupError).code).toBe('BACKUP_INVALID_ROW');
      expect((error as BackupError).name).toBe('BackupError');
    }
  });

  it('boolean/object/array → BACKUP_INVALID_ROW (посторонние типы)', () => {
    expect(() => formatCsvValue(true)).toThrow(BackupError);
    expect(() => formatCsvValue({})).toThrow(BackupError);
    expect(() => formatCsvValue([])).toThrow(BackupError);
  });
});

describe('quoteCsvField', () => {
  it('кавыкует только при необходимости', () => {
    expect(quoteCsvField('plain')).toBe('plain');
    expect(quoteCsvField('')).toBe('""');
    expect(quoteCsvField('a"b')).toBe('"a""b"');
  });
});

describe('serializeCsv (план §2.1)', () => {
  it('только заголовки → строка заголовков + CRLF', () => {
    expect(serializeCsv(['id', 'name'], [])).toBe('id,name\r\n');
  });

  it('заголовки + строки данных → CRLF между записями, завершающий CRLF', () => {
    const csv = serializeCsv(['id', 'value'], [
      ['a', '1'],
      ['b', '2'],
    ]);
    expect(csv).toBe('id,value\r\na,1\r\nb,2\r\n');
  });

  it('спецсимволы в заголовках кавыкуются (защита от коллизий)', () => {
    expect(serializeCsv(['we"ird'], [['x']])).toBe('"we""ird"\r\nx\r\n');
  });

  it('нулевая длина строки при непустых заголовках → BACKUP_SERIALIZATION_ERROR', () => {
    try {
      serializeCsv(['id', 'name'], [['only-one']]);
      throw new Error('ожидалось исключение');
    } catch (error) {
      expect((error as BackupError).code).toBe('BACKUP_SERIALIZATION_ERROR');
    }
  });

  it('избыточная длина строки → BACKUP_SERIALIZATION_ERROR', () => {
    try {
      serializeCsv(['id'], [['a', 'b']]);
      throw new Error('ожидалось исключение');
    } catch (error) {
      expect((error as BackupError).code).toBe('BACKUP_SERIALIZATION_ERROR');
    }
  });

  it('детерминированность: один вход → идентичный вывод', () => {
    const headers = ['id', 'notes'];
    const rows: readonly (readonly unknown[])[] = [
      ['r1', null],
      ['r2', ''],
      ['r3', 'x,y'],
    ];
    expect(serializeCsv(headers, rows)).toBe(serializeCsv(headers, rows));
  });
});