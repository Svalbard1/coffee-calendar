/**
 * Сборка User Export (RB-UE1, план §§2 Q1-A/Q4-A/Q6-A, 3; решение
 * владельца 2026-12-27).
 *
 * Результат среза — артефакты в памяти (CSV и JSON на каждую сущность);
 * запись на устройство, выбор места сохранения и шаринг — UI-этап, вне
 * среза (TB-8 Open; прецедент RB-BK1/BK2: data layer only).
 *
 * LO-7: User Export — самостоятельная функция продукта, отдельная от
 * Full Backup: нет ZIP-упаковки, нет manifest (manifest v1 — формат
 * Full Backup), нет общего кода с src/backup/.
 *
 * Детерминизм: артефакты зависят только от данных БД (временного входа
 * нет — имена артефактов детерминированы от сущности, содержимое — от
 * строк в порядке PK ASC); повторный экспорт на неизменных данных даёт
 * байт-идентичные артефакты.
 */
import type { CoffeeCalendarDatabase } from '../db/database-layer';
import { serializeExportCsv } from './csv-serializer';
import { EXPORT_ENTITIES, readEntityRows } from './entity-export';
import { serializeExportJson } from './json-serializer';
import type { ExportArtifact, ExportEntitySummary, UserExportResult } from './types';

/**
 * Собирает User Export: на каждую сущность каталога — CSV-артефакт
 * (RFC 4180 + нейтрализация injection, Q5-A) и JSON-артефакт (lossless
 * документ, Q6-A). Пустая БД валидна: CSV содержат только заголовки,
 * JSON-документы — пустые массивы.
 */
export async function buildUserExport(
  db: CoffeeCalendarDatabase,
): Promise<UserExportResult> {
  const artifacts: ExportArtifact[] = [];
  const entitySummaries: ExportEntitySummary[] = [];
  for (const descriptor of EXPORT_ENTITIES) {
    const rows = await readEntityRows(db, descriptor);
    const values = rows.map((row) =>
      descriptor.columns.map((column) => row[column]),
    );
    artifacts.push(
      {
        fileName: `${descriptor.entityName}.csv`,
        content: serializeExportCsv(descriptor.columns, values),
      },
      {
        fileName: `${descriptor.entityName}.json`,
        content: serializeExportJson(descriptor.columns, values),
      },
    );
    entitySummaries.push({
      entityName: descriptor.entityName,
      rowCount: rows.length,
    });
  }
  return { artifacts, entitySummaries };
}