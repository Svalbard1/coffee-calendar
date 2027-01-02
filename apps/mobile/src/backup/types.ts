/**
 * Типы слоя Full Backup (RB-BK1, план §§2.1–2.4).
 */

/** Запись ZIP-архива: имя файла (плоское, без каталогов — LO-5) и байты. */
export interface ZipEntry {
  readonly name: string;
  readonly bytes: Uint8Array;
}

/** Один CSV-файл сущности резервной копии (LO-2: файл на сущность). */
export interface EntityExport {
  readonly fileName: string;
  readonly csv: string;
}

/**
 * manifest.json — минимальный утверждённый состав (LO-2, план §2.3):
 * ровно четыре поля; другие поля manifest не утверждены (открытые
 * технические вопросы части 7 OWNER_DECISIONS, п.4).
 */
export interface BackupManifest {
  readonly backup_format_version: number;
  readonly app_version: string;
  readonly created_at: string;
  /**
   * Контрольные суммы CSV-артефактов (RB-CSM1, решение владельца
   * Q1=(a)): имя CSV-файла в архиве → sha256 hex (нижний регистр,
   * 64 символа). manifest.json сам исключён (chicken-and-egg);
   * порядок ключей = порядок каталога BACKUP_ENTITIES (детерминизм
   * сериализации).
   */
  readonly checksums: Readonly<Record<string, string>>;
}

/** Результат сборки Full Backup (запись на устройство — вне среза RB-BK1). */
export interface FullBackupResult {
  /** Байты ZIP-архива (незашифрованный, LO-3). */
  readonly zipBytes: Uint8Array;
  /** Имя файла копии, детерминированное от created_at (план §2.4). */
  readonly fileName: string;
  /** Содержимое manifest.json (разобранное). */
  readonly manifest: BackupManifest;
  /** CSV-содержимое сущностей в архиве (детерминированный порядок). */
  readonly entities: EntityExport[];
}