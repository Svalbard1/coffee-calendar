/**
 * Контракт файковых операций UI-слоя (RB-UI5, раздел 7 брифа, п.1).
 *
 * Внедряемая зависимость стора «Данные»: продакшн-реализация
 * (createExpoDataFileGateway, src/files/expo-data-files.ts) работает
 * через expo-file-system / expo-sharing / expo-document-picker;
 * тесты подменяют её фейком и не трогают реальную ФС.
 *
 * Модуль не часть src/backup/ и не часть src/export/ (LO-7).
 */

/** Файл, выбранный пользователем через документ-пикер. */
export interface PickedArchiveFile {
  /** URI файла (после копирования в каталог приложения пикером). */
  readonly uri: string;
  /** Имя файла в системе (для клиентской проверки расширения .zip). */
  readonly fileName: string;
}

/** Параметры системного меню «Отправить» (share sheet). */
export interface ShareFileOptions {
  /** MIME-тип передаваемого файла (для копий и контейнеров — application/zip). */
  readonly mimeType: string;
  /** Заголовок диалога (человекочитаемое название действия). */
  readonly dialogTitle: string;
}

/** Файловые операции экрана «Данные» (все — через внедрённую зависимость). */
export interface DataFileGateway {
  /**
   * Пишет байты во временный файл в cache-каталоге приложения
   * (раздел 7 брифа, п.4) и возвращает его URI.
   */
  writeTemporaryFile(fileName: string, bytes: Uint8Array): Promise<string>;

  /** Читает файл по URI целиком (выбранный пользователем архив). */
  readFileBytes(uri: string): Promise<Uint8Array>;

  /** Открывает системное меню «Отправить» для файла по URI. */
  shareFile(uri: string, options: ShareFileOptions): Promise<void>;

  /** Удаляет временный файл (очистка после передачи, в том числе при ошибке). */
  deleteFile(uri: string): Promise<void>;

  /**
   * Документ-пикер с фильтром .zip: возвращает выбранный файл
   * либо null при отмене пользователем.
   */
  pickArchiveFile(): Promise<PickedArchiveFile | null>;
}