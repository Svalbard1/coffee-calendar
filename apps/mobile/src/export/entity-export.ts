/**
 * Каталог и чтение сущностей User Export (RB-UE1, план §2 Q2-A/Q3-A;
 * решение владельца 2026-12-27).
 *
 * Состав: все 15 таблиц пользовательских данных (Q2-A + RB-EQ1:
 * equipment, recipe_equipment + RB-EQ3: brew_session_equipment + RB-CONS1:
 * brew_log_coffee_consumption + RB-EXP1: maintenance_rule,
 * maintenance_event, maintenance_void). Колонки — полный
 * набор схемы в порядке объявления (идентично каталогу Full Backup;
 * колонка deleted_at сохранена — фильтрация строк и фильтрация колонок
 * разделены, утверждена только фильтрация строк).
 *
 * Tombstone-политика (Q3-A): для таблиц с tombstone-политикой
 * no-physical-delete (recipe, coffee_lot, equipment, recipe_equipment,
 * maintenance_rule — RB-EXP1) выбираются только строки
 * deleted_at IS NULL — User Export показывает данные, которые
 * пользователь видит в приложении; lossless-восстановление — зона
 * ответственности Full Backup (LO-7).
 *
 * Порядок строк — детерминированный: по колонкам PRIMARY KEY ASC
 * (составные PK — по компонентам PK по порядку). Повторный экспорт на
 * неизменных данных даёт идентичные артефакты (критерий приёмки §4.2).
 *
 * Имена таблиц/колонок в SQL — внутренние константы (идентификаторы
 * схемы), не пользовательские данные: подстановка в текст SQL допустима,
 * запросы read-only, параметров у них нет.
 */
import type { CoffeeCalendarDatabase } from '../db/database-layer';

/** Дескриптор сущности User Export. */
export interface ExportEntityDescriptor {
  /** Base-имя сущности (основа имён артефактов: `<entityName>.csv` / `.json`). */
  readonly entityName: string;
  /** Имя таблицы БД-источника. */
  readonly tableName: string;
  /** Колонки в порядке объявления схемы (заголовки CSV и ключи JSON). */
  readonly columns: readonly string[];
  /** Колонки сортировки (компоненты PK по порядку), ASC. */
  readonly orderBy: readonly string[];
  /**
   * Есть ли у таблицы tombstone-политика (deleted_at NOT NULL = удалена):
   * true — выборка фильтруется deleted_at IS NULL (решение Q3-A).
   */
  readonly hasTombstone: boolean;
}

/** Рекурсивная заморозка значения (инвариант неизменяемости каталога). */
function deepFreeze<T>(value: T): T {
  Object.freeze(value);
  for (const item of Object.values(value as unknown as Record<string, unknown>)) {
    if (item !== null && typeof item === 'object' && !Object.isFrozen(item)) {
      deepFreeze(item);
    }
  }
  return value;
}

/**
 * Каталог сущностей User Export (план §2 Q2-A: все таблицы; RB-EQ1
 * добавил equipment и recipe_equipment, RB-EQ3 добавил
 * brew_session_equipment, RB-CONS1 добавил brew_log_coffee_consumption,
 * RB-EXP1 добавил maintenance_rule, maintenance_event и
 * maintenance_void — всего 15). Порядок артефактов результата задаёт
 * этим списком: на каждую сущность — CSV, затем JSON.
 */
export const EXPORT_ENTITIES: readonly ExportEntityDescriptor[] = deepFreeze([
  {
    entityName: 'recipe',
    tableName: 'recipe',
    columns: [
      'id', 'name', 'method_code', 'dose_per_serving_g', 'status',
      'created_at', 'updated_at', 'version', 'description',
      'default_servings', 'water_ml', 'brew_time_s', 'water_temp_c',
      'grind_size', 'method_params', 'notes', 'deleted_at',
    ],
    orderBy: ['id'],
    hasTombstone: true,
  },
  {
    entityName: 'recipe_ingredient',
    tableName: 'recipe_ingredient',
    columns: [
      'recipe_id', 'position', 'ingredient_type', 'label',
      'share_bps', 'quantity', 'unit',
    ],
    orderBy: ['recipe_id', 'position'],
    hasTombstone: false,
  },
  {
    entityName: 'brew_session',
    tableName: 'brew_session',
    columns: [
      'id', 'op_id', 'recipe_id', 'method_code', 'servings_count',
      'total_dose', 'occurred_at', 'created_at', 'device_id', 'rating',
      'notes', 'photo_ref', 'actual_brew_time_s', 'actual_yield_g',
      'calculated_cost',
    ],
    orderBy: ['id'],
    hasTombstone: false,
  },
  {
    entityName: 'recipe_snapshot',
    tableName: 'recipe_snapshot',
    columns: [
      'id', 'brew_session_id', 'recipe_id', 'recipe_version', 'name',
      'method_code', 'method_display_name', 'dose_per_serving_g',
      'water_ml', 'brew_time_s', 'water_temp_c', 'grind_size',
      'method_params', 'description', 'notes', 'created_at',
    ],
    orderBy: ['id'],
    hasTombstone: false,
  },
  {
    entityName: 'recipe_snapshot_ingredient',
    tableName: 'recipe_snapshot_ingredient',
    columns: [
      'snapshot_id', 'position', 'ingredient_type', 'label',
      'share_bps', 'quantity', 'unit',
    ],
    orderBy: ['snapshot_id', 'position'],
    hasTombstone: false,
  },
  {
    entityName: 'brew_void',
    tableName: 'brew_void',
    columns: [
      'op_id', 'correction_of', 'brew_session_id', 'occurred_at',
      'device_id', 'reason',
    ],
    orderBy: ['op_id'],
    hasTombstone: false,
  },
  {
    entityName: 'coffee_lot',
    tableName: 'coffee_lot',
    columns: [
      'id', 'name', 'purchase_weight_g', 'purchase_price', 'discount',
      'shipping', 'currency', 'purchased_at', 'version', 'updated_at',
      'deleted_at',
    ],
    orderBy: ['id'],
    hasTombstone: true,
  },
  {
    entityName: 'inventory_movement',
    tableName: 'inventory_movement',
    columns: [
      'op_id', 'lot_id', 'type', 'quantity_grams', 'occurred_at',
      'brew_session_id', 'correction_of', 'device_id', 'note',
    ],
    orderBy: ['op_id'],
    hasTombstone: false,
  },
  // RB-EQ1: equipment и recipe_equipment — в конце каталога (порядок
  // артефактов детерминирован каталогом; новые сущности не переставляют
  // существующие). Колонки — полный набор DDL миграции 005.
  {
    entityName: 'equipment',
    tableName: 'equipment',
    columns: [
      'id', 'type_code', 'name', 'manufacturer', 'model',
      'purchased_at', 'notes', 'settings', 'version', 'created_at',
      'updated_at', 'deleted_at',
    ],
    orderBy: ['id'],
    hasTombstone: true,
  },
  {
    entityName: 'recipe_equipment',
    tableName: 'recipe_equipment',
    columns: [
      'id', 'recipe_id', 'equipment_id', 'version', 'created_at',
      'updated_at', 'deleted_at',
    ],
    orderBy: ['id'],
    hasTombstone: true,
  },
  // RB-EQ3: brew_session_equipment — в конце каталога. У сущности НЕТ
  // deleted_at (класс B, append-only), поэтому hasTombstone: false —
  // фильтрация строк не применяется, экспортируются все связи.
  {
    entityName: 'brew_session_equipment',
    tableName: 'brew_session_equipment',
    columns: [
      'id', 'brew_session_id', 'equipment_id', 'settings_snapshot',
      'created_at', 'device_id',
    ],
    orderBy: ['id'],
    hasTombstone: false,
  },
  // RB-CONS1: brew_log_coffee_consumption — строки расхода кофе сессий.
  // Класс B, append-only (deleted_at нет) — hasTombstone: false.
  {
    entityName: 'brew_log_coffee_consumption',
    tableName: 'brew_log_coffee_consumption',
    columns: [
      'id', 'brew_session_id', 'lot_id', 'grams', 'share_bps',
      'created_at', 'device_id',
    ],
    orderBy: ['id'],
    hasTombstone: false,
  },
  // RB-EXP1: Maintenance-сущности (миграция 009) — три дескриптора в
  // конце каталога (Q2=(a): порядок существующих артефактов не меняется).
  // Колонки — полный набор DDL миграции 009 в порядке объявления.
  {
    entityName: 'maintenance_rule',
    tableName: 'maintenance_rule',
    columns: [
      'id', 'equipment_id', 'rule_type', 'interval_days',
      'created_at', 'updated_at', 'deleted_at',
    ],
    orderBy: ['id'],
    hasTombstone: true,
  },
  {
    entityName: 'maintenance_event',
    tableName: 'maintenance_event',
    columns: [
      'id', 'maintenance_rule_id', 'equipment_id', 'performed_at',
      'notes', 'created_at',
    ],
    orderBy: ['id'],
    hasTombstone: false,
  },
  {
    entityName: 'maintenance_void',
    tableName: 'maintenance_void',
    columns: [
      'op_id', 'correction_of', 'maintenance_event_id', 'occurred_at',
      'device_id', 'reason',
    ],
    orderBy: ['op_id'],
    hasTombstone: false,
  },
]);

/**
 * Читает строки одной сущности (детерминированный порядок PK ASC;
 * tombstone-фильтр deleted_at IS NULL для таблиц с hasTombstone — Q3-A).
 * Пустая таблица допустима: результат — пустой массив.
 */
export async function readEntityRows(
  db: CoffeeCalendarDatabase,
  descriptor: ExportEntityDescriptor,
): Promise<Record<string, unknown>[]> {
  const columns = descriptor.columns.join(', ');
  const orderBy = descriptor.orderBy.map((column) => `${column} ASC`).join(', ');
  const tombstoneFilter = descriptor.hasTombstone ? ' WHERE deleted_at IS NULL' : '';
  const sql = `SELECT ${columns} FROM ${descriptor.tableName}${tombstoneFilter} ORDER BY ${orderBy}`;
  return db.getAll<Record<string, unknown>>(sql);
}