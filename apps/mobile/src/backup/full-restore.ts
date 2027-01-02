/**
 * Full Restore (RB-BK2, план §§2–3, LO-6 OWNER_DECISIONS Часть 7):
 * полная замена активных данных приложения содержимым ZIP-архива
 * Full Backup (формат RB-BK1, LO-2/LO-3).
 *
 * Стратегия применения — вариант B (утверждён владельцем 26.12, Q1):
 * in-place транзакция с управлением DELETE-триггерами. Обоснование:
 * - LO-6 утверждает РЕЗУЛЬТАТ (полная замена; при ошибке активная БД
 *   нетронута), staging-файл назван «возможным вариантом реализации»;
 * - атомарность гарантирует SQLite: COMMIT только после успешного
 *   импорта и пост-проверок; любой сбой до COMMIT -> ROLLBACK ->
 *   активные данные не заменены (LO-6);
 * - ноль новых зависимостей (expo-file-system в проекте отсутствует);
 * - одно соединение приложения (SerialMutex), файловой оркестрации нет.
 *
 * Управление триггерами (существенное раскрытие владельцу, Q1):
 * 10 BEFORE DELETE RAISE(ABORT)-триггеров (миграции 002/003/004/005/006:
 * recipe; B-4/B-10 brew_session; recipe_snapshot; brew_void; И-4/И-6/И-7
 * inventory; equipment; recipe_equipment; brew_session_equipment) снимаются
 * на время транзакции и восстанавливаются точными DDL миграций
 * 002/003/004/005/006 после DELETE.
 * Обоснование: LO-6 — более позднее специфичное решение владельца,
 * предписывающее полную замену активных данных; триггеры защищают
 * историю от непреднамеренного удаления. Окно снятия — только внутри
 * одной транзакции на единственном соединении; crash до COMMIT ->
 * ROLLBACK -> триггеры на месте. Паритет набора фиксируется тестом
 * (sqlite_master, restore-parity).
 *
 * Конвейер (LO-6: проверка ДО замены):
 * фаза 1 — чтение архива (zip-reader: структура, STORE, CRC32);
 * фаза 2 — валидация (manifest формата 7: состав полей, версия, форма
 *          checksums; верификация sha256 каждого CSV-артефакта против
 *          manifest — RB-CSM1; заголовки, типы строк, PK-уники,
 *          FK-связи) — чистые функции, без БД; верификация контрольных
 *          сумм строго до любой мутации БД (LO-6);
 * фаза 3 — применение: одна транзакция (DROP триггеров -> DELETE всего
 *          в обратном топологическом порядке -> восстановление
 *          триггеров -> INSERT в топологическом порядке -> пост-проверки
 *          (счётчики строк, foreign_key_check) -> COMMIT).
 *
 * Безопасность (§8 Stage 4.1): значения — только bind-параметры;
 * имена таблиц/колонок/триггеров в SQL — внутренние константы формата
 * (подстановка допустима, прецедент entity-export.ts); сообщения об
 * ошибках не содержат значений полей.
 */
import { CoffeeCalendarDatabase, type TransactionScope } from '../db/database-layer';
import { RestoreError } from './errors';
import {
  RESTORE_DELETE_ORDER,
  RESTORE_DELETE_TRIGGER_DDL,
  RESTORE_DELETE_TRIGGER_NAMES,
  RESTORE_ENTITIES,
  type RestoredRow,
  type RestoreResult,
} from './restore-types';
import {
  parseAllEntities,
  validateManifestBytes,
  validateRelations,
  validateUniqueKeys,
  verifyArtifactChecksums,
} from './restore-validation';
import { readZipArchive, type ZipArchiveEntry } from './zip-reader';
import type { BackupManifest } from './types';

const MANIFEST_FILE = 'manifest.json';

/** Находит байты записи архива по внутреннему имени файла формата. */
function findEntryBytes(
  entries: readonly ZipArchiveEntry[],
  fileName: string,
): Uint8Array {
  for (const entry of entries) {
    if (entry.name === fileName) {
      return entry.data;
    }
  }
  throw new RestoreError(
    'RESTORE_ARCHIVE_ERROR',
    `Архив не содержит файл ${fileName}.`,
  );
}

/**
 * фаза 3 — применение в ОДНОЙ транзакции (единственная точка замены
 * активных данных; любой сбой до COMMIT -> ROLLBACK, активная БД
 * нетронута — LO-6).
 */
async function applyRestore(
  scope: TransactionScope,
  manifest: BackupManifest,
  restored: ReadonlyMap<string, readonly RestoredRow[]>,
): Promise<RestoreResult> {
  // 1. Снятие 10 DELETE-триггеров (окно — только внутри транзакции).
  for (const triggerName of RESTORE_DELETE_TRIGGER_NAMES) {
    await scope.execAsync(`DROP TRIGGER IF EXISTS ${triggerName}`);
  }

  // 2. DELETE всего в обратном топологическом порядке (дети раньше
  //    родителей; FK ON DELETE RESTRICT удовлетворён к моменту удаления
  //    родителя).
  for (const table of RESTORE_DELETE_ORDER) {
    await scope.execAsync(`DELETE FROM ${table}`);
  }

  // 3. Восстановление триггеров точными DDL миграций 002/003/004/005/006.
  for (const ddl of RESTORE_DELETE_TRIGGER_DDL) {
    await scope.execAsync(ddl);
  }

  // 4. INSERT в топологическом порядке (родители раньше детей);
  //    значения — только bind-параметры (§8).
  const restoredCounts: Record<string, number> = {};
  for (const spec of RESTORE_ENTITIES) {
    const rows = restored.get(spec.table) ?? [];
    const columnNames = spec.columns.map((column) => column.name);
    const sql = `INSERT INTO ${spec.table} (${columnNames.join(', ')}) `
      + `VALUES (${columnNames.map(() => '?').join(', ')})`;
    for (const row of rows) {
      await scope.runAsync(sql, [...row]);
    }
    restoredCounts[spec.table] = rows.length;
  }

  // 5. Пост-проверки ДО COMMIT (LO-6: целостность замены).
  for (const spec of RESTORE_ENTITIES) {
    const count = await scope.getFirstAsync<{ total: number }>(
      `SELECT COUNT(*) AS total FROM ${spec.table}`,
    );
    if (count === null || count.total !== restoredCounts[spec.table]) {
      throw new RestoreError(
        'RESTORE_APPLY_ERROR',
        `Пост-проверка: число строк ${spec.table} не совпадает с архивом.`,
      );
    }
  }
  const fkViolations = await scope.getAllAsync<unknown>('PRAGMA foreign_key_check');
  if (fkViolations.length > 0) {
    throw new RestoreError(
      'RESTORE_APPLY_ERROR',
      'Пост-проверка: foreign_key_check вернул нарушения.',
    );
  }

  // 6. Результат (COMMIT выполняет DatabaseLayer.transaction после возврата).
  return { manifest, restoredCounts };
}

/**
 * Full Restore: принимает ZIP-архив Full Backup (Uint8Array) и заменяет
 * активные данные приложения его содержимым (LO-6).
 *
 * @param db — открытая база приложения (единое соединение, SerialMutex).
 * @param zipBytes — байты архива (формат RB-BK1; выбор файла на устройстве
 *   и предупреждение пользователя — UI-этап, TB-8).
 * @returns manifest архива и количество восстановленных строк на таблицу.
 *
 * Ошибки: RestoreError (RESTORE_ARCHIVE_ERROR / RESTORE_MANIFEST_ERROR /
 * RESTORE_CHECKSUM_ERROR / RESTORE_CSV_ERROR / RESTORE_INVALID_ROW /
 * RESTORE_RELATION_ERROR / RESTORE_APPLY_ERROR). Любая ошибка до COMMIT
 * -> ROLLBACK -> активная база нетронута (LO-6).
 */
export async function restoreFullBackup(
  db: CoffeeCalendarDatabase,
  zipBytes: Uint8Array,
): Promise<RestoreResult> {
  // фаза 1 — чтение архива (структура, STORE, CRC32).
  const entries = readZipArchive(zipBytes);
  const manifestBytes = findEntryBytes(entries, MANIFEST_FILE);

  // фаза 2 — валидация manifest + контрольные суммы CSV + типы + связи
  // (чистые функции, до БД). Верификация checksums строго до любой
  // мутации БД (RB-CSM1 + LO-6).
  const manifest = validateManifestBytes(manifestBytes);
  verifyArtifactChecksums(manifest, entries);
  const restored = parseAllEntities(entries);
  validateUniqueKeys(restored);
  validateRelations(restored);

  // фаза 3 — применение: одна транзакция (LO-6 атомарность замены).
  return db.transaction((scope) => applyRestore(scope, manifest, restored));
}