/**
 * Zustand-стор экрана «Данные» (RB-UI5, Q1–Q5 = все (a)).
 *
 * Три действия над замороженным data layer'ом:
 * - Full Backup (buildFullBackup, RB-BK1) → временный файл в cache →
 *   системное меню «Отправить» (Q1=(a));
 * - Full Restore (restoreFullBackup, RB-BK2) — двухшаговое подтверждение
 *   (Q5=(a)): шаг 1 — превью манифеста архива (created_at, app_version,
 *   число CSV-сущностей) + предупреждение о полной замене данных,
 *   шаг 2 — применение (Q2=(a): документ-пикер с фильтром .zip);
 * - User Export (buildUserExport, RB-UE1) → ZIP-контейнер (src/files/,
 *   LO-7) → временный файл → «Отправить» (Q3=(a)).
 *
 * Файловые операции — внедряемая зависимость (DataFileGateway,
 * src/files/), тесты не трогают реальную ФС. Временный файл удаляется
 * после завершения передачи, в том числе при ошибке (раздел 7 брифа,
 * п.4). Кнопки блокируются на время busy-операции (раздел 7, п.5).
 *
 * Безопасность: ошибки data layer'а и файлового модуля показываются
 * как «КОД: сообщение» (сообщения уже безопасны — §8 Stage 4.1);
 * неизвестные ошибки — обобщённое сообщение без утечки деталей
 * (прецедент describeBrewSessionError).
 */
import { create } from 'zustand';

import { buildFullBackup } from '../backup/full-backup';
import { BackupError, RestoreError } from '../backup/errors';
import { restoreFullBackup } from '../backup/full-restore';
import { validateManifestBytes } from '../backup/restore-validation';
import type { BackupManifest } from '../backup/types';
import { readZipArchive } from '../backup/zip-reader';
import type { CoffeeCalendarDatabase } from '../db/database-layer';
import { ExportError } from '../export/errors';
import { buildUserExport } from '../export/user-export';
import type { ExportEntitySummary } from '../export/types';
import { DataFilesError } from '../files/errors';
import { buildExportZip, type ExportZipEntry } from '../files/export-zip';
import type { DataFileGateway } from '../files/types';

/** Имя манифеста в архиве Full Backup (константа формата RB-BK1). */
const MANIFEST_FILE = 'manifest.json';
/** MIME-тип передаваемых ZIP-артефактов. */
const ZIP_MIME_TYPE = 'application/zip';

/** Активная операция стора (null — idle; блокирует остальные действия). */
export type DataOperationKind = 'backup' | 'restore-preview' | 'restore-apply' | 'export';

/** Итог успешного создания резервной копии (для экрана). */
export interface DataBackupSummary {
  /** Имя файла копии из result.fileName (coffee-calendar-backup-<метка>.zip). */
  readonly fileName: string;
  /** Дата копии — manifest.created_at (ISO 8601 UTC). */
  readonly createdAt: string;
}

/** Превью архива — шаг 1 подтверждения восстановления (Q5=(a)). */
export interface RestorePreviewSummary {
  /** Имя выбранного пользователем файла. */
  readonly fileName: string;
  /** Манифест архива (created_at, app_version, backup_format_version). */
  readonly manifest: BackupManifest;
  /** Число CSV-сущностей в архиве (записи с расширением .csv). */
  readonly entityFileCount: number;
}

/** Итог успешного восстановления (для экрана). */
export interface DataRestoreSummary {
  /** Манифест восстановленного архива. */
  readonly manifest: BackupManifest;
  /** Число восстановленных строк по сущностям (таблицам). */
  readonly restoredCounts: Readonly<Record<string, number>>;
}

/** Итог успешного экспорта (для экрана). */
export interface DataExportSummary {
  /** Имя ZIP-контейнера экспорта. */
  readonly fileName: string;
  /** Сводка сущностей: имя и число строк (10 сущностей каталога). */
  readonly entitySummaries: readonly ExportEntitySummary[];
}

export interface DataStoreState {
  /** Активная операция или null (idle); кнопки экрана заблокированы. */
  readonly busyOperation: DataOperationKind | null;
  /** Безопасное сообщение последней ошибки или null. */
  readonly error: string | null;
  /** Результат последнего успешного создания копии или null. */
  readonly backupResult: DataBackupSummary | null;
  /** Превью выбранного архива (шаг 1) или null. */
  readonly restorePreview: RestorePreviewSummary | null;
  /** Результат последнего успешного восстановления или null. */
  readonly restoreResult: DataRestoreSummary | null;
  /** Результат последнего успешного экспорта или null. */
  readonly exportResult: DataExportSummary | null;
  /** Создать резервную копию и передать через системное меню (Q1=(a)). */
  readonly createBackup: () => Promise<void>;
  /** Выбрать архив восстановления и построить превью (шаг 1, Q2/Q5=(a)). */
  readonly pickRestoreFile: () => Promise<void>;
  /** Подтвердить восстановление: применить выбранный архив (шаг 2). */
  readonly confirmRestore: () => Promise<void>;
  /** Отменить превью восстановления (вернуться к выбору файла). */
  readonly cancelRestore: () => void;
  /** Собрать User Export, упаковать в ZIP-контейнер и передать (Q3=(a)). */
  readonly runExport: () => Promise<void>;
  /** Скрыть сообщение об ошибке. */
  readonly clearError: () => void;
}

/**
 * Safe-mapping ошибок data layer'а и файлового модуля (прецедент
 * describeBrewSessionError): типизированные ошибки показывают код и
 * сообщение (они безопасны по контракту §8); неизвестные — обобщённое
 * сообщение без утечки деталей.
 */
export function describeDataError(error: unknown): string {
  if (
    error instanceof BackupError ||
    error instanceof RestoreError ||
    error instanceof ExportError ||
    error instanceof DataFilesError
  ) {
    return `${error.code}: ${error.message}`;
  }
  return 'Непредвиденная ошибка; повторите попытку.';
}

/**
 * Превью архива без применения (шаг 1 подтверждения): структура и CRC32
 * проверяются readZipArchive, манифест — validateManifestBytes (те же
 * проверки, что и в фазе 1–2 restoreFullBackup, но только чтение).
 * Ошибки — RestoreError (RESTORE_ARCHIVE_ERROR / RESTORE_MANIFEST_ERROR).
 */
function buildRestorePreview(fileName: string, bytes: Uint8Array): RestorePreviewSummary {
  const entries = readZipArchive(bytes);
  let manifestBytes: Uint8Array | null = null;
  let entityFileCount = 0;
  for (const entry of entries) {
    if (entry.name === MANIFEST_FILE) {
      manifestBytes = entry.data;
    } else if (entry.name.endsWith('.csv')) {
      entityFileCount += 1;
    }
  }
  if (manifestBytes === null) {
    throw new RestoreError('RESTORE_ARCHIVE_ERROR', 'Архив не содержит manifest.json.');
  }
  const manifest = validateManifestBytes(manifestBytes);
  return { fileName, manifest, entityFileCount };
}

/**
 * Фабрика стора «Данные»: единое соединение БД (контейнер приложения)
 * и внедряемый файловый гейтвей. Тесты передают фейковый гейтвей и не
 * трогают реальную ФС.
 */
export function createDataStore(
  db: CoffeeCalendarDatabase,
  files: DataFileGateway,
) {
  // Активная операция вне состояния: гонка двух быстрых нажатий не
  // должна допускать второй вход до первого set().
  let activeOperation: DataOperationKind | null = null;
  // Ожидание подтверждения (шаг 2): байты и метаданные выбранного
  // архива живут здесь, а не в реактивном состоянии.
  let pendingRestore: {
    readonly fileName: string;
    readonly bytes: Uint8Array;
  } | null = null;

  return create<DataStoreState>()((set) => ({
    busyOperation: null,
    error: null,
    backupResult: null,
    restorePreview: null,
    restoreResult: null,
    exportResult: null,

    clearError: () => set({ error: null }),

    cancelRestore: () => {
      if (activeOperation !== null) {
        return;
      }
      pendingRestore = null;
      set({ restorePreview: null });
    },

    createBackup: async () => {
      if (activeOperation !== null) {
        return;
      }
      activeOperation = 'backup';
      set({ busyOperation: 'backup', error: null });
      let temporaryUri: string | null = null;
      try {
        const result = await buildFullBackup(db);
        temporaryUri = await files.writeTemporaryFile(result.fileName, result.zipBytes);
        await files.shareFile(temporaryUri, {
          mimeType: ZIP_MIME_TYPE,
          dialogTitle: 'Передать резервную копию',
        });
        set({
          backupResult: {
            fileName: result.fileName,
            createdAt: result.manifest.created_at,
          },
        });
      } catch (error) {
        set({ error: describeDataError(error) });
      } finally {
        if (temporaryUri !== null) {
          try {
            await files.deleteFile(temporaryUri);
          } catch {
            // Очистка cache-файла best-effort: недоступность удаления не
            // отменяет уже завершённую передачу и пользователю не показывается.
          }
        }
        activeOperation = null;
        set({ busyOperation: null });
      }
    },

    pickRestoreFile: async () => {
      if (activeOperation !== null) {
        return;
      }
      activeOperation = 'restore-preview';
      set({ busyOperation: 'restore-preview', error: null });
      try {
        const picked = await files.pickArchiveFile();
        if (picked === null) {
          // Отмена пикера — состояние не меняется (пользователь вернётся).
          return;
        }
        // Fallback клиентской проверки расширения (раздел 7 брифа, п.3):
        // MIME-фильтр SAF может пропускать .zip с unexpected-типом.
        if (!picked.fileName.toLowerCase().endsWith('.zip')) {
          throw new DataFilesError(
            'FILES_PICK_ERROR',
            'Выберите файл резервной копии с расширением .zip.',
          );
        }
        const bytes = await files.readFileBytes(picked.uri);
        const preview = buildRestorePreview(picked.fileName, bytes);
        pendingRestore = { fileName: picked.fileName, bytes };
        set({ restorePreview: preview, restoreResult: null });
      } catch (error) {
        pendingRestore = null;
        set({ error: describeDataError(error) });
      } finally {
        activeOperation = null;
        set({ busyOperation: null });
      }
    },

    confirmRestore: async () => {
      if (activeOperation !== null) {
        return;
      }
      const pending = pendingRestore;
      if (pending === null) {
        // Условие недостижимо из UI (кнопка шага 2 скрыта без превью);
        // защита от прямого вызова — состояние не меняется.
        return;
      }
      activeOperation = 'restore-apply';
      set({ busyOperation: 'restore-apply', error: null });
      try {
        const result = await restoreFullBackup(db, pending.bytes);
        pendingRestore = null;
        set({
          restorePreview: null,
          restoreResult: { manifest: result.manifest, restoredCounts: result.restoredCounts },
        });
      } catch (error) {
        // LO-6: любая ошибка до COMMIT — ROLLBACK, активная БД нетронута;
        // превью сохраняется, повторное подтверждение возможно.
        set({ error: describeDataError(error) });
      } finally {
        activeOperation = null;
        set({ busyOperation: null });
      }
    },

    runExport: async () => {
      if (activeOperation !== null) {
        return;
      }
      activeOperation = 'export';
      set({ busyOperation: 'export', error: null });
      let temporaryUri: string | null = null;
      try {
        const result = await buildUserExport(db);
        const entries: ExportZipEntry[] = result.artifacts.map((artifact) => ({
          name: artifact.fileName,
          content: artifact.content,
        }));
        const fileName = `coffee-calendar-export-${Date.now()}.zip`;
        const container = buildExportZip(entries);
        temporaryUri = await files.writeTemporaryFile(fileName, container);
        await files.shareFile(temporaryUri, {
          mimeType: ZIP_MIME_TYPE,
          dialogTitle: 'Передать экспорт данных',
        });
        set({
          exportResult: { fileName, entitySummaries: result.entitySummaries },
        });
      } catch (error) {
        set({ error: describeDataError(error) });
      } finally {
        if (temporaryUri !== null) {
          try {
            await files.deleteFile(temporaryUri);
          } catch {
            // Очистка cache-файла best-effort (см. createBackup).
          }
        }
        activeOperation = null;
        set({ busyOperation: null });
      }
    },
  }));
}