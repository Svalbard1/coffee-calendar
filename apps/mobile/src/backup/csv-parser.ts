/**
 * RFC 4180 CSV parser (RB-BK2, план §3.3): обратная операция
 * csv-serializer.ts (RB-BK1). Семантика полей идентична serializer'у:
 * - пустое поле БЕЗ кавычек -> null (serializer: null -> '');
 * - пустое поле В кавычках "" -> '' (serializer: '' -> '""');
 * - кавычки внутри поля удваиваются ("");
 * - переводы строк и запятые внутри кавычек — данные.
 *
 * Парсер строгий (fail-closed, недоверенный ввод архива):
 * - кавычка в середине некавычкованного поля (после контента) -> ошибка;
 * - незакрытое кавычкованное поле к EOF -> ошибка;
 * - контент после закрывающей кавычки (не разделитель/конец записи) -> ошибка.
 *
 * Разделители записей: '\n', '\r\n', одиночный '\r' (терпимость к
 * внешним экспортам); внутри кавычек перевод строки — данные.
 * Пустая последняя строка после терминального разделителя не даёт запись.
 *
 * Сообщения об ошибках (RESTORE_CSV_ERROR) не содержат содержимого полей
 * (§8 Stage 4.1): только индекс записи/поля.
 */
import { RestoreError } from './errors';

/** Разобранное поле: текст + признак кавычкования (null vs '' семантика). */
export interface CsvParsedField {
  readonly text: string;
  readonly quoted: boolean;
}

/**
 * Разбирает CSV-текст в записи полей. Позиция (запись, поле) включена
 * в сообщения об ошибках; содержимое полей — нет.
 */
export function parseCsvRecords(text: string): CsvParsedField[][] {
  const records: CsvParsedField[][] = [];
  let record: CsvParsedField[] = [];
  let field = '';
  let quoted = false;
  let inQuotes = false;
  let sawContent = false;
  let afterQuote = false;
  let recordIndex = 0;
  let fieldIndex = 0;

  const fail = (detail: string): never => {
    throw new RestoreError(
      'RESTORE_CSV_ERROR',
      `Структура CSV повреждена (запись ${recordIndex}, поле ${fieldIndex}): ${detail}.`,
    );
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    if (afterQuote) {
      // После закрывающей кавычки допустимы только разделитель или конец записи.
      if (ch !== ',' && ch !== '\n' && ch !== '\r') {
        fail('контент после закрывающей кавычки');
      }
      afterQuote = false;
      // Далее — обычная обработка разделителя/конца записи (поле уже собрано).
    }

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        afterQuote = true;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '"' && !sawContent) {
      // Начало кавычкованного поля — только в начале поля (до контента).
      quoted = true;
      inQuotes = true;
      sawContent = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      fail('кавычка в середине некавычкованного поля');
    }
    if (ch === ',') {
      record.push({ text: field, quoted });
      field = '';
      quoted = false;
      sawContent = false;
      fieldIndex += 1;
      i += 1;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') {
        i += 1;
      }
      record.push({ text: field, quoted });
      records.push(record);
      record = [];
      field = '';
      quoted = false;
      sawContent = false;
      recordIndex += 1;
      fieldIndex = 0;
      i += 1;
      continue;
    }

    field += ch;
    sawContent = true;
    i += 1;
  }

  if (inQuotes) {
    fail('незакрытое кавычкованное поле к концу файла');
  }
  // Терминальный разделитель не создаёт пустую запись; незавершённое поле — создаёт.
  if (sawContent || quoted || field !== '' || record.length > 0) {
    record.push({ text: field, quoted });
    records.push(record);
  }

  return records;
}