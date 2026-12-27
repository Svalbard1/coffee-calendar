/**
 * CSV-сериализация User Export (RB-UE1, план §2 Q5-A; решение владельца
 * 2026-12-27).
 *
 * Отличается от сериализатора Full Backup (src/backup/csv-serializer.ts,
 * RB-BK1): тот намеренно lossless для restore; этот предназначен для
 * открытия в табличных редакторах и нейтрализует CSV injection
 * (USER_FLOWS §11): строковые поля, начинающиеся с `=`, `+`, `-`, `@`,
 * TAB или CR, префиксуются символом `'` (практика OWASP). CSV экспорта
 * не претендует на byte-identical round-trip — восстановление — зона
 * ответственности Full Backup (LO-7).
 *
 * Правила (в границах утверждённых решений UP-1/UP-2/RD-B1/И-14):
 * - кавычкование по RFC 4180: поле в кавычках, если содержит `,` `"` CR/LF
 *   либо является пустой строкой; кавычка внутри поля удваивается;
 * - null → пустое поле без кавычек; пустая строка '' → `""` (отличие null
 *   от пустой строки сохранено);
 * - целые числа сериализуются без десятичной части и exponent-формата
 *   (запрет float: UP-1/UP-2/RD-B1); нецелое число → EXPORT_INVALID_ROW;
 * - даты — как в БД: ISO 8601 UTC (И-14), дословно;
 * - JSON-поля (method_params) — дословно как в БД (компактный JSON);
 * - разделитель записей — CRLF (RFC 4180), включая завершающий.
 */
import { ExportError } from './errors';

/** Символы, требующие кавычкования поля по RFC 4180. */
const CSV_SPECIAL_CHAR_RE = /[",\r\n]/;

/**
 * Опасные стартовые символы CSV-поля (formula injection): табличные
 * редакторы могут интерпретировать такое поле как формулу.
 * Нейтрализация — префикс `'` (решение владельца Q5-A).
 */
const CSV_INJECTION_PREFIX_RE = /^[=+\-@\t\r]/;

/** Нейтрализует CSV-поле от formula injection (префикс `'`, Q5-A). */
export function neutralizeCsvField(value: string): string {
  return CSV_INJECTION_PREFIX_RE.test(value) ? `'${value}` : value;
}

/** Кавыдует поле по RFC 4180 при необходимости (специальные символы или пустая строка). */
export function quoteCsvField(value: string): string {
  if (value === '' || CSV_SPECIAL_CHAR_RE.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

/**
 * Форматирует одно значение CSV-поля экспорта.
 *
 * null → '' (пустое поле без кавычек); '' → '""' (кавычкованная пустая
 * строка); строка → нейтрализация injection + кавычкование; integer →
 * десятичная запись; bigint → десятичная запись; прочее →
 * EXPORT_INVALID_ROW (повреждённые данные хранения: REAL/посторонний
 * тип в колонке, где схема требует integer/TEXT).
 */
export function formatCsvValue(value: unknown): string {
  if (value === null) {
    return '';
  }
  if (typeof value === 'string') {
    return quoteCsvField(neutralizeCsvField(value));
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new ExportError(
        'EXPORT_INVALID_ROW',
        'Нецелое числовое значение в данных хранения: сериализация float запрещена (UP-1/UP-2/RD-B1).',
      );
    }
    return String(value);
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  throw new ExportError(
    'EXPORT_INVALID_ROW',
    'Значение неизвестного типа в данных хранения: ожидался TEXT/INTEGER/NULL.',
  );
}

/**
 * Сериализует таблицу в CSV экспорта: строка заголовков + строки данных.
 *
 * Разделитель записей — CRLF; записей может быть ноль (тогда файл
 * содержит только заголовки — валидно для пустых таблиц и для таблиц,
 * полностью отфильтрованных tombstone-политикой). Длина каждой строки
 * данных обязана совпадать с числом заголовков: расхождение →
 * EXPORT_SERIALIZATION_ERROR (внутренняя несогласованность).
 */
export function serializeExportCsv(
  headers: readonly string[],
  rows: readonly (readonly unknown[])[],
): string {
  const lines: string[] = [headers.map(quoteCsvField).join(',')];
  for (const row of rows) {
    if (row.length !== headers.length) {
      throw new ExportError(
        'EXPORT_SERIALIZATION_ERROR',
        `Несовпадение длины строки с заголовками: ожидалось ${headers.length} полей, получено ${row.length}.`,
      );
    }
    lines.push(row.map(formatCsvValue).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}