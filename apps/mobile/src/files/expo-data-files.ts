/**
 * Продакшн-реализация DataFileGateway через Expo API (RB-UI5).
 *
 * Актуальный API SDK 58 (раздел 7 брифа, п.2): expo-file-system —
 * новый File/Paths API (legacy-путь не используется: покрывает запись,
 * чтение и удаление); expo-sharing — системное меню «Отправить»;
 * expo-document-picker — SAF-пикер с MIME-фильтром .zip
 * (раздел 7, п.3; клиентская проверка расширения — в сторе).
 *
 * Временные файлы — cache-каталог приложения (Paths.cache, раздел 7,
 * п.4); копии не хранятся постоянно.
 */
import * as DocumentPicker from 'expo-document-picker';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';

import { DataFilesError } from './errors';
import type { DataFileGateway, PickedArchiveFile, ShareFileOptions } from './types';

/** MIME-типы ZIP для фильтра документ-пикера (SAF). */
const ZIP_MIME_TYPES = ['application/zip', 'application/x-zip-compressed'];

/**
 * Создаёт продакшн-гейтвей файловых операций экрана «Данные».
 * Все ошибки оборачиваются в DataFilesError с типизированным кодом;
 * исходные исключения не утекают наружу (безопасность сообщений).
 */
export function createExpoDataFileGateway(): DataFileGateway {
  return {
    async writeTemporaryFile(fileName: string, bytes: Uint8Array): Promise<string> {
      try {
        const file = new File(Paths.cache, fileName);
        // overwrite: повторная запись того же имени не падает; create
        // гарантирует существование перед write (append по умолчанию false).
        file.create({ overwrite: true, intermediates: true });
        await file.write(bytes);
        return file.uri;
      } catch {
        throw new DataFilesError('FILES_WRITE_ERROR', 'Запись временного файла не удалась.');
      }
    },

    async readFileBytes(uri: string): Promise<Uint8Array> {
      try {
        const file = new File(uri);
        if (!file.exists) {
          throw new DataFilesError('FILES_READ_ERROR', 'Выбранный файл не найден.');
        }
        return await file.bytes();
      } catch (error) {
        if (error instanceof DataFilesError) {
          throw error;
        }
        throw new DataFilesError('FILES_READ_ERROR', 'Чтение выбранного файла не удалось.');
      }
    },

    async shareFile(uri: string, options: ShareFileOptions): Promise<void> {
      try {
        const available = await Sharing.isAvailableAsync();
        if (!available) {
          throw new DataFilesError('FILES_SHARE_ERROR', 'Системное меню «Отправить» недоступно.');
        }
        await Sharing.shareAsync(uri, {
          mimeType: options.mimeType,
          dialogTitle: options.dialogTitle,
        });
      } catch (error) {
        if (error instanceof DataFilesError) {
          throw error;
        }
        throw new DataFilesError('FILES_SHARE_ERROR', 'Передача файла не удалась.');
      }
    },

    async deleteFile(uri: string): Promise<void> {
      try {
        const file = new File(uri);
        // Идемпотентно: уже удалённый файл — не ошибка очистки.
        if (file.exists) {
          file.delete();
        }
      } catch {
        throw new DataFilesError('FILES_DELETE_ERROR', 'Удаление временного файла не удалось.');
      }
    },

    async pickArchiveFile(): Promise<PickedArchiveFile | null> {
      let result: DocumentPicker.DocumentPickerResult;
      try {
        result = await DocumentPicker.getDocumentAsync({
          type: ZIP_MIME_TYPES,
          copyToCacheDirectory: true,
          multiple: false,
        });
      } catch {
        throw new DataFilesError('FILES_PICK_ERROR', 'Документ-пикер не открылся.');
      }
      if (result.canceled) {
        return null;
      }
      const asset = result.assets[0];
      if (asset === undefined) {
        throw new DataFilesError('FILES_PICK_ERROR', 'Пикер не вернул выбранный файл.');
      }
      return { uri: asset.uri, fileName: asset.name };
    },
  };
}