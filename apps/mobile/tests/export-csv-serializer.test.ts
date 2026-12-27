/**
 * Тесты CSV-сериализатора User Export (RB-UE1, план §2 Q5-A; решение
 * владельца 2026-12-27): RFC 4180 кавычкование, отличие null от пустой
 * строки, запрет float (UP-1/UP-2/RD-B1), нейтрализация CSV injection
 * (практика OWASP), CRLF-разделитель включая завершающий, валидация
 * длин строк.
 */
import {
  formatCsvValue,
  neutralizeCsvField,
  quoteCsvField,
  serializeExportCsv,
} from '../src/export/csv-serializer';
import { ExportError } from '../src/export/errors';

const HEADERS = ['id', 'name', 'value'];

describe('neutralizeCsvField (решение Q5-A)', () => {
  it('нейтрализует строки с опасного стартового символа префиксом \'', () => {
    expect(neutralizeCsvField('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(neutralizeCsvField('+cmd /x')).toBe("'+cmd /x");
    expect(neutralizeCsvField('-1')).toBe("'-1");
    expect(neutralizeCsvField('@user')).toBe("'@user");
    expect(neutralizeCsvField('\tvalue')).toBe("'\tvalue");
    expect(neutralizeCsvField('\rvalue')).toBe("'\rvalue");
  });

  it('не трогает безопасные строки (опасный символ не в начале)', () => {
    expect(neutralizeCsvField('x=y')).toBe('x=y');
    expect(neutralizeCsvField('a-b')).toBe('a-b');
    expect(neutralizeCsvField('plain')).toBe('plain');
    expect(neutralizeCsvField('')).toBe('');
  });
});

describe('quoteCsvField (RFC 4180)', () => {
  it('кавычует поля со специсимволами и пустые строки', () => {
    expect(quoteCsvField('a,b')).toBe('"a,b"');
    expect(quoteCsvField('a"b')).toBe('"a""b"');
    expect(quoteCsvField('a\nb')).toBe('"a\nb"');
    expect(quoteCsvField('')).toBe('""');
  });

  it('не кавыдует безопасные поля', () => {
    expect(quoteCsvField('plain')).toBe('plain');
    expect(quoteCsvField('a b')).toBe('a b');
  });
});

describe('formatCsvValue', () => {
  it('null → пустое поле, пустая строка → кавычки (отличие сохранено)', () => {
    expect(formatCsvValue(null)).toBe('');
    expect(formatCsvValue('')).toBe('""');
  });

  it('строки: нейтрализация injection + кавычкование', () => {
    expect(formatCsvValue('Espresso')).toBe('Espresso');
    expect(formatCsvValue('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(formatCsvValue('a,b')).toBe('"a,b"');
    expect(formatCsvValue('\rstart')).toBe(`"'\rstart"`);
  });

  it('целые числа — десятичная запись; float запрещён (UP-1/UP-2/RD-B1)', () => {
    expect(formatCsvValue(0)).toBe('0');
    expect(formatCsvValue(42)).toBe('42');
    expect(formatCsvValue(-7)).toBe('-7');
    expect(formatCsvValue(123n)).toBe('123');
    expect(() => formatCsvValue(1.5)).toThrow(ExportError);
    expect(() => formatCsvValue(1.5)).toThrow(/UP-1/);
    expect(() => formatCsvValue(Number.NaN)).toThrow(ExportError);
    expect(() => formatCsvValue(Number.POSITIVE_INFINITY)).toThrow(ExportError);
  });

  it('посторонние типы → EXPORT_INVALID_ROW', () => {
    const cases: unknown[] = [true, false, {}, [], undefined, () => undefined];
    for (const value of cases) {
      let error: unknown;
      try {
        formatCsvValue(value);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ExportError);
      expect((error as ExportError).code).toBe('EXPORT_INVALID_ROW');
    }
  });
});

describe('serializeExportCsv', () => {
  it('заголовки + строки данных, CRLF включая завершающий', () => {
    const csv = serializeExportCsv(HEADERS, [
      ['1', 'Espresso', '18'],
      ['2', null, ''],
    ]);
    // Пустая строка '' экранируется кавычками (""), null — пустое поле без кавычек.
    expect(csv).toBe('id,name,value\r\n1,Espresso,18\r\n2,,""\r\n');
  });

  it('нулевое число строк — документ только с заголовками', () => {
    expect(serializeExportCsv(HEADERS, [])).toBe('id,name,value\r\n');
  });

  it('несовпадение длины строки → EXPORT_SERIALIZATION_ERROR', () => {
    let error: unknown;
    try {
      serializeExportCsv(HEADERS, [['1', 'x']]);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ExportError);
    expect((error as ExportError).code).toBe('EXPORT_SERIALIZATION_ERROR');
    expect((error as Error).message).toContain('ожидалось 3');
  });

  it('injection-кейсы в полном документе: префикс и кавычки', () => {
    const csv = serializeExportCsv(['note'], [['=1+1'], ['safe'], ['-drop']]);
    expect(csv).toBe("note\r\n'=1+1\r\nsafe\r\n'-drop\r\n");
  });
});