/**
 * Миграция 006 «BrewSessionEquipment» (RB-EQ3, утверждено владельцем
 * 2026-12-31; план /tmp/coffee-calendar-rb-eq3-plan.md §2;
 * docs/domain/EQUIPMENT_PROPOSAL.md §7.8/§12.3 (EQ-8/EQ-9), §9.1 шаг 6).
 *
 * Таблица brew_session_equipment — связь «приготовление ↔ оборудование»
 * (класс B, append-only): фиксирует, какое оборудование использовалось
 * при создании сессии. Связь создаётся repository-слоем в той же
 * транзакции, что и сессия (Б-4 вариант A); доменный createBrewSession
 * связи не создаёт.
 *
 * Класс B (append-only, по образцу brew_session/recipe_snapshot):
 * - нет version/updated_at/deleted_at (связь неизменяема и не удаляется);
 * - физическое удаление запрещено BEFORE DELETE триггером
 *   brew_session_equipment_no_physical_delete → RAISE(ABORT) (О-5);
 * - свой op_id у сущности НЕТ (Б-12): идемпотентность создания сессии
 *   обеспечивается ранним возвратом существующей сессии по op_id
 *   brew_session, поэтому дубли связей невозможны (UNIQUE-пара +
 *   транзакция).
 *
 * Колонки:
 * - id — UUIDv7, клиентский (N-9, по конвенции доменов);
 * - brew_session_id FK → brew_session(id) ON DELETE RESTRICT: сессия —
 *   родитель; физическое удаление сессии заблокировано, пока есть связи
 *   (по конвенции 002/003/005);
 * - equipment_id FK → equipment(id) ON DELETE RESTRICT: оборудование —
 *   родитель; tombstone equipment (deleted_at) связи НЕ удаляет (EQ-9:
 *   tombstone-оборудование видно в деталях сессии бейджем «Удалено»);
 * - settings_snapshot — JSON-снимок equipment.settings на момент создания
 *   сессии (Q1=(a), 2026-12-31): nullable (settings equipment мог быть
 *   null); хранится как JSON-текст (typeof = 'text' либо NULL);
 * - created_at — UTC ISO 8601 (И-14/O-13), часы создания сессии;
 * - device_id — идентификатор устройства (прецедент brew_session.device_id,
 *   003); обязательная колонка по конвенции доменных таблиц.
 *
 * UNIQUE-индекс brew_session_equipment_pair_unique — ПОЛНЫЙ (без WHERE):
 * у сущности нет deleted_at, поэтому активная уникальность пары
 * (brew_session_id, equipment_id) не требует частичного индекса (в
 * отличие от recipe_equipment_active_pair_unique в 005, WHERE deleted_at
 * IS NULL). Повторная вставка пары блокируется индексом.
 *
 * CHECK-набор: typeof(id/brew_session_id/equipment_id/created_at/
 * device_id) = 'text'; settings_snapshot — IS NULL OR typeof = 'text'.
 * Валидность JSON settings_snapshot и существования equipment/
 * brew_session проверяет repository-слой до INSERT (EQ-6).
 *
 * Идемпотентность и целостность: CREATE TABLE/INDEX/TRIGGER
 * IF NOT EXISTS; повторный прогон 006 после user_version >= 6 не
 * выполняется (MigrationRunner); DDL применяется в транзакции runner'а
 * (BEGIN IMMEDIATE ... COMMIT).
 */

import type { RawSqlExecutor } from '../types';
import type { Migration } from './runner';

/**
 * DDL создания срез-таблицы BrewSessionEquipment: brew_session_equipment +
 * полный уникальный индекс пары + триггер запрета физического удаления.
 * Применяется MigrationRunner'ом в транзакции; ошибки приводят к ROLLBACK
 * без изменения user_version.
 */
export const brewSessionEquipmentMigration: Migration = {
  version: 6,

  async up(executor: RawSqlExecutor) {
    // 1. brew_session_equipment — связь «приготовление ↔ оборудование»
    // (класс B, append-only). brew_session_id/equipment_id FK →
    // brew_session/equipment, оба ON DELETE RESTRICT ON UPDATE RESTRICT
    // (по конвенции 002/003/005): физическое удаление родителя
    // заблокировано, пока есть ссылки; tombstone equipment связи не
    // удаляет (EQ-9). settings_snapshot — JSON-снимок equipment.settings
    // на момент создания сессии (Q1=(a), nullable). created_at/device_id —
    // обязательные (И-14/O-13; прецедент brew_session.device_id).
    await executor.execAsync(
      'CREATE TABLE IF NOT EXISTS brew_session_equipment ('
        + 'id TEXT PRIMARY KEY NOT NULL,'
        + 'brew_session_id TEXT NOT NULL,'
        + 'equipment_id TEXT NOT NULL,'
        + 'settings_snapshot TEXT,'
        + 'created_at TEXT NOT NULL,'
        + 'device_id TEXT NOT NULL,'
        + 'FOREIGN KEY (brew_session_id) REFERENCES brew_session(id) ON DELETE RESTRICT ON UPDATE RESTRICT,'
        + 'FOREIGN KEY (equipment_id) REFERENCES equipment(id) ON DELETE RESTRICT ON UPDATE RESTRICT,'
        + "CHECK (typeof(id) = 'text' AND typeof(brew_session_id) = 'text'"
        + " AND typeof(equipment_id) = 'text' AND typeof(created_at) = 'text'"
        + " AND typeof(device_id) = 'text'),"
        + "CHECK (settings_snapshot IS NULL OR typeof(settings_snapshot) = 'text')"
        + ')',
    );

    // 2. Полный уникальный индекс пары (brew_session_id, equipment_id).
    // Без WHERE: у сущности нет deleted_at (класс B), поэтому активная
    // уникальность пары не требует частичного индекса (в отличие от
    // recipe_equipment_active_pair_unique в 005). Повторная вставка пары
    // блокируется индексом; дубли связей при повторном create с тем же
    // op_id невозможны (ранний возврат сессии по op_id, Б-12).
    await executor.execAsync(
      'CREATE UNIQUE INDEX IF NOT EXISTS brew_session_equipment_pair_unique'
        + ' ON brew_session_equipment (brew_session_id, equipment_id)',
    );

    // 3. Триггер запрета физического удаления (append-only, О-5; образец —
    // триггеры 002/003/004/005). Связь создаётся только при создании сессии
    // и не удаляется; tombstone-оборудование связи не каскадирует (EQ-9).
    await executor.execAsync(
      'CREATE TRIGGER IF NOT EXISTS brew_session_equipment_no_physical_delete'
        + ' BEFORE DELETE ON brew_session_equipment'
        + ' BEGIN'
        + "   SELECT RAISE(ABORT, 'физическое удаление brew_session_equipment запрещено (append-only, О-5); связь фиксирует использование оборудования при создании сессии (RB-EQ3)');"
        + ' END',
    );
  },
};