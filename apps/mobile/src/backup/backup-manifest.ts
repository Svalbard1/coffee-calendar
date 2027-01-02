/**
 * manifest.json резервной копии (RB-BK1, план §2.3; LO-2).
 *
 * Минимальный утверждённый состав — ровно четыре поля: версия формата
 * резервной копии, версия приложения, дата создания, контрольные суммы
 * CSV-артефактов (RB-CSM1). Другие поля manifest не утверждены
 * (открытые технические вопросы части 7 OWNER_DECISIONS, п.4:
 * список attachments, device_id — вне среза).
 *
 * created_at — ISO 8601 UTC с миллисекундами (формат
 * new Date().toISOString(), И-14). Валидация: regex + round-trip
 * Y/M/D/H/M/S-компонентов (Date.parse нормализует невозможные календарные
 * даты — одного regex недостаточно).
 *
 * checksums (RB-CSM1, решения владельца Q1=(a)/Q3=(a) от 2027-01-02):
 * sha256 hex каждого CSV-артефакта (64 символа нижнего регистра);
 * manifest.json сам исключён (chicken-and-egg); порядок ключей =
 * порядок каталога BACKUP_ENTITIES (детерминированная сериализация:
 * одна и та же копия → идентичные байты manifest). Поле ОБЯЗАТЕЛЬНО;
 * restore отклоняет manifest без корректной формы checksums.
 */
import { BackupError } from './errors';
import type { BackupManifest } from './types';

/**
 * Версия формата резервной копии (LO-2: фиксируется в manifest).
 * 7 — RB-CSM1: обязательное поле checksums — sha256 hex каждого
 * CSV-артефакта (решения владельца Q1–Q3 от 2027-01-02); restore
 * проверяет суммы СТРОГО до любой мутации БД (LO-6); архивы форматов
 * != 7 отклоняются строгой проверкой версии (механика —
 * restore-validation.ts).
 * 6 — RB-MNT1: добавлены сущности maintenance_rule, maintenance_event,
 * maintenance_void (правила обслуживания и события выполнения,
 * Q1–Q3 владельца 2027-01-02); user_version схемы 9.
 * 5 — RB-FIN1: добавлена колонка calculated_cost в brew_session (RD-B2:
 * замороженная себестоимость сессии, Q1–Q4 владельца 2027-01-02).
 * 4 — RB-CONS1: добавлена сущность brew_log_coffee_consumption (списания
 * кофе при создании приготовления, Q2 владельца 2027-01-01) + FK
 * inventory_movement.brew_session_id → brew_session.id после rebuild
 * таблицы в миграции 007.
 * 3 — RB-EQ3: добавлена сущность brew_session_equipment (связь
 * приготовления ↔ equipment, Q2 владельца 2026-12-31).
 * 2 — RB-EQ1: добавлены сущности equipment и recipe_equipment
 * (Q6 владельца 2026-12-30).
 */
export const BACKUP_FORMAT_VERSION = 7;

/** ISO 8601 UTC с обязательными миллисекундами (формат toISOString). */
const ISO_UTC_WITH_MS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/;

/** sha256 hex: ровно 64 символа нижнего регистра (RB-CSM1). */
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Проверяет, что строка — корректная дата ISO 8601 UTC: формат и
 * round-trip компонентов (невозможные календарные даты отклоняются).
 */
export function isValidIsoUtcTimestamp(value: string): boolean {
  const match = ISO_UTC_WITH_MS_RE.exec(value);
  if (match === null) {
    return false;
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    return false;
  }
  return (
    parsed.getUTCFullYear() === Number(match[1])
    && parsed.getUTCMonth() + 1 === Number(match[2])
    && parsed.getUTCDate() === Number(match[3])
    && parsed.getUTCHours() === Number(match[4])
    && parsed.getUTCMinutes() === Number(match[5])
    && parsed.getUTCSeconds() === Number(match[6])
    && parsed.getUTCMilliseconds() === Number(match[7])
  );
}

/**
 * Валидирует форму checksums (RB-CSM1, Q3=(a)): непустой объект;
 * ключи — непустые строки без обрамляющих пробелов (имена CSV-файлов
 * каталога); значения — 64 символа нижнего регистра hex. Состав
 * ключей (ровно имена всех CSV формата, 1:1 с каталогом) проверяется
 * на стороне restore в validateManifestBytes.
 */
function validateChecksumShape(
  checksums: Readonly<Record<string, string>>,
): void {
  const entries = Object.entries(checksums);
  if (entries.length === 0) {
    throw new BackupError(
      'BACKUP_SERIALIZATION_ERROR',
      'Checksums для manifest пусты.',
    );
  }
  for (const [fileName, digest] of entries) {
    if (fileName === '' || fileName !== fileName.trim()) {
      throw new BackupError(
        'BACKUP_SERIALIZATION_ERROR',
        'Ключ checksums пуст или содержит обрамляющие пробелы.',
      );
    }
    if (!SHA256_HEX_RE.test(digest)) {
      throw new BackupError(
        'BACKUP_SERIALIZATION_ERROR',
        `Значение checksums файла ${fileName} не является 64-символьным hex нижнего регистра.`,
      );
    }
  }
}

/**
 * Собирает manifest минимального утверждённого состава (LO-2: ровно
 * четыре поля). Валидирует appVersion (непустая, без обрамляющих
 * пробелов), created_at (корректная календарная дата) и форму
 * checksums — fail-fast до обращения к БД (критерий приёмки RB-BK1:
 * «некорректная дата → ошибка сериализации, артефакт не создаётся»).
 */
export function buildManifest(input: {
  readonly appVersion: string;
  readonly createdAt: string;
  readonly checksums: Readonly<Record<string, string>>;
}): BackupManifest {
  if (input.appVersion === '' || input.appVersion !== input.appVersion.trim()) {
    throw new BackupError(
      'BACKUP_SERIALIZATION_ERROR',
      'Версия приложения для manifest пуста или содержит обрамляющие пробелы.',
    );
  }
  if (!isValidIsoUtcTimestamp(input.createdAt)) {
    throw new BackupError(
      'BACKUP_SERIALIZATION_ERROR',
      'Дата создания копии для manifest не является корректной датой ISO 8601 UTC.',
    );
  }
  validateChecksumShape(input.checksums);
  return {
    backup_format_version: BACKUP_FORMAT_VERSION,
    app_version: input.appVersion,
    created_at: input.createdAt,
    checksums: input.checksums,
  };
}

/**
 * Сериализует manifest в JSON: компактный (без пробелов), порядок ключов
 * фиксирован (вставка литерала): backup_format_version, app_version,
 * created_at, checksums (checksums — ПОСЛЕ created_at, RB-CSM1).
 * Внутри checksums порядок ключей вставки (порядок каталога сущностей,
 * детерминирован). Один и тот же manifest → идентичные байты.
 */
export function manifestToJson(manifest: BackupManifest): string {
  return JSON.stringify({
    backup_format_version: manifest.backup_format_version,
    app_version: manifest.app_version,
    created_at: manifest.created_at,
    checksums: manifest.checksums,
  });
}