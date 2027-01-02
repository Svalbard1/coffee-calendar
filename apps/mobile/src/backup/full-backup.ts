/**
 * Сборка Full Backup (RB-BK1, план §§2.2–2.4; LO-2/LO-3/LO-5).
 *
 * Результат среза — буфер байт ZIP-архива + метаданные; запись на
 * устройство (системный диалог выбора места) и показ предупреждения
 * пользователю (LO-3) — UI-этап, вне среза (TB-8 Open).
 *
 * Состав архива (план §2.2): manifest.json первым, затем CSV сущностей
 * в порядке каталога BACKUP_ENTITIES; плоские имена без каталогов
 * (attachments/ не создаётся — LO-5: появляется только при поддержке
 * пользовательских файлов). manifest содержит sha256 каждого CSV
 * (RB-CSM1: checksums в порядке каталога; manifest.json исключён —
 * chicken-and-egg).
 *
 * Детерминизм: created_at — вход (deps.nowIso), имена файлов архива и
 * порядок записей фиксированы; повторная сборка на неизменных данных и
 * том же nowIso даёт байт-идентичный архив (включая manifest).
 */
import type { CoffeeCalendarDatabase } from '../db/database-layer';
import { APP_VERSION } from './app-version';
import { buildManifest, manifestToJson } from './backup-manifest';
import { exportAllEntities } from './entity-export';
import { sha256Hex } from './sha256';
import type { EntityExport, FullBackupResult, ZipEntry } from './types';
import { buildZip } from './zip-writer';

/** Имя файла копии, детерминированное от created_at (план §2.4). */
export function backupFileName(createdAt: string): string {
  // created_at валидирован buildManifest до вызова: формат гарантирован.
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{3}Z$/.exec(createdAt);
  if (match === null) {
    throw new Error('Некорректная дата создания копии для имени файла.');
  }
  const stamp = `${match[1]}${match[2]}${match[3]}T${match[4]}${match[5]}${match[6]}Z`;
  return `coffee-calendar-backup-${stamp}.zip`;
}

/** Зависимости сборки Full Backup. */
export interface FullBackupOptions {
  /** Источник текущего времени (UTC ISO 8601 с миллисекундами); по умолчанию new Date(). */
  readonly nowIso?: () => string;
}

const textEncoder = new TextEncoder();

/**
 * Собирает Full Backup: CSV всех сущностей + manifest.json в одном
 * незашифрованном ZIP (LO-3). Пустая БД валидна: CSV содержат только
 * заголовки колонок.
 */
export async function buildFullBackup(
  db: CoffeeCalendarDatabase,
  options: FullBackupOptions = {},
): Promise<FullBackupResult> {
  const nowIso = options.nowIso ?? (() => new Date().toISOString());
  const createdAt = nowIso();

  const entities = await exportAllEntities(db);

  // Контрольные суммы (RB-CSM1): sha256 по байтам каждого CSV в порядке
  // каталога BACKUP_ENTITIES (порядок вставки ключей checksums = порядок
  // каталога — детерминированная сериализация manifest); manifest.json
  // исключён (chicken-and-egg). buildManifest валидирует вход и форму
  // checksums до создания артефакта (fail fast: некорректная дата не
  // порождает частичный ZIP).
  const csvBytesByEntity = entities.map(
    (entity: EntityExport): Uint8Array => textEncoder.encode(entity.csv),
  );
  const checksums: Record<string, string> = {};
  for (let i = 0; i < entities.length; i += 1) {
    checksums[entities[i].fileName] = sha256Hex(csvBytesByEntity[i]);
  }
  const manifest = buildManifest({ appVersion: APP_VERSION, createdAt, checksums });

  const entries: ZipEntry[] = [
    { name: 'manifest.json', bytes: textEncoder.encode(manifestToJson(manifest)) },
    ...entities.map((entity: EntityExport, index: number): ZipEntry => ({
      name: entity.fileName,
      bytes: csvBytesByEntity[index],
    })),
  ];

  return {
    zipBytes: buildZip(entries),
    fileName: backupFileName(createdAt),
    manifest,
    entities,
  };
}