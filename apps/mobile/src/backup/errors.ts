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