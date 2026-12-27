/**
 * Типы слоя User Export (RB-UE1, план §§2 Q4/Q6, 3).
 *
 * LO-7: User Export — самостоятельная функция продукта, отдельная от
 * Full Backup: типы не пересекаются со слоями backup/restore (ни
 * ZipEntry, ни manifest — manifest v1 есть только формат Full Backup).
 */

/** Один артефакт экспорта в памяти (запись на устройство — UI-этап, TB-8 Open). */
export interface ExportArtifact {
  /** Имя артефакта: `<entityName>.csv` либо `<entityName>.json` (детерминировано, без timestamp). */
  readonly fileName: string;
  /** Полное содержимое файла: CSV — RFC 4180 + нейтрализация injection; JSON — документ на сущность. */
  readonly content: string;
}

/** Сводка по одной экспортированной сущности (для будущего UI-этапа). */
export interface ExportEntitySummary {
  /** Имя сущности (основа имён артефактов). */
  readonly entityName: string;
  /** Число экспортированных строк (после tombstone-фильтрации, решение владельца Q3-A). */
  readonly rowCount: number;
}

/** Результат сборки User Export (артефакты в памяти, без упаковки — Q4-A). */
export interface UserExportResult {
  /** Артефакты в детерминированном порядке каталога: на каждую сущность — CSV, затем JSON. */
  readonly artifacts: readonly ExportArtifact[];
  /** Сводки по сущностям в порядке каталога. */
  readonly entitySummaries: readonly ExportEntitySummary[];
}