/**
 * CSV-сериализация сущностей резервной копии (RB-BK1, план §2.1;
 * proposal утверждён владельцем 2026-12-26).
 *
 * Правила (в границах утверждённых решений UP-1/UP-2/RD-B1/И-14):
 * - кавычкование по RFC 4180: поле в кавычках, если содержит `,` `"` CR/LF
 *   либо является пустой строкой; кавычка внутри поля удваивается;
 * - null → пустое поле без кавычек; пустая строка '' → `""` (отличие null
 *   от пустой строки сохранено);
 * - целые числа сериализуются без десятичной части и exponent-формата
 *   (запрет float: UP-1/UP-2/RD-B1); нецелое число → BACKUP_INVALID_ROW;
 * - даты — как в БД: ISO 8601 UTC (И-14), дословно (lossless);
 * - JSON-поля (method_params) — дословно как в БД (компактный JSON);
 * - разделитель записей — CRLF (RFC 4180), включая завершающий;
 * - данные сериализуются дословно (lossless): защита от CSV-инъекций —
 *   на стороне потребителя CSV (Excel и т.п.), экранирование префиксом
 *   `'` в data-слое НЕ выполняется (изменение данных недопустимо).
 */
import { BackupError } from './errors';

/** Символы, требующие кавычкования поля по RFC 4180. */
const CSV_SPECIAL_CHAR_RE = /[",\r\n]/;

/**
 * Форматирует одно значение CSV-поля.
 *
 * null → '' (пустое поле без кавычек); '' → '""' (кавычкованная пустая
 * строка); integer/bigint → десятичная запись; прочее → BACKUP_INVALID_ROW
 * (повреждённые данные хранения: REAL/посторонний тип в колонке,
 * где схема требует integer/TEXT).
 */
export function formatCsvValue(value: unknown): string {
  if (value === null) {
    return '';
  }
  if (typeof value === 'string') {
    return quoteCsvField(value);
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new BackupError(
        'BACKUP_INVALID_ROW',
        'Нецелое числовое значение в данных хранения: сериализация float запрещена (UP-1/UP-2/RD-B1).',
      );
    }
    return String(value);
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  throw new BackupError(
    'BACKUP_INVALID_ROW',
    'Значение неизвестного типа в данных хранения: ожидался TEXT/INTEGER/NULL.',
  );
}

/** Кавыдует поле по RFC 4180 при необходимости (специальные символы или пустая строка). */
export function quoteCsvField(value: string): string {
  if (value === '' || CSV_SPECIAL_CHAR_RE.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

/**
 * Сериализует таблицу в CSV: строка заголовков + строки данных.
 *
 * Разделитель записей — CRLF; записей может быть ноль (тогда файл
 * содержит только заголовки — валидно для пустых таблиц).
 * Длина каждой строки данных обязана совпадать с числом заголовков:
 * расхождение → BACKUP_SERIALIZATION_ERROR (внутренняя несогласованность).
 */
export function serializeCsv(
  headers: readonly string[],
  rows: readonly (readonly unknown[])[],
): string {
  const lines: string[] = [headers.map(quoteCsvField).join(',')];
  for (const row of rows) {
    if (row.length !== headers.length) {
      throw new BackupError(
        'BACKUP_SERIALIZATION_ERROR',
        `Несовпадение длины строки с заголовками: ожидалось ${headers.length} полей, получено ${row.length}.`,
      );
    }
    lines.push(row.map(formatCsvValue).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}