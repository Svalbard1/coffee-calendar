/**
 * Миграция 002: таблицы Recipe-домена (RB-1, §§2.2–2.5 DOMAIN_MODEL).
 *
 * Создаёт две таблицы поверх миграции 001 (смысл 001 не изменяется):
 *
 * - `recipe` — агрегат Recipe целиком: обязательные атрибуты (§2.3),
 *   необязательные атрибуты (§2.3), lifecycle-поля (`status`, `version`,
 *   `created_at`, `updated_at`, tombstone `deleted_at`, §2.2/§2.6).
 *   `method_params` хранится как JSON-строка (или NULL) и валидируется
 *   по дескриптору метода на чтении и записи (доменный слой, §2.5).
 *
 * - `recipe_ingredient` — компоненты состава как часть Recipe-агрегата
 *   (§2.2, §2.4): COFFEE — `share_bps` (без quantity/unit), MILK/OTHER —
 *   `quantity` + `unit` (без share_bps). Первичный ключ (recipe_id,
 *   position) гарантирует уникальность позиций в рецепте на уровне схемы;
 *   внешний ключ ведёт на `recipe(id)`.
 *
 * Физическое удаление Recipe запрещено (tombstone `deleted_at`, §2.2):
 * FK объявлена с ON DELETE RESTRICT, чтобы случайное физическое удаление
 * родителя при живых детях было невозможно (каскадного удаления нет).
 *
 * Схема фиксирует инварианты CHECK-ограничениями (§7 APPROVED_TECHNICAL_BASELINE):
 * допустимый status/type/unit, перечисление grind_size, положительные
 * целочисленные количества (share_bps — 1..10000 bps) и
 * version, диапазон целой температуры 0..100 и корректное сочетание полей
 * COFFEE и MILK/OTHER. Для nullable-полей разрешено либо NULL, либо
 * корректное значение; `typeof(...)= 'integer'` используется там, где одной
 * SQLite affinity недостаточно (affinity не отклоняет REAL/TEXT-значения).
 * Сумма share_bps COFFEE-компонентов (§2.4) — агрегатное правило по нескольким
 * строкам; обычным CHECK не выражается и проверяется доменным слоем
 * (validateRecipe/RecipeRepository).
 *
 * Физическое удаление Recipe запрещено независимо от наличия
 * ingredient-строк (§2.2, tombstone): BEFORE DELETE-триггер на `recipe`
 * прерывает любой `DELETE FROM recipe` через RAISE(ABORT). FK ON DELETE
 * RESTRICT остаётся в схеме как defense-in-depth на уровне FK.
 * Tombstone через `UPDATE ... SET deleted_at` разрешён — триггер не
 * действует на UPDATE.
 *
 * Значения передаются только через bind-параметры (миграция работает
 * с DDL; данных не содержит). Транзакционность и rollback обеспечивает
 * Migration Runner (каждая миграция — одна транзакция, §6.6).
 */
import type { Migration } from './runner';

export const recipesMigration: Migration = {
  version: 2,

  async up(executor): Promise<void> {
    await executor.execAsync(
      'CREATE TABLE IF NOT EXISTS recipe ('
        + 'id TEXT PRIMARY KEY NOT NULL,'
        + 'name TEXT NOT NULL,'
        + 'method_code TEXT NOT NULL,'
        + 'dose_per_serving_g INTEGER NOT NULL,'
        + 'status TEXT NOT NULL,'
        + 'created_at TEXT NOT NULL,'
        + 'updated_at TEXT NOT NULL,'
        + 'version INTEGER NOT NULL,'
        + 'description TEXT,'
        + 'default_servings INTEGER,'
        + 'water_ml INTEGER,'
        + 'brew_time_s INTEGER,'
        + 'water_temp_c INTEGER,'
        + 'grind_size TEXT,'
        + 'method_params TEXT,'
        + 'notes TEXT,'
        + 'deleted_at TEXT,'
        + "CHECK (status IN ('ACTIVE', 'ARCHIVED')),"
        + "CHECK (typeof(dose_per_serving_g) = 'integer' AND dose_per_serving_g >= 1),"
        + "CHECK (typeof(version) = 'integer' AND version >= 1),"
        + "CHECK (default_servings IS NULL"
        + " OR (typeof(default_servings) = 'integer' AND default_servings >= 1)),"
        + "CHECK (water_ml IS NULL"
        + " OR (typeof(water_ml) = 'integer' AND water_ml >= 1)),"
        + "CHECK (brew_time_s IS NULL"
        + " OR (typeof(brew_time_s) = 'integer' AND brew_time_s >= 1)),"
        + "CHECK (water_temp_c IS NULL"
        + " OR (typeof(water_temp_c) = 'integer' AND water_temp_c BETWEEN 0 AND 100)),"
        + "CHECK (grind_size IS NULL"
        + " OR grind_size IN ('FINE', 'MEDIUM_FINE', 'MEDIUM', 'MEDIUM_COARSE', 'COARSE'))"
        + ')',
    );

    await executor.execAsync(
      'CREATE TABLE IF NOT EXISTS recipe_ingredient ('
        + 'recipe_id TEXT NOT NULL,'
        + 'position INTEGER NOT NULL,'
        + 'ingredient_type TEXT NOT NULL,'
        + 'label TEXT,'
        + 'share_bps INTEGER,'
        + 'quantity INTEGER,'
        + 'unit TEXT,'
        + 'PRIMARY KEY (recipe_id, position),'
        + 'FOREIGN KEY (recipe_id) REFERENCES recipe(id) ON DELETE RESTRICT ON UPDATE RESTRICT,'
        + "CHECK (ingredient_type IN ('COFFEE', 'MILK', 'OTHER')),"
        + "CHECK (unit IS NULL OR unit IN ('G', 'ML')),"
        + "CHECK (typeof(position) = 'integer' AND position >= 1),"
        + "CHECK (share_bps IS NULL"
        + " OR (typeof(share_bps) = 'integer' AND share_bps BETWEEN 1 AND 10000)),"
        + "CHECK (quantity IS NULL"
        + " OR (typeof(quantity) = 'integer' AND quantity >= 1)),"
        + "CHECK (("
        + "ingredient_type = 'COFFEE'"
        + " AND share_bps IS NOT NULL AND quantity IS NULL AND unit IS NULL"
        + ') OR ('
        + "ingredient_type IN ('MILK', 'OTHER')"
        + ' AND quantity IS NOT NULL AND unit IS NOT NULL AND share_bps IS NULL'
        + '))'
        + ')',
    );

    // Физическое удаление Recipe запрещено независимо от наличия
    // ingredient-строк (§2.2, tombstone): BEFORE DELETE-триггер прерывает
    // любой `DELETE FROM recipe` через RAISE(ABORT). Tombstone через
    // `UPDATE ... SET deleted_at` разрешён — триггер не действует на UPDATE.
    await executor.execAsync(
      'CREATE TRIGGER IF NOT EXISTS recipe_no_physical_delete'
        + ' BEFORE DELETE ON recipe'
        + ' BEGIN'
        + "   SELECT RAISE(ABORT, 'физическое удаление recipe запрещено (§2.2); используйте tombstone — UPDATE deleted_at');"
        + ' END',
    );
  },
};