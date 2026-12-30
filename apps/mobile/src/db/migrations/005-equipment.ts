/**
 * Миграция 005 «Слой данных Equipment» (RB-EQ1, утверждён владельцем
 * 2026-12-30; план /tmp/coffee-calendar-rb-eq1-plan.md §3.1;
 * docs/domain/EQUIPMENT_PROPOSAL.md §4–§6 (О-1…О-14), §12.1 (EQ-1…EQ-15)).
 *
 * Таблицы (план §3.1):
 * - equipment: единица оборудования (класс A) — физическое удаление
 *   запрещено триггером, только tombstone deleted_at (О-1/EQ-10;
 *   восстановление tombstone не поддерживается); type_code неизменяем
 *   (О-14/EQ-12) — неизменяемость обеспечена API-поверхностью
 *   domain/repository-слоя (updateEquipment не принимает type_code),
 *   UPDATE-триггер не создаётся (по образцу 002/003/004); settings —
 *   JSON-объект, валидируется дескриптором типа (О-3/EQ-7: «проверяется
 *   на уровне модели», по образцу 004); CHECK на type_code НЕ вводится:
 *   каталог типов — данные релиза (RD-1/EQ-1), проверка кода — домен.
 * - purchased_at: календарная дата YYYY-MM-DD (решение владельца Q4,
 *   2026-12-30) — сознательное отступление от И-14 (timestamp UTC):
 *   дата покупки не привязана к часовому поясу устройства; формат
 *   проверяется доменным слоем (round-trip Y/M/D).
 * - recipe_equipment: связь «рецепт ↔ оборудование» (класс A, EQ-6):
 *   самостоятельная сущность вне агрегата Recipe (О-10) — изменение
 *   связи не увеличивает recipe.version и не изменяет RecipeSnapshot;
 *   tombstone Recipe не каскадирует. Активная уникальность пары
 *   (EQ-13, вариант B): частичный уникальный индекс
 *   recipe_equipment_active_pair_unique ... WHERE deleted_at IS NULL;
 *   повторное добавление пары после tombstone связи — новая запись
 *   с новым id. FK ON DELETE RESTRICT (по конвенции 002/003): удаление
 *   equipment/recipe заблокировано, пока существуют ссылки.
 *
 * Вне среза RB-EQ1 (план §4): BrewSessionEquipment НЕ создаётся (RB-EQ3);
 * набор оборудования по умолчанию (§12.3 п.1 — открытый вопрос);
 * в brew_session и recipe не добавляется ни одной колонки (О-10/О-12).
 *
 * CHECK-набор (план §3.1): version >= 1 (монотонный счётчик класса A);
 * typeof(id/type_code/name/created_at/updated_at) = 'text'; для
 * recipe_equipment — typeof(id/recipe_id/equipment_id/created_at/
 * updated_at) = 'text'. Валидность settings (JSON) и формата
 * purchased_at проверяются доменным слоем.
 *
 * Идемпотентность и целостность: CREATE TABLE/INDEX/TRIGGER
 * IF NOT EXISTS; повторный прогон 005 после user_version >= 5 не
 * выполняется (MigrationRunner); DDL применяется в транзакции runner'а
 * (BEGIN IMMEDIATE ... COMMIT).
 */

import type { RawSqlExecutor } from '../types';
import type { Migration } from './runner';

/**
 * DDL создания срез-таблиц Equipment: equipment, recipe_equipment +
 * частичный уникальный индекс активной пары + триггеры запрета
 * физического удаления. Применяется MigrationRunner'ом в транзакции;
 * ошибки приводят к ROLLBACK без изменения user_version.
 */
export const equipmentMigration: Migration = {
  version: 5,

  async up(executor: RawSqlExecutor) {
    // 1. equipment — единица оборудования (класс A, план §3.1).
    // id — UUIDv7, клиентский (по конвенции доменов класса A);
    // type_code — код из закрытого seed-каталога (О-2; проверка
    // существующего кода — доменный слой, CHECK в схеме не вводится:
    // каталог — данные релиза, RD-1/EQ-1); name — обязательная
    // пользовательская метка, не уникальна (Q5); manufacturer/model/
    // notes — nullable; purchased_at — календарная дата YYYY-MM-DD
    // (Q4, nullable); settings — JSON-объект (nullable; валидность и
    // дескриптор типа — доменный слой, О-3); version >= 1 (класс A);
    // deleted_at — tombstone (NULL = запись активна, О-1).
    await executor.execAsync(
      'CREATE TABLE IF NOT EXISTS equipment ('
        + 'id TEXT PRIMARY KEY NOT NULL,'
        + 'type_code TEXT NOT NULL,'
        + 'name TEXT NOT NULL,'
        + 'manufacturer TEXT,'
        + 'model TEXT,'
        + 'purchased_at TEXT,'
        + 'notes TEXT,'
        + 'settings TEXT,'
        + 'version INTEGER NOT NULL,'
        + 'created_at TEXT NOT NULL,'
        + 'updated_at TEXT NOT NULL,'
        + 'deleted_at TEXT,'
        + "CHECK (typeof(id) = 'text' AND typeof(type_code) = 'text'"
        + " AND typeof(name) = 'text' AND typeof(created_at) = 'text'"
        + " AND typeof(updated_at) = 'text'),"
        + "CHECK (typeof(version) = 'integer' AND version >= 1)"
        + ')',
    );

    // 2. recipe_equipment — связь «рецепт ↔ оборудование» (класс A,
    // EQ-6/О-10: самостоятельная сущность вне агрегата Recipe).
    // recipe_id FK → recipe, equipment_id FK → equipment, оба
    // ON DELETE RESTRICT (по конвенции 002/003): физическое удаление
    // родителя заблокировано, пока есть ссылки; tombstone родителя
    // ссылки не удаляет (О-10: tombstone Recipe не каскадирует).
    // Условия создания связи (Equipment активен; Recipe существует,
    // не tombstone, status = ACTIVE) проверяет repository-слой до
    // INSERT (EQ-6, уточнение 2026-12-22).
    await executor.execAsync(
      'CREATE TABLE IF NOT EXISTS recipe_equipment ('
        + 'id TEXT PRIMARY KEY NOT NULL,'
        + 'recipe_id TEXT NOT NULL,'
        + 'equipment_id TEXT NOT NULL,'
        + 'version INTEGER NOT NULL,'
        + 'created_at TEXT NOT NULL,'
        + 'updated_at TEXT NOT NULL,'
        + 'deleted_at TEXT,'
        + 'FOREIGN KEY (recipe_id) REFERENCES recipe(id) ON DELETE RESTRICT ON UPDATE RESTRICT,'
        + 'FOREIGN KEY (equipment_id) REFERENCES equipment(id) ON DELETE RESTRICT ON UPDATE RESTRICT,'
        + "CHECK (typeof(id) = 'text' AND typeof(recipe_id) = 'text'"
        + " AND typeof(equipment_id) = 'text' AND typeof(created_at) = 'text'"
        + " AND typeof(updated_at) = 'text'),"
        + "CHECK (typeof(version) = 'integer' AND version >= 1)"
        + ')',
    );

    // 3. Частичный уникальный индекс активной пары (EQ-13, вариант B,
    // план §3.1; открытый вопрос §12.3 п.8 закрыт внутри среза:
    // диалект определён — SQLite, частичный уникальный индекс).
    // Уникальность пары (recipe_id, equipment_id) действует только
    // среди активных связей (deleted_at IS NULL); tombstone-связь
    // не блокирует повторное добавление пары — новая запись с новым id.
    await executor.execAsync(
      'CREATE UNIQUE INDEX IF NOT EXISTS recipe_equipment_active_pair_unique'
        + ' ON recipe_equipment (recipe_id, equipment_id)'
        + ' WHERE deleted_at IS NULL',
    );

    // 4. Триггеры запрета физического удаления (план §3.1; образец —
    // 002/003/004). equipment: только tombstone deleted_at (О-1/EQ-10,
    // восстановление не поддерживается); recipe_equipment: только
    // tombstone deleted_at (EQ-13: история старой связи не удаляется).
    await executor.execAsync(
      'CREATE TRIGGER IF NOT EXISTS equipment_no_physical_delete'
        + ' BEFORE DELETE ON equipment'
        + ' BEGIN'
        + "   SELECT RAISE(ABORT, 'физическое удаление equipment запрещено (О-1/EQ-10); используйте tombstone deleted_at');"
        + ' END',
    );
    await executor.execAsync(
      'CREATE TRIGGER IF NOT EXISTS recipe_equipment_no_physical_delete'
        + ' BEFORE DELETE ON recipe_equipment'
        + ' BEGIN'
        + "   SELECT RAISE(ABORT, 'физическое удаление recipe_equipment запрещено (EQ-13): tombstone deleted_at; повторное добавление пары — новая запись с новым id');"
        + ' END',
    );
  },
};