/**
 * Миграция 003 «Слой данных BrewSession» (RB-BS1, утверждён 2026-12-25,
 * docs/domain/BREW_SESSION_PROPOSAL.md, D1–D3; OWNER_DECISIONS RB-BS1;
 * UP-1: масса — целые граммы, температура — целые °C, без float).
 *
 * Таблицы (план /tmp/coffee-calendar-stage-brew-session-a.md §2):
 * - brew_session: одна реальная сессия заваривания (B-1);
 * - recipe_snapshot: неизменяемый снимок рецепта на момент создания сессии
 *   (D1); recipe_id без жёсткого FK (D2 — рецепт после удаления остаётся
 *   восстанавливаемым, ссылка на удалённую карточку не запрещается);
 * - recipe_snapshot_ingredient: снимок состава (D1, реляционная копия
 *   recipe_ingredient; CHECK-набор идентичен 002);
 * - brew_void: событие отмены BREW_VOID (D1) — только новая строка,
 *   оригинальная сессия остаётся в истории (B-8).
 *
 * Целостность (B-4/B-10): каждая таблица защищена триггером
 * BEFORE DELETE RAISE(ABORT) — физическое удаление строк запрещено;
 * отмена выполняется записью BREW_VOID (триггер, как в 002, не действует
 * на UPDATE).
 *
 * UP-1 на уровне хранилища: integer-typeof для массы (total_dose,
 * dose_per_serving_g, quantity) и температуры (water_temp_c 0..100).
 *
 * Идемпотентность: CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT
 * EXISTS / CREATE TRIGGER IF NOT EXISTS; повторный прогон 003 после
 * user_version >= 3 не выполняется (MigrationRunner).
 */

import type { RawSqlExecutor } from '../types';
import type { Migration } from './runner';

/**
 * DDL создания срез-таблиц BrewSession: brew_session, recipe_snapshot,
 * recipe_snapshot_ingredient, brew_void + триггеры запрета физического
 * удаления + индексы. Применяется MigrationRunner'ом в транзакции
 * (BEGIN IMMEDIATE ... COMMIT); ошибки приводят к ROLLBACK.
 */
export const brewSessionMigration: Migration = {
  version: 3,

  async up(executor: RawSqlExecutor) {
    // 1. brew_session — сессия заваривания (B-1).
    // op_id UNIQUE — идемпотентность повторной доставки (B-12).
    // recipe_id FK -> recipe (RECIPE удалённый остаётся в истории: DELETE
    // запрещён триггером 002, RESTRICT — защита от случайного удаления).
    await executor.execAsync(
      'CREATE TABLE IF NOT EXISTS brew_session ('
        + 'id TEXT PRIMARY KEY NOT NULL,'
        + 'op_id TEXT NOT NULL,'
        + 'recipe_id TEXT NOT NULL,'
        + 'method_code TEXT NOT NULL,'
        + 'servings_count INTEGER NOT NULL,'
        + 'total_dose INTEGER NOT NULL,'
        + 'occurred_at TEXT NOT NULL,'
        + 'created_at TEXT NOT NULL,'
        + 'device_id TEXT NOT NULL,'
        + 'rating INTEGER,'
        + 'notes TEXT,'
        + 'photo_ref TEXT,'
        + 'actual_brew_time_s INTEGER,'
        + 'actual_yield_g INTEGER,'
        + 'FOREIGN KEY (recipe_id) REFERENCES recipe(id) ON DELETE RESTRICT ON UPDATE RESTRICT,'
        + 'CHECK (typeof(servings_count) = \'integer\' AND servings_count >= 1),'
        + 'CHECK (typeof(total_dose) = \'integer\' AND total_dose >= 1),'
        + 'CHECK (rating IS NULL'
        + ' OR (typeof(rating) = \'integer\' AND rating >= 1)),'
        + 'CHECK (actual_brew_time_s IS NULL'
        + ' OR (typeof(actual_brew_time_s) = \'integer\' AND actual_brew_time_s >= 1)),'
        + 'CHECK (actual_yield_g IS NULL'
        + ' OR (typeof(actual_yield_g) = \'integer\' AND actual_yield_g >= 1))'
        + ')',
    );
    await executor.execAsync(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_brew_session_op_id ON brew_session (op_id)',
    );

    // 2. recipe_snapshot — снимок рецепта на момент создания сессии (D1).
    // brew_session_id UNIQUE: снимок один на сессию. recipe_id БЕЗ FK (D2):
    // рецепт после удаления не запрещён, ссылка остаётся восстановимой.
    // Заморозка UP-1: dose_per_serving_g — целые граммы (>= 1);
    // water_temp_c — целые °C 0..100; опциональные поля NULL-разрешимы.
    await executor.execAsync(
      'CREATE TABLE IF NOT EXISTS recipe_snapshot ('
        + 'id TEXT PRIMARY KEY NOT NULL,'
        + 'brew_session_id TEXT NOT NULL,'
        + 'recipe_id TEXT NOT NULL,'
        + 'recipe_version INTEGER NOT NULL,'
        + 'name TEXT NOT NULL,'
        + 'method_code TEXT NOT NULL,'
        + 'method_display_name TEXT NOT NULL,'
        + 'dose_per_serving_g INTEGER NOT NULL,'
        + 'water_ml INTEGER,'
        + 'brew_time_s INTEGER,'
        + 'water_temp_c INTEGER,'
        + 'grind_size TEXT,'
        + 'method_params TEXT,'
        + 'description TEXT,'
        + 'notes TEXT,'
        + 'created_at TEXT NOT NULL,'
        + 'FOREIGN KEY (brew_session_id) REFERENCES brew_session(id) ON DELETE RESTRICT ON UPDATE RESTRICT,'
        + 'CHECK (typeof(recipe_version) = \'integer\' AND recipe_version >= 1),'
        + 'CHECK (typeof(dose_per_serving_g) = \'integer\' AND dose_per_serving_g >= 1),'
        + 'CHECK (water_ml IS NULL'
        + ' OR (typeof(water_ml) = \'integer\' AND water_ml >= 1)),'
        + 'CHECK (brew_time_s IS NULL'
        + ' OR (typeof(brew_time_s) = \'integer\' AND brew_time_s >= 1)),'
        + 'CHECK (water_temp_c IS NULL'
        + ' OR (typeof(water_temp_c) = \'integer\' AND water_temp_c BETWEEN 0 AND 100)),'
        + 'CHECK (grind_size IS NULL'
        + " OR grind_size IN ('FINE', 'MEDIUM_FINE', 'MEDIUM', 'MEDIUM_COARSE', 'COARSE'))"
        + ')',
    );
    await executor.execAsync(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_recipe_snapshot_brew_session_id'
        + ' ON recipe_snapshot (brew_session_id)',
    );
    await executor.execAsync(
      'CREATE INDEX IF NOT EXISTS idx_recipe_snapshot_recipe ON recipe_snapshot (recipe_id)',
    );

    // 3. recipe_snapshot_ingredient — снимок состава (D1, реляционная копия
    // recipe_ingredient). CHECK-набор идентичен recipe_ingredient (002),
    // включая целые граммы/мл (UP-1, RB-BS1) и правила по типам ингредиентов.
    await executor.execAsync(
      'CREATE TABLE IF NOT EXISTS recipe_snapshot_ingredient ('
        + 'snapshot_id TEXT NOT NULL,'
        + 'position INTEGER NOT NULL,'
        + 'ingredient_type TEXT NOT NULL,'
        + 'label TEXT,'
        + 'share_bps INTEGER,'
        + 'quantity INTEGER,'
        + 'unit TEXT,'
        + 'PRIMARY KEY (snapshot_id, position),'
        + 'FOREIGN KEY (snapshot_id) REFERENCES recipe_snapshot(id) ON DELETE RESTRICT ON UPDATE RESTRICT,'
        + "CHECK (ingredient_type IN ('COFFEE', 'MILK', 'OTHER')),"
        + "CHECK (unit IS NULL OR unit IN ('G', 'ML')),"
        + "CHECK (typeof(position) = 'integer' AND position >= 1),"
        + 'CHECK (share_bps IS NULL'
        + ' OR (typeof(share_bps) = \'integer\' AND share_bps BETWEEN 1 AND 10000)),'
        + 'CHECK (quantity IS NULL'
        + ' OR (typeof(quantity) = \'integer\' AND quantity >= 1)),'
        + 'CHECK (('
        + "ingredient_type = 'COFFEE'"
        + ' AND share_bps IS NOT NULL AND quantity IS NULL AND unit IS NULL'
        + ') OR ('
        + "ingredient_type IN ('MILK', 'OTHER')"
        + ' AND quantity IS NOT NULL AND unit IS NOT NULL AND share_bps IS NULL'
        + '))'
        + ')',
    );

    // 4. brew_void — событие отмены (BREW_VOID, D1).
    // brew_session_id UNIQUE — не более одного BREW_VOID на сессию (B-8).
    // correction_of — op_id отменяемой сессии (индекс для отчёта «отменено»).
    await executor.execAsync(
      'CREATE TABLE IF NOT EXISTS brew_void ('
        + 'op_id TEXT PRIMARY KEY NOT NULL,'
        + 'correction_of TEXT NOT NULL,'
        + 'brew_session_id TEXT NOT NULL,'
        + 'occurred_at TEXT NOT NULL,'
        + 'device_id TEXT NOT NULL,'
        + 'reason TEXT,'
        + 'FOREIGN KEY (brew_session_id) REFERENCES brew_session(id) ON DELETE RESTRICT ON UPDATE RESTRICT'
        + ')',
    );
    await executor.execAsync(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_brew_void_brew_session_id'
        + ' ON brew_void (brew_session_id)',
    );
    await executor.execAsync(
      'CREATE INDEX IF NOT EXISTS idx_brew_void_correction_of ON brew_void (correction_of)',
    );

    // 5. Индексы поиска (план §2): сессии по рецепту и по времени.
    await executor.execAsync(
      'CREATE INDEX IF NOT EXISTS idx_brew_session_recipe ON brew_session (recipe_id)',
    );
    await executor.execAsync(
      'CREATE INDEX IF NOT EXISTS idx_brew_session_occurred_at ON brew_session (occurred_at)',
    );

    // 6. Триггеры запрета физического удаления (B-4/B-10): история
    // неизменяема; отмена — только запись BREW_VOID. Как в 002, триггер
    // не действует на UPDATE.
    await executor.execAsync(
      'CREATE TRIGGER IF NOT EXISTS brew_session_no_physical_delete'
        + ' BEFORE DELETE ON brew_session'
        + ' BEGIN'
        + "   SELECT RAISE(ABORT, 'физическое удаление brew_session запрещено (B-4/B-10); используйте BREW_VOID');"
        + ' END',
    );
    await executor.execAsync(
      'CREATE TRIGGER IF NOT EXISTS recipe_snapshot_no_physical_delete'
        + ' BEFORE DELETE ON recipe_snapshot'
        + ' BEGIN'
        + "   SELECT RAISE(ABORT, 'физическое удаление recipe_snapshot запрещено (D1: снимок неизменяем)');"
        + ' END',
    );
    await executor.execAsync(
      'CREATE TRIGGER IF NOT EXISTS recipe_snapshot_ingredient_no_physical_delete'
        + ' BEFORE DELETE ON recipe_snapshot_ingredient'
        + ' BEGIN'
        + "   SELECT RAISE(ABORT, 'физическое удаление recipe_snapshot_ingredient запрещено (D1: снимок неизменяем)');"
        + ' END',
    );
    await executor.execAsync(
      'CREATE TRIGGER IF NOT EXISTS brew_void_no_physical_delete'
        + ' BEFORE DELETE ON brew_void'
        + ' BEGIN'
        + "   SELECT RAISE(ABORT, 'физическое удаление brew_void запрещено (B-8: отмена только новой строкой)');"
        + ' END',
    );
  },
};