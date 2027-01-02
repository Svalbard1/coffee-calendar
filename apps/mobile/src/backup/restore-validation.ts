/**
 * Валидация Full Backup до применения (RB-BK2, план §3.3 фаза 2, LO-6):
 * «приложение проверяет архив, CSV-файлы, целостность данных и связи
 * между сущностями» — всё до единственной транзакции замены.
 *
 * Уровни проверки (чистые функции, без БД):
 * 1. validateManifestBytes — состав manifest.json (4 утверждённых поля,
 *    backup_format_version === BACKUP_FORMAT_VERSION (7), ISO 8601 UTC,
 *    форма checksums: ровно имена CSV каталога формата, sha256 hex
 *    64 символа нижнего регистра; неизвестные поля игнорируются);
 * 2. verifyArtifactChecksums (RB-CSM1) — повторный sha256 каждого
 *    CSV-артефакта из распакованного ZIP против manifest; первое
 *    расхождение → RESTORE_CHECKSUM_ERROR с именем артефакта;
 * 3. parseEntityCsv — заголовок === каталог формата, построчная валидация
 *    типов (целые без float/экспонент, ISO 8601 UTC даты, валидный JSON,
 *    пустое значение в NOT NULL-колонке — ошибка);
 * 4. validateUniqueKeys / validateRelations — дубликаты PK и FK-сироты
 *    с контекстом (запись, колонка) БЕЗ значений полей (§8 Stage 4.1).
 *
 * CHECK-ограничения домена (enum status/type/unit, диапазоны) НАМЕРЕННО
 * не дублируются: единый источник истины — схема SQLite (вторая линия
 * защиты срабатывает на INSERT внутри транзакции → ROLLBACK, LO-6).
 */
import { isValidIsoUtcTimestamp, BACKUP_FORMAT_VERSION } from './backup-manifest';
import { parseCsvRecords, type CsvParsedField } from './csv-parser';
import { RestoreError } from './errors';
import { sha256Hex } from './sha256';
import {
  RESTORE_ENTITIES,
  RESTORE_RELATIONS,
  type RestoredRow,
  type RestoreEntitySpec,
} from './restore-types';
import type { ZipArchiveEntry } from './zip-reader';
import type { BackupManifest } from './types';

const TEXT_DECODER = new TextDecoder();
const FATAL_TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });

/** sha256 hex: ровно 64 символа нижнего регистра (RB-CSM1). */
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** Индекс колонки в спецификации сущности (внутренние идентификаторы). */
function columnIndex(table: string, column: string): number {
  const spec = RESTORE_ENTITIES.find((entity) => entity.table === table);
  if (spec === undefined) {
    throw new RestoreError('RESTORE_CSV_ERROR', `Неизвестная таблица формата: ${table}.`);
  }
  const index = spec.columns.findIndex((candidate) => candidate.name === column);
  if (index < 0) {
    throw new RestoreError('RESTORE_CSV_ERROR', `Неизвестная колонка формата: ${column}.`);
  }
  return index;
}

/**
 * Валидация manifest.json (LO-2: ровно 4 утверждённых поля).
 * Неизвестные дополнительные поля игнорируются (толерантное чтение,
 * строгая запись). backup_format_version !== BACKUP_FORMAT_VERSION —
 * отказ (кросс-версионный импорт вне среза, открытый вопрос №3 части 7
 * OWNER_DECISIONS); проверка сравнивает с константой BACKUP_FORMAT_VERSION.
 * checksums (RB-CSM1, Q3=(a)) — ОБЯЗАТЕЛЬНЫ: объект, ровно имена всех
 * CSV-артефактов каталога формата (1:1, без лишних и пропущенных
 * ключей), каждое значение — sha256 hex 64 символа нижнего регистра.
 */
export function validateManifestBytes(bytes: Uint8Array): BackupManifest {
  let text: string;
  try {
    text = FATAL_TEXT_DECODER.decode(bytes);
  } catch {
    throw new RestoreError('RESTORE_MANIFEST_ERROR', 'manifest.json: невалидный UTF-8.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RestoreError('RESTORE_MANIFEST_ERROR', 'manifest.json: невалидный JSON.');
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new RestoreError('RESTORE_MANIFEST_ERROR', 'manifest.json: не объект.');
  }
  const fields = parsed as Record<string, unknown>;

  const formatVersion = fields['backup_format_version'];
  if (typeof formatVersion !== 'number' || !Number.isInteger(formatVersion)) {
    throw new RestoreError(
      'RESTORE_MANIFEST_ERROR',
      'manifest.json: backup_format_version не целое число.',
    );
  }
  if (formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new RestoreError(
      'RESTORE_MANIFEST_ERROR',
      `manifest.json: backup_format_version ${formatVersion} != ${BACKUP_FORMAT_VERSION}; `
        + 'кросс-версионный импорт не поддерживается.',
    );
  }

  const appVersion = fields['app_version'];
  if (typeof appVersion !== 'string' || appVersion.length === 0) {
    throw new RestoreError('RESTORE_MANIFEST_ERROR', 'manifest.json: app_version не строка.');
  }

  const createdAt = fields['created_at'];
  if (typeof createdAt !== 'string' || !isValidIsoUtcTimestamp(createdAt)) {
    throw new RestoreError(
      'RESTORE_MANIFEST_ERROR',
      'manifest.json: created_at не ISO 8601 UTC.',
    );
  }

  // checksums (RB-CSM1): объект; ровно имена CSV каталога формата (1:1);
  // каждое значение — sha256 hex 64 символа нижнего регистра. Дубли
  // ключей в JSON-документе схлопываются JSON.parse, поэтому проверка
  // количества ключей ловит и дубли, и лишних/пропущенные имена.
  const checksums = fields['checksums'];
  if (typeof checksums !== 'object' || checksums === null || Array.isArray(checksums)) {
    throw new RestoreError(
      'RESTORE_MANIFEST_ERROR',
      'manifest.json: checksums не объект.',
    );
  }
  const expectedFileNames = new Set(RESTORE_ENTITIES.map((entity) => entity.csvFile));
  const checksumEntries = Object.entries(checksums as Record<string, unknown>);
  if (checksumEntries.length !== expectedFileNames.size) {
    throw new RestoreError(
      'RESTORE_MANIFEST_ERROR',
      `manifest.json: checksums должен содержать ровно ${expectedFileNames.size} ключей — имена CSV каталога формата.`,
    );
  }
  const parsedChecksums: Record<string, string> = {};
  for (const [fileName, digest] of checksumEntries) {
    if (!expectedFileNames.has(fileName)) {
      throw new RestoreError(
        'RESTORE_MANIFEST_ERROR',
        `manifest.json: checksums содержит неизвестный ключ ${fileName}.`,
      );
    }
    if (typeof digest !== 'string' || !SHA256_HEX_RE.test(digest)) {
      throw new RestoreError(
        'RESTORE_MANIFEST_ERROR',
        `manifest.json: checksums файла ${fileName} не является 64-символьным hex нижнего регистра.`,
      );
    }
    parsedChecksums[fileName] = digest;
  }

  return {
    backup_format_version: formatVersion,
    app_version: appVersion,
    created_at: createdAt,
    checksums: parsedChecksums,
  };
}

/**
 * Верификация контрольных сумм CSV-артефактов против manifest (RB-CSM1,
 * Q3=(a)): повторный sha256Hex по байтам каждого CSV из распакованного
 * ZIP и сравнение с manifest. Порядок обхода = порядок ключей manifest
 * (каталог формата, детерминирован); первое расхождение →
 * RestoreError('RESTORE_CHECKSUM_ERROR') с именем артефакта (§8 Stage
 * 4.1: сообщение содержит только имя файла).
 *
 * Артефакты, отсутствующие в архиве, здесь пропускаются: полнота
 * архива (presence всех CSV каталога) проверяется parseAllEntities
 * (RESTORE_CSV_ERROR), а состав ключей checksums — validateManifestBytes.
 */
export function verifyArtifactChecksums(
  manifest: BackupManifest,
  entries: readonly ZipArchiveEntry[],
): void {
  const byName = new Map<string, Uint8Array>();
  for (const entry of entries) {
    byName.set(entry.name, entry.data);
  }
  for (const [fileName, expectedDigest] of Object.entries(manifest.checksums)) {
    const data = byName.get(fileName);
    if (data === undefined) {
      continue;
    }
    if (sha256Hex(data) !== expectedDigest) {
      throw new RestoreError(
        'RESTORE_CHECKSUM_ERROR',
        `Артефакт ${fileName}: sha256 не совпадает с manifest.`,
      );
    }
  }
}

/**
 * Семантика поля CSV (идентична csv-serializer.ts RB-BK1):
 * пустое поле без кавычек -> null; кавычкованное (включая пустое "") -> строка.
 */
export function csvFieldToValue(field: CsvParsedField): string | null {
  if (field.quoted) {
    return field.text;
  }
  return field.text === '' ? null : field.text;
}

/**
 * Разбирает и валидирует один CSV сущности: заголовок === точный набор
 * колонок каталога формата; каждая строка — валидные значения типов.
 * Пустой файл (без заголовка) — ошибка; файл только с заголовком —
 * 0 строк (валидно: пустая таблица).
 */
export function parseEntityCsv(spec: RestoreEntitySpec, text: string): readonly RestoredRow[] {
  const records = parseCsvRecords(text);
  if (records.length === 0) {
    throw new RestoreError(
      'RESTORE_CSV_ERROR',
      `${spec.csvFile}: файл пуст (заголовок отсутствует).`,
    );
  }

  const header = records[0];
  if (header.length !== spec.columns.length) {
    throw new RestoreError(
      'RESTORE_CSV_ERROR',
      `${spec.csvFile}: заголовок содержит ${header.length} полей, каталог формата — ${spec.columns.length}.`,
    );
  }
  for (let c = 0; c < spec.columns.length; c += 1) {
    if (header[c].text !== spec.columns[c].name) {
      throw new RestoreError(
        'RESTORE_CSV_ERROR',
        `${spec.csvFile}: заголовок колонки ${c} не совпадает с каталогом формата.`,
      );
    }
  }

  const rows: RestoredRow[] = [];
  for (let r = 1; r < records.length; r += 1) {
    const record = records[r];
    if (record.length !== spec.columns.length) {
      throw new RestoreError(
        'RESTORE_CSV_ERROR',
        `${spec.csvFile} запись ${r}: ${record.length} полей, каталог формата — ${spec.columns.length}.`,
      );
    }
    const row: (string | number | null)[] = [];
    for (let c = 0; c < spec.columns.length; c += 1) {
      const column = spec.columns[c];
      const field = record[c];
      const raw = csvFieldToValue(field);
      if (raw === null) {
        if (!column.nullable) {
          throw new RestoreError(
            'RESTORE_INVALID_ROW',
            `${spec.csvFile} запись ${r} колонка ${column.name}: пустое значение в NOT NULL-колонке.`,
          );
        }
        row.push(null);
        continue;
      }
      switch (column.type) {
        case 'text':
          row.push(raw);
          break;
        case 'datetime':
          if (!isValidIsoUtcTimestamp(raw)) {
            throw new RestoreError(
              'RESTORE_INVALID_ROW',
              `${spec.csvFile} запись ${r} колонка ${column.name}: не ISO 8601 UTC.`,
            );
          }
          row.push(raw);
          break;
        case 'json':
          try {
            JSON.parse(raw);
          } catch {
            throw new RestoreError(
              'RESTORE_INVALID_ROW',
              `${spec.csvFile} запись ${r} колонка ${column.name}: невалидный JSON.`,
            );
          }
          row.push(raw);
          break;
        case 'integer': {
          if (!/^-?\d+$/.test(raw)) {
            throw new RestoreError(
              'RESTORE_INVALID_ROW',
              `${spec.csvFile} запись ${r} колонка ${column.name}: не целое число.`,
            );
          }
          const numeric = Number(raw);
          if (!Number.isSafeInteger(numeric)) {
            throw new RestoreError(
              'RESTORE_INVALID_ROW',
              `${spec.csvFile} запись ${r} колонка ${column.name}: целое вне безопасного диапазона.`,
            );
          }
          row.push(numeric);
          break;
        }
        default:
          // Достижимо только при ошибке спецификации формата (исчерпывающий union).
          throw new RestoreError(
            'RESTORE_INVALID_ROW',
            `${spec.csvFile} запись ${r} колонка ${column.name}: неизвестный тип формата.`,
          );
      }
    }
    rows.push(row);
  }

  return rows;
}

/**
 * Разбирает все 12 CSV архива (чистая функция, до применения).
 * Отсутствующий файл сущности — RESTORE_CSV_ERROR. Лишние записи
 * архива (не из каталога формата) игнорируются (толерантное чтение).
 */
export function parseAllEntities(
  entries: readonly ZipArchiveEntry[],
): ReadonlyMap<string, readonly RestoredRow[]> {
  const byName = new Map<string, Uint8Array>();
  for (const entry of entries) {
    byName.set(entry.name, entry.data);
  }

  const result = new Map<string, readonly RestoredRow[]>();
  for (const spec of RESTORE_ENTITIES) {
    const data = byName.get(spec.csvFile);
    if (data === undefined) {
      throw new RestoreError(
        'RESTORE_CSV_ERROR',
        `Отсутствует файл сущности ${spec.csvFile}.`,
      );
    }
    let text: string;
    try {
      text = FATAL_TEXT_DECODER.decode(data);
    } catch {
      throw new RestoreError('RESTORE_CSV_ERROR', `${spec.csvFile}: невалидный UTF-8.`);
    }
    result.set(spec.table, parseEntityCsv(spec, text));
  }
  return result;
}

/**
 * Проверка уникальности PRIMARY KEY каждой сущности в архиве
 * (до применения: дубликат — RESTORE_INVALID_ROW с контекстом записи).
 */
export function validateUniqueKeys(
  restored: ReadonlyMap<string, readonly RestoredRow[]>,
): void {
  for (const spec of RESTORE_ENTITIES) {
    const rows = restored.get(spec.table);
    if (rows === undefined) {
      continue;
    }
    const pkIndexes = spec.primaryKey.map((name) => columnIndex(spec.table, name));
    const seen = new Set<string>();
    for (let r = 0; r < rows.length; r += 1) {
      const key = pkIndexes.map((index) => String(rows[r][index])).join('\u0000');
      if (seen.has(key)) {
        throw new RestoreError(
          'RESTORE_INVALID_ROW',
          `${spec.csvFile} запись ${r}: дубликат PRIMARY KEY.`,
        );
      }
      seen.add(key);
    }
  }
}

/**
 * Проверка связей (FK-препроверка ДО применения, LO-6 + открытый
 * вопрос №1 части 7 OWNER_DECISIONS): каждая FK-колонка — строка из
 * множества ID родительской таблицы в этом же архиве. FK-колонки всех
 * связей NOT NULL в схеме, поэтому null здесь недостижим (защита — на
 * разборе); нарушение — ссылка на отсутствующего родителя.
 */
export function validateRelations(
  restored: ReadonlyMap<string, readonly RestoredRow[]>,
): void {
  for (const relation of RESTORE_RELATIONS) {
    const parentRows = restored.get(relation.parentTable);
    const childRows = restored.get(relation.childTable);
    if (parentRows === undefined || childRows === undefined) {
      continue;
    }
    const parentIndex = columnIndex(relation.parentTable, relation.parentColumn);
    const childIndex = columnIndex(relation.childTable, relation.childColumn);
    const parentIds = new Set<string>();
    for (const row of parentRows) {
      const id = row[parentIndex];
      if (typeof id === 'string') {
        parentIds.add(id);
      }
    }
    for (let r = 0; r < childRows.length; r += 1) {
      const value = childRows[r][childIndex];
      if (value === null || typeof value !== 'string') {
        // NOT NULL-колонка: null невозможен после разбора; защита на всякий случай.
        continue;
      }
      if (!parentIds.has(value)) {
        throw new RestoreError(
          'RESTORE_RELATION_ERROR',
          `${relation.childTable} запись ${r}: ${relation.childColumn} отсутствует среди ID ${relation.parentTable}.`,
        );
      }
    }
  }
}