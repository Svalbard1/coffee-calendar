/**
 * Ошибки файлового модуля UI-слоя (RB-UI5).
 *
 * File-local (прецедент src/backup/errors.ts и src/export/errors.ts):
 * ошибки файлового слоя не добавляются в доменные ошибки.
 *
 * Безопасность сообщений (§8 Stage 4.1): сообщения не содержат
 * пользовательских данных, путей и имён файлов — только код ошибки
 * и внутреннее описание операции (имена артефактов экспорта —
 * константы формата, не данные пользователя).
 */

/** Коды ошибок файлового модуля. */
export type DataFilesErrorCode =
  /** Запись временного файла не удалась (ФС недоступна или нет места). */
  | 'FILES_WRITE_ERROR'
  /** Чтение выбранного файла не удалось (файл недоступен или пуст). */
  | 'FILES_READ_ERROR'
  /** Системное меню «Отправить» недоступно или передача не удалась. */
  | 'FILES_SHARE_ERROR'
  /** Удаление временного файла не удалось. */
  | 'FILES_DELETE_ERROR'
  /** Выбор файла через документ-пикер не удалась (не отмена пользователя). */
  | 'FILES_PICK_ERROR'
  /** Упаковка артефактов User Export в ZIP-контейнер не удалась. */
  | 'EXPORT_ZIP_ERROR';

/** Типизированная ошибка файлового модуля (прецедент BackupError). */
export class DataFilesError extends Error {
  readonly code: DataFilesErrorCode;

  constructor(code: DataFilesErrorCode, message: string) {
    super(message);
    this.name = 'DataFilesError';
    this.code = code;
  }
}