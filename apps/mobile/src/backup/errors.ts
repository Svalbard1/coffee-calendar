/**
 * Ошибки слоя Full Backup (RB-BK1, план §2.4).
 *
 * File-local (прецедент Inventory: ошибки домен/слоя не добавляются в
 * src/db/errors.ts — там только инфраструктурные ошибки БД).
 *
 * Безопасность сообщений (§8 Stage 4.1): сообщения не содержат
 * пользовательских данных, значений полей и SQL-фрагментов — только
 * имя сущности/колонки и код ошибки.
 */

/** Коды ошибок слоя Full Backup. */
export type BackupErrorCode =
  /** Ошибка сериализации: структура CSV/manifest/ZIP нарушена или ввод невалиден. */
  | 'BACKUP_SERIALIZATION_ERROR'
  /** Недопустимое значение строки (повреждённые данные хранения): не integer, undefined или посторонний тип. */
  | 'BACKUP_INVALID_ROW';

/** Типизированная ошибка слоя Full Backup (прецедент InventoryRepositoryError). */
export class BackupError extends Error {
  readonly code: BackupErrorCode;

  constructor(code: BackupErrorCode, message: string) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
  }
}

/**
 * Коды ошибок слоя Full Restore (RB-BK2, план §3.3).
 *
 * Безопасность сообщений (§8 Stage 4.1): сообщения не содержат
 * пользовательских данных и значений полей — только внутренний
 * идентификатор файла/колонки (имена записей архива и колонок —
 * константы формата, не данные пользователя) и индекс строки.
 */
export type RestoreErrorCode =
  /** Архив ZIP нарушен: структура, CRC32, метод сжатия или отсутствует manifest.json. */
  | 'RESTORE_ARCHIVE_ERROR'
  /** manifest.json невалиден: состав полей, backup_format_version != 7, невалидные значения, некорректная форма checksums. */
  | 'RESTORE_MANIFEST_ERROR'
  /** Контрольная сумма артефакта не совпадает с manifest (RB-CSM1): sha256 байтов CSV отличается от записанного. */
  | 'RESTORE_CHECKSUM_ERROR'
  /** CSV нарушен: заголовок не совпадает с каталогом формата, структура полей повреждена, отсутствует файл сущности. */
  | 'RESTORE_CSV_ERROR'
  /** Недопустимое значение строки: не integer, не ISO 8601 UTC, невалидный JSON, пустое значение в NOT NULL-колонке, дубликат PK. */
  | 'RESTORE_INVALID_ROW'
  /** Нарушение связи: значение FK-колонки отсутствует среди ID родительской таблицы в этом же архиве. */
  | 'RESTORE_RELATION_ERROR'
  /** Ошибка применения: пост-проверка после импорта не прошла (счётчики строк, foreign_key_check). */
  | 'RESTORE_APPLY_ERROR';

/** Типизированная ошибка слоя Full Restore (file-local, прецедент BackupError). */
export class RestoreError extends Error {
  readonly code: RestoreErrorCode;

  constructor(code: RestoreErrorCode, message: string) {
    super(message);
    this.name = 'RestoreError';
    this.code = code;
  }
}