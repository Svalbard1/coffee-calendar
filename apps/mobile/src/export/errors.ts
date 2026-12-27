/**
 * Ошибки слоя User Export (RB-UE1, план §3).
 *
 * File-local (прецедент backup/errors.ts: ошибки домена/слоя не
 * добавляются в src/db/errors.ts — там только инфраструктурные ошибки БД).
 *
 * Безопасность сообщений (§8 Stage 4.1): сообщения не содержат
 * пользовательских данных и значений полей — только внутренние
 * идентификаторы сущности/колонки (константы формата, не данные
 * пользователя) и длину строки.
 */

/** Коды ошибок слоя User Export. */
export type ExportErrorCode =
  /** Ошибка сериализации: структура CSV/JSON нарушена или ввод невалиден. */
  | 'EXPORT_SERIALIZATION_ERROR'
  /** Недопустимое значение строки (повреждённые данные хранения): не integer, undefined или посторонний тип. */
  | 'EXPORT_INVALID_ROW';

/** Типизированная ошибка слоя User Export (file-local, прецедент BackupError). */
export class ExportError extends Error {
  readonly code: ExportErrorCode;

  constructor(code: ExportErrorCode, message: string) {
    super(message);
    this.name = 'ExportError';
    this.code = code;
  }
}