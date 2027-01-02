/**
 * Миграция 009 «Слой данных Maintenance» (RB-MNT1, решения владельца
 * 2027-01-02, Q1–Q5 = вариант (a); бриф
 * /tmp/coffee-calendar-rb-mnt1-brief.md §4).
 *
 * Таблицы (бриф §4):
 * - maintenance_rule: правило обслуживания оборудования (класс A) —
 *   физическое удаление запрещено триггером, только tombstone
 *   deleted_at (прецедент equipment, О-1/EQ-10; восстановление
 *   tombstone не поддерживается). rule_type — закрытый seed-каталог
 *   'interval_days' (Q1=(a)): CHECK на rule_type; расширение другими
 *   типами триггеров (P-7/N-14) — новая миграция. interval_days —
 *   календарные дни, CHECK > 0. Колонки last_completed_at НА ПРАВИЛЕ
 *   НЕТ: источник истины о последнем выполнении — только события
 *   (§5.2 брифа; сознательное решение, не упрощение). equipment_id и
 *   rule_type неизменяемы после создания (прецедент EQ-12/type_code —
 *   неизменяемость обеспечивается API-поверхностью domain/repository).
 * - maintenance_event: событие выполнения обслуживания (класс B,
 *   append-only, Q2=(a)) — физическое удаление запрещено триггером;
 *   отмена НЕ переписывает событие, а фиксируется зеркальной строкой
 *   maintenance_void (прецедент brew_void, 003/B-8). equipment_id —
 *   денормализация equipment правила (запросы по оборудованию без
 *   JOIN через правило).
 * - maintenance_void: зеркало отмены события (прецедент brew_void):
 *   op_id — собственный UUIDv7 отмены; UNIQUE-индекс на
 *   maintenance_event_id — не более одной отмены на событие (B-8;
 *   повторная отмена отклоняется).
 *
 * Триггеры (3 новых; конвенция tombstone/append-only 002–007):
 * maintenance_rule_no_physical_delete, maintenance_event_no_physical_delete,
 * maintenance_void_no_physical_delete — BEFORE DELETE RAISE(ABORT).
 *
 * FK ON DELETE RESTRICT ON UPDATE RESTRICT (конвенция 002/003/004/006/007):
 * tombstone Equipment правило и события НЕ каскадирует (EQ-15: связь
 * сохраняется, отображается с пометкой «Удалено»).
 *
 * CHECK-набор: typeof = 'text' для id/ссылок/timestamp-колонок;
 * typeof(interval_days) = 'integer' AND interval_days > 0;
 * CHECK (rule_type = 'interval_days') — закрытый каталог Q1=(a).
 *
 * Идемпотентность и целостность: CREATE TABLE/INDEX/TRIGGER
 * IF NOT EXISTS; повторный прогон 009 после user_version >= 9 не
 * выполняется (MigrationRunner); DDL применяется в транзакции runner'а
 * (BEGIN IMMEDIATE ... COMMIT).
 */

import type { RawSqlExecutor } from '../types';
import type { Migration } from './runner';

/**
 * DDL создания срез-таблиц Maintenance: maintenance_rule,
 * maintenance_event, maintenance_void + индексы + триггеры запрета
 * физического удаления. Применяется MigrationRunner'ом в транзакции;
 * ошибки приводят к ROLLBACK без изменения user_version.
 */
export const maintenanceMigration: Migration = {
  version: 9,

  async up(executor: RawSqlExecutor) {
    // 1. maintenance_rule — правило обслуживания (класс A, бриф §4.1).
    // id — UUIDv7, клиентский (конвенция доменов класса A);
    // equipment_id FK RESTRICT — tombstone equipment не каскадирует;
    // rule_type — закрытый каталог 'interval_days' (Q1=(a));
    // interval_days — календарные дни > 0;
    // created_at/updated_at — ISO-8601 UTC; deleted_at — tombstone.
    await executor.execAsync(
      'CREATE TABLE IF NOT EXISTS maintenance_rule ('
      + 'id TEXT PRIMARY KEY NOT NULL,'
      + 'equipment_id TEXT NOT NULL,'
      + "rule_type TEXT NOT NULL,"
      + 'interval_days INTEGER NOT NULL,'
      + 'created_at TEXT NOT NULL,'
      + 'updated_at TEXT NOT NULL,'
      + 'deleted_at TEXT,'
      + 'FOREIGN KEY (equipment_id) REFERENCES equipment(id)'
      + ' ON DELETE RESTRICT ON UPDATE RESTRICT,'
      + "CHECK (rule_type = 'interval_days'),"
      + "CHECK (typeof(interval_days) = 'integer' AND interval_days > 0),"
      + "CHECK (typeof(id) = 'text' AND typeof(equipment_id) = 'text'"
      + " AND typeof(rule_type) = 'text')"
      + "CHECK (typeof(created_at) = 'text' AND typeof(updated_at) = 'text')"
      + ')',
    );
    await executor.execAsync(
      'CREATE INDEX IF NOT EXISTS idx_maintenance_rule_equipment_id'
      + ' ON maintenance_rule (equipment_id)',
    );

    // 2. maintenance_event — событие выполнения (класс B, append-only,
    // Q2=(a)); equipment_id — денормализация equipment правила.
    await executor.execAsync(
      'CREATE TABLE IF NOT EXISTS maintenance_event ('
      + 'id TEXT PRIMARY KEY NOT NULL,'
      + 'maintenance_rule_id TEXT NOT NULL,'
      + 'equipment_id TEXT NOT NULL,'
      + 'performed_at TEXT NOT NULL,'
      + 'notes TEXT,'
      + 'created_at TEXT NOT NULL,'
      + 'FOREIGN KEY (maintenance_rule_id) REFERENCES maintenance_rule(id)'
      + ' ON DELETE RESTRICT ON UPDATE RESTRICT,'
      + 'FOREIGN KEY (equipment_id) REFERENCES equipment(id)'
      + ' ON DELETE RESTRICT ON UPDATE RESTRICT,'
      + "CHECK (typeof(id) = 'text' AND typeof(maintenance_rule_id) = 'text'"
      + " AND typeof(equipment_id) = 'text')"
      + "CHECK (typeof(performed_at) = 'text' AND typeof(created_at) = 'text')"
      + ')',
    );
    await executor.execAsync(
      'CREATE INDEX IF NOT EXISTS idx_maintenance_event_rule_id'
      + ' ON maintenance_event (maintenance_rule_id)',
    );
    await executor.execAsync(
      'CREATE INDEX IF NOT EXISTS idx_maintenance_event_equipment_id'
      + ' ON maintenance_event (equipment_id)',
    );

    // 3. maintenance_void — зеркало отмены события (прецедент brew_void,
    // 003/B-8): op_id — собственный UUIDv7 отмены; correction_of — id
    // отменяемого события; UNIQUE по maintenance_event_id — не более
    // одной отмены на событие (повторная отмена отклоняется).
    await executor.execAsync(
      'CREATE TABLE IF NOT EXISTS maintenance_void ('
      + 'op_id TEXT PRIMARY KEY NOT NULL,'
      + 'correction_of TEXT NOT NULL,'
      + 'maintenance_event_id TEXT NOT NULL,'
      + 'occurred_at TEXT NOT NULL,'
      + 'device_id TEXT NOT NULL,'
      + 'reason TEXT,'
      + 'FOREIGN KEY (maintenance_event_id) REFERENCES maintenance_event(id)'
      + ' ON DELETE RESTRICT ON UPDATE RESTRICT,'
      + "CHECK (typeof(op_id) = 'text' AND typeof(correction_of) = 'text'"
      + " AND typeof(maintenance_event_id) = 'text')"
      + "CHECK (typeof(occurred_at) = 'text' AND typeof(device_id) = 'text')"
      + ')',
    );
    await executor.execAsync(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_maintenance_void_maintenance_event_id'
      + ' ON maintenance_void (maintenance_event_id)',
    );

    // 4. Триггеры запрета физического удаления (конвенция 002–007).
    await executor.execAsync(
      'CREATE TRIGGER IF NOT EXISTS maintenance_rule_no_physical_delete'
      + ' BEFORE DELETE ON maintenance_rule'
      + ' BEGIN'
      + "   SELECT RAISE(ABORT, 'удаление maintenance_rule запрещено (RB-MNT1, класс A): архивирование — UPDATE deleted_at (tombstone)');"
      + ' END',
    );
    await executor.execAsync(
      'CREATE TRIGGER IF NOT EXISTS maintenance_event_no_physical_delete'
      + ' BEFORE DELETE ON maintenance_event'
      + ' BEGIN'
      + "   SELECT RAISE(ABORT, 'удаление maintenance_event запрещено (append-only, Q2=(a)/RB-MNT1); отмена — строка maintenance_void, событие не изменяется');"
      + ' END',
    );
    await executor.execAsync(
      'CREATE TRIGGER IF NOT EXISTS maintenance_void_no_physical_delete'
      + ' BEFORE DELETE ON maintenance_void'
      + ' BEGIN'
      + "   SELECT RAISE(ABORT, 'удаление maintenance_void запрещено (зеркало отмены, B-8/RB-MNT1): повторная отмена события создаёт новую строку');"
      + ' END',
    );
  },
};