/**
 * Экспорт сущностей БД в CSV (RB-BK1, план §2.1): по одному CSV-файлу
 * на доменную сущность (LO-2), связи между сущностями — через ID.
 *
 * Колонки — полный набор схемы в порядке объявления (lossless Full
 * Backup: ни одно поле не исключается); tombstone-записи
 * (deleted_at NOT NULL) ВКЛЮЧАЮТСЯ — фильтрация была бы продуктовым
 * решением, вне среза.
 *
 * Порядок строк — детерминированный: по колонкам PRIMARY KEY ASC
 * (составные PK — по компонентам PK по порядку). Повторная сериализация
 * на неизменных данных даёт идентичные строки (критерий приёмки §3.2).
 *
 * Имена таблиц/колонок в SQL — внутренние константы (идентификаторы
 * схемы), не пользовательские данные: подстановка в текст SQL допустима,
 * запросы read-only, параметров у них нет.
 */
import type { CoffeeCalendarDatabase } from '../db/database-layer';
import { serializeCsv } from './csv-serializer';
import type { EntityExport } from './types';

/** Дескриптор сущности резервной копии. */
export interface BackupEntityDescriptor {
  /** Имя CSV-файла в архиве (плоское, LO-2). */
  readonly fileName: string;
  /** Имя таблицы БД-источника. */
  readonly tableName: string;
  /** Колонки в порядке объявления схемы (заголовки CSV). */
  readonly columns: readonly string[];
  /** Колонки сортировки (компоненты PK по порядку), ASC. */
  readonly orderBy: readonly string[];
}

/**
 * Каталог сущностей Full Backup (план §2.1). Порядок файлов архива
 * задаёт этим списком; manifest.json добавляется сборщиком отдельно
 * (full-backup.ts) и всегда первый.
 */
export const BACKUP_ENTITIES: readonly BackupEntityDescriptor[] = [
  {
    fileName: 'recipe.csv',
    tableName: 'recipe',
    columns: [
      'id', 'name', 'method_code', 'dose_per_serving_g', 'status',
      'created_at', 'updated_at', 'version', 'description',
      'default_servings', 'water_ml', 'brew_time_s', 'water_temp_c',
      'grind_size', 'method_params', 'notes', 'deleted_at',
    ],
    orderBy: ['id'],
  },
  {
    fileName: 'recipe_ingredient.csv',
    tableName: 'recipe_ingredient',
    columns: [
      'recipe_id', 'position', 'ingredient_type', 'label',
      'share_bps', 'quantity', 'unit',
    ],
    orderBy: ['recipe_id', 'position'],
  },
  {
    fileName: 'brew_session.csv',
    tableName: 'brew_session',
    columns: [
      'id', 'op_id', 'recipe_id', 'method_code', 'servings_count',
      'total_dose', 'occurred_at', 'created_at', 'device_id', 'rating',
      'notes', 'photo_ref', 'actual_brew_time_s', 'actual_yield_g',
      'calculated_cost',
    ],
    orderBy: ['id'],
  },
  {
    fileName: 'recipe_snapshot.csv',
    tableName: 'recipe_snapshot',
    columns: [
      'id', 'brew_session_id', 'recipe_id', 'recipe_version', 'name',
      'method_code', 'method_display_name', 'dose_per_serving_g',
      'water_ml', 'brew_time_s', 'water_temp_c', 'grind_size',
      'method_params', 'description', 'notes', 'created_at',
    ],
    orderBy: ['id'],
  },
  {
    fileName: 'recipe_snapshot_ingredient.csv',
    tableName: 'recipe_snapshot_ingredient',
    columns: [
      'snapshot_id', 'position', 'ingredient_type', 'label',
      'share_bps', 'quantity', 'unit',
    ],
    orderBy: ['snapshot_id', 'position'],
  },
  {
    fileName: 'brew_void.csv',
    tableName: 'brew_void',
    columns: [
      'op_id', 'correction_of', 'brew_session_id', 'occurred_at',
      'device_id', 'reason',
    ],
    orderBy: ['op_id'],
  },
  {
    fileName: 'coffee_lot.csv',
    tableName: 'coffee_lot',
    columns: [
      'id', 'name', 'purchase_weight_g', 'purchase_price', 'discount',
      'shipping', 'currency', 'purchased_at', 'version', 'updated_at',
      'deleted_at',
    ],
    orderBy: ['id'],
  },
  {
    fileName: 'inventory_movement.csv',
    tableName: 'inventory_movement',
    columns: [
      'op_id', 'lot_id', 'type', 'quantity_grams', 'occurred_at',
      'brew_session_id', 'correction_of', 'device_id', 'note',
    ],
    orderBy: ['op_id'],
  },
  {
    // RB-EQ1: equipment и recipe_equipment — в конце каталога
    // (топологический порядок импорта: связи ссылаются на recipe
    // и equipment, которые должны существовать раньше).
    fileName: 'equipment.csv',
    tableName: 'equipment',
    columns: [
      'id', 'type_code', 'name', 'manufacturer', 'model', 'purchased_at',
      'notes', 'settings', 'version', 'created_at', 'updated_at',
      'deleted_at',
    ],
    orderBy: ['id'],
  },
  {
    fileName: 'recipe_equipment.csv',
    tableName: 'recipe_equipment',
    columns: [
      'id', 'recipe_id', 'equipment_id', 'version', 'created_at',
      'updated_at', 'deleted_at',
    ],
    orderBy: ['id'],
  },
  {
    // RB-EQ3: brew_session_equipment — в конце каталога (топологический
    // порядок импорта: связь ссылается на brew_session и equipment,
    // которые должны существовать раньше).
    fileName: 'brew_session_equipment.csv',
    tableName: 'brew_session_equipment',
    columns: [
      'id', 'brew_session_id', 'equipment_id', 'settings_snapshot',
      'created_at', 'device_id',
    ],
    orderBy: ['id'],
  },
  {
    // RB-CONS1: brew_log_coffee_consumption — в конце каталога (строка
    // расхода ссылается на brew_session и coffee_lot, которые должны
    // существовать раньше). Класс B, append-only — deleted_at нет.
    fileName: 'brew_log_coffee_consumption.csv',
    tableName: 'brew_log_coffee_consumption',
    columns: [
      'id', 'brew_session_id', 'lot_id', 'grams', 'share_bps',
      'created_at', 'device_id',
    ],
    orderBy: ['id'],
  },
  {
    // RB-MNT1: maintenance_rule — правило обслуживания (класс A,
    // tombstone deleted_at включается в экспорт, как у equipment).
    fileName: 'maintenance_rule.csv',
    tableName: 'maintenance_rule',
    columns: [
      'id', 'equipment_id', 'rule_type', 'interval_days', 'created_at',
      'updated_at', 'deleted_at',
    ],
    orderBy: ['id'],
  },
  {
    // RB-MNT1: maintenance_event — событие выполнения (класс B,
    // append-only; deleted_at нет).
    fileName: 'maintenance_event.csv',
    tableName: 'maintenance_event',
    columns: [
      'id', 'maintenance_rule_id', 'equipment_id', 'performed_at',
      'notes', 'created_at',
    ],
    orderBy: ['id'],
  },
  {
    // RB-MNT1: maintenance_void — зеркало отмены события (прецедент
    // brew_void); op_id — собственный UUIDv7 отмены.
    fileName: 'maintenance_void.csv',
    tableName: 'maintenance_void',
    columns: [
      'op_id', 'correction_of', 'maintenance_event_id', 'occurred_at',
      'device_id', 'reason',
    ],
    orderBy: ['op_id'],
  },
];

/** Экспортирует одну сущность в CSV (детерминированный порядок строк). */
export async function exportEntity(
  db: CoffeeCalendarDatabase,
  descriptor: BackupEntityDescriptor,
): Promise<EntityExport> {
  const columns = descriptor.columns.join(', ');
  const orderBy = descriptor.orderBy.map((column) => `${column} ASC`).join(', ');
  const sql = `SELECT ${columns} FROM ${descriptor.tableName} ORDER BY ${orderBy}`;
  const rows = await db.getAll<Record<string, unknown>>(sql);
  const values = rows.map((row) => descriptor.columns.map((column) => row[column]));
  return {
    fileName: descriptor.fileName,
    csv: serializeCsv(descriptor.columns, values),
  };
}

/**
 * Экспортирует все сущности Full Backup в детерминированном порядке
 * каталога BACKUP_ENTITIES. Пустые таблицы допустимы: CSV содержит
 * только строку заголовков.
 */
export async function exportAllEntities(
  db: CoffeeCalendarDatabase,
): Promise<EntityExport[]> {
  const result: EntityExport[] = [];
  for (const descriptor of BACKUP_ENTITIES) {
    result.push(await exportEntity(db, descriptor));
  }
  return result;
}