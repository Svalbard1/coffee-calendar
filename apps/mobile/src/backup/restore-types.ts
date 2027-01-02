/**
 * Спецификации формата Full Restore (RB-BK2, план §3.2–3.3).
 *
 * Единственный источник истины для reverse-операции RB-BK1:
 * - состав и типы колонок 15 сущностей (паритет с BACKUP_ENTITIES
 *   фиксируется тестом restore-parity — дрейф каталога невозможен);
 * - порядок импорта (топологический, с учётом FK-графа 002/003/004/005/006/007/009);
 * - порядок удаления при замене (обратный топологическому);
 * - точные DDL 14 DELETE-триггеров (копии миграций 002/003/004/005/006/007/009 —
 *   restore снимает и восстанавливает их на время транзакции, LO-6);
 * - спецификации связей (FK-препроверка ДО применения, LO-6).
 *
 * Nullability колонок точно соответствует DDL миграций 002/003/004/005/006/007/009
 * (сверено построчно): ошибка в flag означала бы либо отказ на
 * валидных данных, либо пропуск NOT NULL-нарушения до вставки.
 */
import type { BackupManifest } from './types';

/** Тип колонки формата backup (определяет правило разбора значения). */
export type RestoreColumnType = 'text' | 'integer' | 'datetime' | 'json';

/** Спецификация колонки: имя, тип формата, допустимость NULL (по DDL схемы). */
export interface RestoreColumnSpec {
  readonly name: string;
  readonly type: RestoreColumnType;
  readonly nullable: boolean;
}

/** Спецификация сущности формата: таблица, CSV-файл, колонки, PRIMARY KEY. */
export interface RestoreEntitySpec {
  readonly table: string;
  readonly csvFile: string;
  readonly columns: readonly RestoreColumnSpec[];
  readonly primaryKey: readonly string[];
}

/** Спецификация связи: FK-колонка потомка -> PK-колонка родителя (FK-препроверка). */
export interface RestoreRelationSpec {
  readonly childTable: string;
  readonly childColumn: string;
  readonly parentTable: string;
  readonly parentColumn: string;
}

/** Строка после разбора и валидации: значения для bind-параметров INSERT. */
export type RestoredRow = readonly (string | number | null)[];

/** Сущность после разбора: таблица, CSV-файл, строки (для применения). */
export interface RestoredEntity {
  readonly table: string;
  readonly csvFile: string;
  readonly rows: readonly RestoredRow[];
}

/** Результат Full Restore (LO-6: полная замена активных данных). */
export interface RestoreResult {
  readonly manifest: BackupManifest;
  /** Количество восстановленных строк на таблицу (пост-проверка до COMMIT). */
  readonly restoredCounts: Readonly<Record<string, number>>;
}

/**
 * Каталог сущностей формата в ПОРЯДКЕ ИМПОРТА (топологический, FK-граф
 * 002/003/004/005/006/007/009): recipe -> recipe_ingredient -> coffee_lot ->
 * brew_session -> recipe_snapshot -> recipe_snapshot_ingredient ->
 * brew_void -> inventory_movement -> equipment -> recipe_equipment ->
 * brew_session_equipment -> brew_log_coffee_consumption ->
 * maintenance_rule -> maintenance_event -> maintenance_void. Каждый
 * FK-потомок идёт после своего родителя (maintenance_void — после
 * maintenance_event; maintenance_rule — после equipment).
 */
export const RESTORE_ENTITIES: readonly RestoreEntitySpec[] = [
  {
    table: 'recipe',
    csvFile: 'recipe.csv',
    primaryKey: ['id'],
    columns: [
      { name: 'id', type: 'text', nullable: false },
      { name: 'name', type: 'text', nullable: false },
      { name: 'method_code', type: 'text', nullable: false },
      { name: 'dose_per_serving_g', type: 'integer', nullable: false },
      { name: 'status', type: 'text', nullable: false },
      { name: 'created_at', type: 'datetime', nullable: false },
      { name: 'updated_at', type: 'datetime', nullable: false },
      { name: 'version', type: 'integer', nullable: false },
      { name: 'description', type: 'text', nullable: true },
      { name: 'default_servings', type: 'integer', nullable: true },
      { name: 'water_ml', type: 'integer', nullable: true },
      { name: 'brew_time_s', type: 'integer', nullable: true },
      { name: 'water_temp_c', type: 'integer', nullable: true },
      { name: 'grind_size', type: 'text', nullable: true },
      { name: 'method_params', type: 'json', nullable: true },
      { name: 'notes', type: 'text', nullable: true },
      { name: 'deleted_at', type: 'datetime', nullable: true },
    ],
  },
  {
    table: 'recipe_ingredient',
    csvFile: 'recipe_ingredient.csv',
    primaryKey: ['recipe_id', 'position'],
    columns: [
      { name: 'recipe_id', type: 'text', nullable: false },
      { name: 'position', type: 'integer', nullable: false },
      { name: 'ingredient_type', type: 'text', nullable: false },
      { name: 'label', type: 'text', nullable: true },
      { name: 'share_bps', type: 'integer', nullable: true },
      { name: 'quantity', type: 'integer', nullable: true },
      { name: 'unit', type: 'text', nullable: true },
    ],
  },
  {
    table: 'coffee_lot',
    csvFile: 'coffee_lot.csv',
    primaryKey: ['id'],
    columns: [
      { name: 'id', type: 'text', nullable: false },
      { name: 'name', type: 'text', nullable: false },
      { name: 'purchase_weight_g', type: 'integer', nullable: false },
      { name: 'purchase_price', type: 'integer', nullable: false },
      { name: 'discount', type: 'integer', nullable: false },
      { name: 'shipping', type: 'integer', nullable: false },
      { name: 'currency', type: 'text', nullable: false },
      { name: 'purchased_at', type: 'datetime', nullable: false },
      { name: 'version', type: 'integer', nullable: false },
      { name: 'updated_at', type: 'datetime', nullable: false },
      { name: 'deleted_at', type: 'datetime', nullable: true },
    ],
  },
  {
    table: 'brew_session',
    csvFile: 'brew_session.csv',
    primaryKey: ['id'],
    columns: [
      { name: 'id', type: 'text', nullable: false },
      { name: 'op_id', type: 'text', nullable: false },
      { name: 'recipe_id', type: 'text', nullable: false },
      { name: 'method_code', type: 'text', nullable: false },
      { name: 'servings_count', type: 'integer', nullable: false },
      { name: 'total_dose', type: 'integer', nullable: false },
      { name: 'occurred_at', type: 'datetime', nullable: false },
      { name: 'created_at', type: 'datetime', nullable: false },
      { name: 'device_id', type: 'text', nullable: false },
      { name: 'rating', type: 'integer', nullable: true },
      { name: 'notes', type: 'text', nullable: true },
      { name: 'photo_ref', type: 'text', nullable: true },
      { name: 'actual_brew_time_s', type: 'integer', nullable: true },
      { name: 'actual_yield_g', type: 'integer', nullable: true },
      { name: 'calculated_cost', type: 'integer', nullable: true },
    ],
  },
  {
    table: 'recipe_snapshot',
    csvFile: 'recipe_snapshot.csv',
    primaryKey: ['id'],
    columns: [
      { name: 'id', type: 'text', nullable: false },
      { name: 'brew_session_id', type: 'text', nullable: false },
      { name: 'recipe_id', type: 'text', nullable: false },
      { name: 'recipe_version', type: 'integer', nullable: false },
      { name: 'name', type: 'text', nullable: false },
      { name: 'method_code', type: 'text', nullable: false },
      { name: 'method_display_name', type: 'text', nullable: false },
      { name: 'dose_per_serving_g', type: 'integer', nullable: false },
      { name: 'water_ml', type: 'integer', nullable: true },
      { name: 'brew_time_s', type: 'integer', nullable: true },
      { name: 'water_temp_c', type: 'integer', nullable: true },
      { name: 'grind_size', type: 'text', nullable: true },
      { name: 'method_params', type: 'json', nullable: true },
      { name: 'description', type: 'text', nullable: true },
      { name: 'notes', type: 'text', nullable: true },
      { name: 'created_at', type: 'datetime', nullable: false },
    ],
  },
  {
    table: 'recipe_snapshot_ingredient',
    csvFile: 'recipe_snapshot_ingredient.csv',
    primaryKey: ['snapshot_id', 'position'],
    columns: [
      { name: 'snapshot_id', type: 'text', nullable: false },
      { name: 'position', type: 'integer', nullable: false },
      { name: 'ingredient_type', type: 'text', nullable: false },
      { name: 'label', type: 'text', nullable: true },
      { name: 'share_bps', type: 'integer', nullable: true },
      { name: 'quantity', type: 'integer', nullable: true },
      { name: 'unit', type: 'text', nullable: true },
    ],
  },
  {
    table: 'brew_void',
    csvFile: 'brew_void.csv',
    primaryKey: ['op_id'],
    columns: [
      { name: 'op_id', type: 'text', nullable: false },
      { name: 'correction_of', type: 'text', nullable: false },
      { name: 'brew_session_id', type: 'text', nullable: false },
      { name: 'occurred_at', type: 'datetime', nullable: false },
      { name: 'device_id', type: 'text', nullable: false },
      { name: 'reason', type: 'text', nullable: true },
    ],
  },
  {
    table: 'inventory_movement',
    csvFile: 'inventory_movement.csv',
    primaryKey: ['op_id'],
    columns: [
      { name: 'op_id', type: 'text', nullable: false },
      { name: 'lot_id', type: 'text', nullable: false },
      { name: 'type', type: 'text', nullable: false },
      { name: 'quantity_grams', type: 'integer', nullable: false },
      { name: 'occurred_at', type: 'datetime', nullable: false },
      { name: 'brew_session_id', type: 'text', nullable: true },
      { name: 'correction_of', type: 'text', nullable: true },
      { name: 'device_id', type: 'text', nullable: false },
      { name: 'note', type: 'text', nullable: true },
    ],
  },
  // RB-EQ1: equipment и recipe_equipment — в конце топологического
  // порядка импорта (связи recipe_equipment ссылаются на recipe и
  // equipment; plan §3.5). purchased_at — календарная дата YYYY-MM-DD
  // (Q4), НЕ ISO timestamp: тип формата 'text' (разбор 'datetime'
  // потребовал бы ISO 8601 UTC и отверг бы валидные данные); формат
  // проверяет доменный слой (round-trip Y/M/D).
  {
    table: 'equipment',
    csvFile: 'equipment.csv',
    primaryKey: ['id'],
    columns: [
      { name: 'id', type: 'text', nullable: false },
      { name: 'type_code', type: 'text', nullable: false },
      { name: 'name', type: 'text', nullable: false },
      { name: 'manufacturer', type: 'text', nullable: true },
      { name: 'model', type: 'text', nullable: true },
      { name: 'purchased_at', type: 'text', nullable: true },
      { name: 'notes', type: 'text', nullable: true },
      { name: 'settings', type: 'json', nullable: true },
      { name: 'version', type: 'integer', nullable: false },
      { name: 'created_at', type: 'datetime', nullable: false },
      { name: 'updated_at', type: 'datetime', nullable: false },
      { name: 'deleted_at', type: 'datetime', nullable: true },
    ],
  },
  {
    table: 'recipe_equipment',
    csvFile: 'recipe_equipment.csv',
    primaryKey: ['id'],
    columns: [
      { name: 'id', type: 'text', nullable: false },
      { name: 'recipe_id', type: 'text', nullable: false },
      { name: 'equipment_id', type: 'text', nullable: false },
      { name: 'version', type: 'integer', nullable: false },
      { name: 'created_at', type: 'datetime', nullable: false },
      { name: 'updated_at', type: 'datetime', nullable: false },
      { name: 'deleted_at', type: 'datetime', nullable: true },
    ],
  },
  // RB-EQ3: brew_session_equipment — в конце топологического порядка
  // импорта (связь ссылается на brew_session и equipment, которые
  // импортируются раньше). settings_snapshot — JSON-снимок
  // equipment.settings на момент создания сессии (Q1=(a)); тип формата
  // 'json' по конвенции колонки settings (nullable).
  {
    table: 'brew_session_equipment',
    csvFile: 'brew_session_equipment.csv',
    primaryKey: ['id'],
    columns: [
      { name: 'id', type: 'text', nullable: false },
      { name: 'brew_session_id', type: 'text', nullable: false },
      { name: 'equipment_id', type: 'text', nullable: false },
      { name: 'settings_snapshot', type: 'json', nullable: true },
      { name: 'created_at', type: 'datetime', nullable: false },
      { name: 'device_id', type: 'text', nullable: false },
    ],
  },
  // RB-CONS1: brew_log_coffee_consumption — в конце топологического
  // порядка импорта (строка расхода ссылается на brew_session и
  // coffee_lot, которые импортируются раньше). grams/share_bps — целые
  // (UP-1/И-12), тип формата 'integer'.
  {
    table: 'brew_log_coffee_consumption',
    csvFile: 'brew_log_coffee_consumption.csv',
    primaryKey: ['id'],
    columns: [
      { name: 'id', type: 'text', nullable: false },
      { name: 'brew_session_id', type: 'text', nullable: false },
      { name: 'lot_id', type: 'text', nullable: false },
      { name: 'grams', type: 'integer', nullable: false },
      { name: 'share_bps', type: 'integer', nullable: false },
      { name: 'created_at', type: 'datetime', nullable: false },
      { name: 'device_id', type: 'text', nullable: false },
    ],
  },
  // RB-MNT1: maintenance_rule — в конце топологического порядка
  // импорта (правило ссылается на equipment, которое импортируется
  // раньше). interval_days — целое > 0 (CHECK миграции 009), тип
  // формата 'integer'; created_at/updated_at/deleted_at — ISO 8601 UTC.
  {
    table: 'maintenance_rule',
    csvFile: 'maintenance_rule.csv',
    primaryKey: ['id'],
    columns: [
      { name: 'id', type: 'text', nullable: false },
      { name: 'equipment_id', type: 'text', nullable: false },
      { name: 'rule_type', type: 'text', nullable: false },
      { name: 'interval_days', type: 'integer', nullable: false },
      { name: 'created_at', type: 'datetime', nullable: false },
      { name: 'updated_at', type: 'datetime', nullable: false },
      { name: 'deleted_at', type: 'datetime', nullable: true },
    ],
  },
  // RB-MNT1: maintenance_event — после maintenance_rule и equipment
  // (два FK: правило и оборудование). notes — nullable.
  {
    table: 'maintenance_event',
    csvFile: 'maintenance_event.csv',
    primaryKey: ['id'],
    columns: [
      { name: 'id', type: 'text', nullable: false },
      { name: 'maintenance_rule_id', type: 'text', nullable: false },
      { name: 'equipment_id', type: 'text', nullable: false },
      { name: 'performed_at', type: 'datetime', nullable: false },
      { name: 'notes', type: 'text', nullable: true },
      { name: 'created_at', type: 'datetime', nullable: false },
    ],
  },
  // RB-MNT1: maintenance_void — в конце топологического порядка
  // (FK maintenance_event_id → maintenance_event(id), RESTRICT).
  // correction_of — id отменяемого события БЕЗ FK в схеме (прецедент
  // brew_void.correction_of): в RESTORE_RELATIONS не входит.
  {
    table: 'maintenance_void',
    csvFile: 'maintenance_void.csv',
    primaryKey: ['op_id'],
    columns: [
      { name: 'op_id', type: 'text', nullable: false },
      { name: 'correction_of', type: 'text', nullable: false },
      { name: 'maintenance_event_id', type: 'text', nullable: false },
      { name: 'occurred_at', type: 'datetime', nullable: false },
      { name: 'device_id', type: 'text', nullable: false },
      { name: 'reason', type: 'text', nullable: true },
    ],
  },
];

/**
 * Порядок DELETE при замене активных данных (LO-6): обратный
 * топологическому — дети удаляются раньше родителей (FK RESTRICT).
 */
export const RESTORE_DELETE_ORDER: readonly string[] = [
  'recipe_snapshot_ingredient',
  'recipe_snapshot',
  'brew_void',
  // RB-CONS1: дети brew_session и coffee_lot удаляются раньше родителей
  // (FK RESTRICT). inventory_movement перемещена до brew_session: после
  // rebuild в миграции 007 у неё появился FK brew_session_id →
  // brew_session(id), поэтому старое удаление после brew_session
  // нарушало RESTRICT. brew_log_coffee_consumption — ребёнок обоих
  // родителей (brew_session и coffee_lot).
  'brew_log_coffee_consumption',
  'inventory_movement',
  'brew_session_equipment',
  'brew_session',
  'recipe_ingredient',
  'recipe_equipment',
  'recipe',
  // RB-MNT1: дети maintenance удаляются раньше equipment (FK RESTRICT):
  // void → event → rule, затем parents.
  'maintenance_void',
  'maintenance_event',
  'maintenance_rule',
  'coffee_lot',
  'equipment',
];

/**
 * Связи FK-графа схемы (002/003/004/005/006/007/009) для пре-проверки ДО
 * применения (LO-6). ВНИМАНИЕ: recipe_snapshot.recipe_id — БЕЗ FK в
 * схеме (D2): в этот список НЕ входит, импортируется дословно без
 * проверки принадлежности. RB-CONS1/миграция 007: у
 * inventory_movement.brew_session_id появился FK → brew_session(id)
 * (rebuild таблицы), колонка NULL-допустима — validateRelations
 * пропускает null-значения (FK не проверяется для NULL).
 */
export const RESTORE_RELATIONS: readonly RestoreRelationSpec[] = [
  { childTable: 'recipe_ingredient', childColumn: 'recipe_id', parentTable: 'recipe', parentColumn: 'id' },
  { childTable: 'brew_session', childColumn: 'recipe_id', parentTable: 'recipe', parentColumn: 'id' },
  { childTable: 'recipe_snapshot', childColumn: 'brew_session_id', parentTable: 'brew_session', parentColumn: 'id' },
  { childTable: 'recipe_snapshot_ingredient', childColumn: 'snapshot_id', parentTable: 'recipe_snapshot', parentColumn: 'id' },
  { childTable: 'brew_void', childColumn: 'brew_session_id', parentTable: 'brew_session', parentColumn: 'id' },
  { childTable: 'inventory_movement', childColumn: 'lot_id', parentTable: 'coffee_lot', parentColumn: 'id' },
  // RB-CONS1: FK после rebuild 007 (NULL допустим — пропускается).
  { childTable: 'inventory_movement', childColumn: 'brew_session_id', parentTable: 'brew_session', parentColumn: 'id' },
  { childTable: 'recipe_equipment', childColumn: 'recipe_id', parentTable: 'recipe', parentColumn: 'id' },
  { childTable: 'recipe_equipment', childColumn: 'equipment_id', parentTable: 'equipment', parentColumn: 'id' },
  // RB-EQ3: brew_session_equipment — 2 FK (brew_session, equipment).
  { childTable: 'brew_session_equipment', childColumn: 'brew_session_id', parentTable: 'brew_session', parentColumn: 'id' },
  { childTable: 'brew_session_equipment', childColumn: 'equipment_id', parentTable: 'equipment', parentColumn: 'id' },
  // RB-CONS1: brew_log_coffee_consumption — 2 FK (brew_session,
  // coffee_lot), оба RESTRICT.
  { childTable: 'brew_log_coffee_consumption', childColumn: 'brew_session_id', parentTable: 'brew_session', parentColumn: 'id' },
  { childTable: 'brew_log_coffee_consumption', childColumn: 'lot_id', parentTable: 'coffee_lot', parentColumn: 'id' },
  // RB-MNT1: maintenance_rule → equipment; maintenance_event →
  // maintenance_rule + equipment; maintenance_void → maintenance_event
  // (correction_of — БЕЗ FK в схеме, не проверяется).
  { childTable: 'maintenance_rule', childColumn: 'equipment_id', parentTable: 'equipment', parentColumn: 'id' },
  { childTable: 'maintenance_event', childColumn: 'maintenance_rule_id', parentTable: 'maintenance_rule', parentColumn: 'id' },
  { childTable: 'maintenance_event', childColumn: 'equipment_id', parentTable: 'equipment', parentColumn: 'id' },
  { childTable: 'maintenance_void', childColumn: 'maintenance_event_id', parentTable: 'maintenance_event', parentColumn: 'id' },
];

/**
 * Имена 14 DELETE-триггеров запрета физического удаления
 * (002/003/004/005/006/007/009). Restore снимает их на время
 * транзакции и восстанавливает после DELETE (LO-6: полная замена
 * активных данных; триггеры защищают от непреднамеренного удаления,
 * а restore — намеренная утверждённая операция владельца).
 */
export const RESTORE_DELETE_TRIGGER_NAMES: readonly string[] = [
  'recipe_no_physical_delete',
  'brew_session_no_physical_delete',
  'recipe_snapshot_no_physical_delete',
  'recipe_snapshot_ingredient_no_physical_delete',
  'brew_void_no_physical_delete',
  'coffee_lot_no_physical_delete',
  'inventory_movement_no_physical_delete',
  'equipment_no_physical_delete',
  'recipe_equipment_no_physical_delete',
  'brew_session_equipment_no_physical_delete',
  'brew_log_coffee_consumption_no_physical_delete',
  'maintenance_rule_no_physical_delete',
  'maintenance_event_no_physical_delete',
  'maintenance_void_no_physical_delete',
];

/**
 * Точные DDL 10 триггеров — копии текстов миграций 002/003/004/005/006
 * (после CREATE TRIGGER IF NOT EXISTS ... END). Дублирование
 * компенсируется тестом паритета sqlite_master (restore-parity).
 */
export const RESTORE_DELETE_TRIGGER_DDL: readonly string[] = [
  'CREATE TRIGGER IF NOT EXISTS recipe_no_physical_delete'
    + ' BEFORE DELETE ON recipe'
    + ' BEGIN'
    + "   SELECT RAISE(ABORT, 'физическое удаление recipe запрещено (§2.2); используйте tombstone — UPDATE deleted_at');"
    + ' END',
  'CREATE TRIGGER IF NOT EXISTS brew_session_no_physical_delete'
    + ' BEFORE DELETE ON brew_session'
    + ' BEGIN'
    + "   SELECT RAISE(ABORT, 'физическое удаление brew_session запрещено (B-4/B-10); используйте BREW_VOID');"
    + ' END',
  'CREATE TRIGGER IF NOT EXISTS recipe_snapshot_no_physical_delete'
    + ' BEFORE DELETE ON recipe_snapshot'
    + ' BEGIN'
    + "   SELECT RAISE(ABORT, 'физическое удаление recipe_snapshot запрещено (D1: снимок неизменяем)');"
    + ' END',
  'CREATE TRIGGER IF NOT EXISTS recipe_snapshot_ingredient_no_physical_delete'
    + ' BEFORE DELETE ON recipe_snapshot_ingredient'
    + ' BEGIN'
    + "   SELECT RAISE(ABORT, 'физическое удаление recipe_snapshot_ingredient запрещено (D1: снимок неизменяем)');"
    + ' END',
  'CREATE TRIGGER IF NOT EXISTS brew_void_no_physical_delete'
    + ' BEFORE DELETE ON brew_void'
    + ' BEGIN'
    + "   SELECT RAISE(ABORT, 'физическое удаление brew_void запрещено (B-8: отмена только новой строкой)');"
    + ' END',
  'CREATE TRIGGER IF NOT EXISTS coffee_lot_no_physical_delete'
    + ' BEFORE DELETE ON coffee_lot'
    + ' BEGIN'
    + "   SELECT RAISE(ABORT, 'физическое удаление coffee_lot запрещено (И-7/P-3); используйте tombstone deleted_at');"
    + ' END',
  'CREATE TRIGGER IF NOT EXISTS inventory_movement_no_physical_delete'
    + ' BEFORE DELETE ON inventory_movement'
    + ' BEGIN'
    + "   SELECT RAISE(ABORT, 'удаление inventory_movement запрещено (И-4/И-6): append-only журнал; исправление — MOVEMENT_VOID с correction_of');"
    + ' END',
  'CREATE TRIGGER IF NOT EXISTS equipment_no_physical_delete'
    + ' BEFORE DELETE ON equipment'
    + ' BEGIN'
    + "   SELECT RAISE(ABORT, 'физическое удаление equipment запрещено (О-1/EQ-10); используйте tombstone deleted_at');"
    + ' END',
  'CREATE TRIGGER IF NOT EXISTS recipe_equipment_no_physical_delete'
    + ' BEFORE DELETE ON recipe_equipment'
    + ' BEGIN'
    + "   SELECT RAISE(ABORT, 'физическое удаление recipe_equipment запрещено (EQ-13): tombstone deleted_at; повторное добавление пары — новая запись с новым id');"
    + ' END',
  'CREATE TRIGGER IF NOT EXISTS brew_session_equipment_no_physical_delete'
    + ' BEFORE DELETE ON brew_session_equipment'
    + ' BEGIN'
    + "   SELECT RAISE(ABORT, 'физическое удаление brew_session_equipment запрещено (append-only, О-5); связь фиксирует использование оборудования при создании сессии (RB-EQ3)');"
    + ' END',
  // RB-CONS1: копия DDL миграции 007 (дословно).
  'CREATE TRIGGER IF NOT EXISTS brew_log_coffee_consumption_no_physical_delete'
    + ' BEFORE DELETE ON brew_log_coffee_consumption'
    + ' BEGIN'
    + "   SELECT RAISE(ABORT, 'удаление brew_log_coffee_consumption запрещено (append-only, RB-CONS1); возврат расхода фиксируется MOVEMENT_VOID в журнале inventory_movement');"
    + ' END',
  // RB-MNT1: копии DDL миграции 009 (дословно).
  'CREATE TRIGGER IF NOT EXISTS maintenance_rule_no_physical_delete'
    + ' BEFORE DELETE ON maintenance_rule'
    + ' BEGIN'
    + "   SELECT RAISE(ABORT, 'удаление maintenance_rule запрещено (RB-MNT1, класс A): архивирование — UPDATE deleted_at (tombstone)');"
    + ' END',
  'CREATE TRIGGER IF NOT EXISTS maintenance_event_no_physical_delete'
    + ' BEFORE DELETE ON maintenance_event'
    + ' BEGIN'
    + "   SELECT RAISE(ABORT, 'удаление maintenance_event запрещено (append-only, Q2=(a)/RB-MNT1); отмена — строка maintenance_void, событие не изменяется');"
    + ' END',
  'CREATE TRIGGER IF NOT EXISTS maintenance_void_no_physical_delete'
    + ' BEFORE DELETE ON maintenance_void'
    + ' BEGIN'
    + "   SELECT RAISE(ABORT, 'удаление maintenance_void запрещено (зеркало отмены, B-8/RB-MNT1): повторная отмена события создаёт новую строку');"
    + ' END',
];