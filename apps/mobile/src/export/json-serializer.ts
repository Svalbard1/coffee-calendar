/**
 * JSON-сериализация User Export (RB-UE1, план §2 Q6-A; решение
 * владельца 2026-12-27).
 *
 * Один документ на сущность: плоский массив объектов, ключи — имена
 * колонок схемы в порядке объявления; порядок строк детерминирован
 * (PK ASC — обеспечивает вызывающая сторона). JSON не интерпретируется
 * табличными редакторами как формулы, поэтому документ lossless
 * (решение Q5-A: нейтрализация injection относится только к CSV).
 *
 * Правила (в границах утверждённых решений UP-1/UP-2/RD-B1):
 * - null → null; строки — дословно (экранирование делает JSON);
 * - целые числа — десятичная запись (запрет float: UP-1/UP-2/RD-B1);
 *   нецелое число → EXPORT_INVALID_ROW;
 * - bigint → число, если безопасно для Number; иначе EXPORT_INVALID_ROW;
 * - прочий тип → EXPORT_INVALID_ROW (повреждённые данные хранения);
 * - формат — отступ 2 пробела + завершающий перевод строки (человекочитаемо).
 */
import { ExportError } from './errors';

/**
 * Форматирует одно значение JSON-поля экспорта: проверяет тип и
 * целочисленность, возвращает значение для JSON.stringify.
 */
export function formatJsonValue(value: unknown): unknown {
  if (value === null) {
    return null;
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new ExportError(
        'EXPORT_INVALID_ROW',
        'Нецелое числовое значение в данных хранения: сериализация float запрещена (UP-1/UP-2/RD-B1).',
      );
    }
    return value;
  }
  if (typeof value === 'bigint') {
    const asNumber = Number(value);
    if (!Number.isSafeInteger(asNumber)) {
      throw new ExportError(
        'EXPORT_INVALID_ROW',
        'Целое значение вне диапазона безопасных чисел в данных хранения.',
      );
    }
    return asNumber;
  }
  throw new ExportError(
    'EXPORT_INVALID_ROW',
    'Значение неизвестного типа в данных хранения: ожидался TEXT/INTEGER/NULL.',
  );
}

/**
 * Сериализует таблицу в JSON-документ экспорта: массив объектов
 * (ключи = колонки в порядке объявления). Пустая таблица допустима:
 * документ — пустой массив.
 *
 * Длина каждой строки данных обязана совпадать с числом колонок:
 * расхождение → EXPORT_SERIALIZATION_ERROR (внутренняя несогласованность).
 */
export function serializeExportJson(
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
): string {
  const objects = rows.map((row) => {
    if (row.length !== columns.length) {
      throw new ExportError(
        'EXPORT_SERIALIZATION_ERROR',
        `Несовпадение длины строки с колонками: ожидалось ${columns.length} полей, получено ${row.length}.`,
      );
    }
    const object: Record<string, unknown> = {};
    for (let index = 0; index < columns.length; index += 1) {
      object[columns[index]] = formatJsonValue(row[index]);
    }
    return object;
  });
  return `${JSON.stringify(objects, null, 2)}\n`;
}