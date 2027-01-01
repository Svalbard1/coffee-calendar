/**
 * Миграция 007 «BrewLogCoffeeConsumption» (RB-CONS1; решения владельца
 * 2027-01-01, Q1–Q4 = вариант (a); бриф /tmp/coffee-calendar-rb-cons-brief.md
 * §§4a–4c). Класс B (append-only), образец — 004-inventory и
 * 006-brew-session-equipment.
 *
 * Часть 4a — rebuild inventory_movement (расширенный CHECK + новый FK):
 * CHECK type IN ('MOVEMENT_PURCHASE','MOVEMENT_ADJUSTMENT','MOVEMENT_VOID')
 * миграции 004 не содержит MOVEMENT_CONSUMPTION, а FK
 * brew_session_id → brew_session был заготовкой RD-B4 (D-3) и отсутствовал;
 * SQLite не позволяет изменить CHECK или добавить FK без пересоздания
 * таблицы, поэтому rebuild — единственный путь. Переносимы ВСЕ колонки
 * и порядок 004 (op_id, lot_id, type, quantity_grams, occurred_at,
 * brew_session_id, correction_of, device_id, note), плюс:
 * - расширенный enum типов с MOVEMENT_CONSUMPTION;
 * - правило знака CONSUMPTION: quantity_grams < 0 (списание);
 * - сохранены существующие CHECK (integer <> 0; PURCHASE > 0);
 * - новый FK brew_session_id → brew_session(id) RESTRICT/RESTRICT
 *   (NULL допустим — FK не проверяется для NULL: движения журнала
 *   Inventory без сессии остаются валидными);
 * - сохранён существующий FK lot_id → coffee_lot.
 *
 * PRAGMA foreign_keys / транзакционный режим (п.7 брифа): runner
 * (db/migrations/runner.ts) применяет DDL внутри транзакции
 * (BEGIN IMMEDIATE ... COMMIT/ROLLBACK) и сам PRAGMA foreign_keys не
 * включает — им управляет слой соединения (search_files 'foreign_keys'
 * по src/db: вне runner'а). Rebuild-паттерн безопасен и при включённом
 * FK: RENAME TO inventory_movement переименовывает таблицу, а другие
 * таблицы ссылаются на имя inventory_movement (не на rebuild-имя),
 * поэтому legacy_alter_table не требуется и не используется.
 *
 * После INSERT...SELECT: DROP TABLE inventory_movement (автоматически
 * удаляет его индексы и триггеры), RENAME, пересоздание индексов
 * idx_inventory_movement_lot / idx_inventory_movement_correction_of и
 * триггера inventory_movement_no_physical_delete (текст RAISE —
 * дословно как в 004).
 *
 * Часть 4b — brew_log_coffee_consumption: запись расхода на пару
 * (сессия, партия), Q2 владельца: id UUIDv7; brew_session_id/lot_id
 * FK ×2 RESTRICT; UNIQUE(brew_session_id, lot_id) — одна строка на
 * пару; grams integer > 0; share_bps integer 1..10000; created_at и
 * device_id обязательны; append-only DELETE-триггер RAISE(ABORT).
 * Строки пишутся BrewSessionRepository.create() в той же транзакции,
 * что и сессия (Б-4); зеркальные возвраты при отмене — MOVEMENT_VOID
 * в журнале inventory_movement (correction_of = op_id списания).
 */
import type { RawSqlExecutor } from '../types';
import type { Migration } from './runner';

export const brewLogCoffeeConsumptionMigration: Migration = {
  version: 7,

  async up(executor: RawSqlExecutor) {
    // 4a.1 — rebuild-таблица: колонки и порядок 004 + расширенный enum
    // + правило знака CONSUMPTION + новый FK brew_session_id.
    await executor.execAsync(
      'CREATE TABLE inventory_movement_rebuild ('
      + 'op_id TEXT PRIMARY KEY NOT NULL,'
      + 'lot_id TEXT NOT NULL,'
      + 'type TEXT NOT NULL,'
      + 'quantity_grams INTEGER NOT NULL,'
      + 'occurred_at TEXT NOT NULL,'
      + 'brew_session_id TEXT,'
      + 'correction_of TEXT,'
      + 'device_id TEXT NOT NULL,'
      + 'note TEXT,'
      + 'FOREIGN KEY (lot_id) REFERENCES coffee_lot(id) ON DELETE RESTRICT ON UPDATE RESTRICT,'
      + 'FOREIGN KEY (brew_session_id) REFERENCES brew_session(id) ON DELETE RESTRICT ON UPDATE RESTRICT,'
      + "CHECK (type IN ('MOVEMENT_PURCHASE', 'MOVEMENT_ADJUSTMENT', 'MOVEMENT_VOID', 'MOVEMENT_CONSUMPTION')),"
      + "CHECK (typeof(quantity_grams) = 'integer' AND quantity_grams <> 0),"
      + "CHECK (type <> 'MOVEMENT_PURCHASE' OR quantity_grams > 0),"
      + "CHECK (type <> 'MOVEMENT_CONSUMPTION' OR quantity_grams < 0)"
      + ')',
    );

    // 4a.2 — перенос всех существующих движений дословно (9 колонок 004).
    await executor.execAsync(
      'INSERT INTO inventory_movement_rebuild'
      + ' SELECT op_id, lot_id, type, quantity_grams, occurred_at, brew_session_id,'
      + ' correction_of, device_id, note FROM inventory_movement',
    );

    // 4a.3/4a.4 — DROP снимает старую таблицу вместе с индексами и
    // триггерами; RENAME возвращает каноническое имя.
    await executor.execAsync('DROP TABLE inventory_movement');
    await executor.execAsync('ALTER TABLE inventory_movement_rebuild RENAME TO inventory_movement');

    // 4a.5 — индексы как в 004.
    await executor.execAsync(
      'CREATE INDEX IF NOT EXISTS idx_inventory_movement_lot ON inventory_movement (lot_id)',
    );
    await executor.execAsync(
      'CREATE INDEX IF NOT EXISTS idx_inventory_movement_correction_of'
      + ' ON inventory_movement (correction_of)',
    );

    // 4a.6 — append-only триггер: текст RAISE дословно как в 004.
    await executor.execAsync(
      'CREATE TRIGGER IF NOT EXISTS inventory_movement_no_physical_delete'
      + ' BEFORE DELETE ON inventory_movement'
      + ' BEGIN'
      + "   SELECT RAISE(ABORT, 'удаление inventory_movement запрещено (И-4/И-6): append-only журнал; исправление — MOVEMENT_VOID с correction_of');"
      + ' END',
    );

    // 4b — brew_log_coffee_consumption (Q2: полные локальные конвенции).
    await executor.execAsync(
      'CREATE TABLE IF NOT EXISTS brew_log_coffee_consumption ('
      + 'id TEXT PRIMARY KEY NOT NULL,'
      + 'brew_session_id TEXT NOT NULL,'
      + 'lot_id TEXT NOT NULL,'
      + 'grams INTEGER NOT NULL,'
      + 'share_bps INTEGER NOT NULL,'
      + 'created_at TEXT NOT NULL,'
      + 'device_id TEXT NOT NULL,'
      + 'FOREIGN KEY (brew_session_id) REFERENCES brew_session(id) ON DELETE RESTRICT ON UPDATE RESTRICT,'
      + 'FOREIGN KEY (lot_id) REFERENCES coffee_lot(id) ON DELETE RESTRICT ON UPDATE RESTRICT,'
      + 'UNIQUE (brew_session_id, lot_id),'
      + "CHECK (typeof(grams) = 'integer' AND grams > 0),"
      + "CHECK (typeof(share_bps) = 'integer' AND share_bps >= 1 AND share_bps <= 10000)"
      + ')',
    );
    await executor.execAsync(
      'CREATE INDEX IF NOT EXISTS idx_brew_log_cc_lot ON brew_log_coffee_consumption (lot_id)',
    );
    await executor.execAsync(
      'CREATE TRIGGER IF NOT EXISTS brew_log_coffee_consumption_no_physical_delete'
      + ' BEFORE DELETE ON brew_log_coffee_consumption'
      + ' BEGIN'
      + "   SELECT RAISE(ABORT, 'удаление brew_log_coffee_consumption запрещено (append-only, RB-CONS1); возврат расхода фиксируется MOVEMENT_VOID в журнале inventory_movement');"
      + ' END',
    );
  },
};