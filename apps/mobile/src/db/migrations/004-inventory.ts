/**
 * Миграция 004 «Слой данных Inventory» (RB-INV1, утверждён владельцем
 * 2026-12-26; план /tmp/coffee-calendar-stage-inventory-inv1.md §§3.1–3.3;
 * docs/domain/DOMAIN_MODEL.md §1 Inventory, статус DRAFT — D.16).
 *
 * Таблицы (план §3):
 * - coffee_lot: партия кофе (класс A) — purchase-факты immutable
 *   (N-12, И-13: деньги — целые minor units + ISO 4217, float запрещён);
 *   физическое удаление запрещено триггером, только tombstone
 *   deleted_at (И-7): журнал движений переживает tombstone партии.
 *   Изменяемые через repository-слой: name (+ version/updated_at при
 *   любой мутации, + deleted_at при tombstone); триггер на UPDATE не
 *   создаётся (план §3.1: «триггер не действует на UPDATE, как в
 *   002/003») — неизменяемость purchase-полей обеспечена API-поверхностью
 *   domain/repository-слоя (updateLot принимает только name).
 * - inventory_movement: движение кофе (класс B, append-only) — только
 *   INSERT; физическое удаление запрещено триггером (И-4/И-6);
 *   исправление ошибки — новое компенсирующее движение MOVEMENT_VOID с
 *   correction_of (§1.8). UPDATE-триггер не создаётся (план §3.2:
 *   «триггер не действует на UPDATE») — append-only обеспечен
 *   API-поверхностью repository-слоя (единственная мутация журнала —
 *   INSERT; обновление/удаление движения не предоставлены).
 *
 * Остаток партии (И-1) НЕ хранится: вычисляется как SUM знаковых
 * quantity_grams всех движений партии; журнал — единственный источник
 * истины (§1.2 п.1–2, §1.6.1).
 *
 * Ограниченный срез RB-INV1 (решения владельца Q1а–Q4а, 2026-12-26):
 * - MOVEMENT_CONSUMPTION не вводится (RD-B4 → D-3, вне среза);
 * - stock_conflict / negative_balance / блокировки (И-8/И-9 → D-3) не
 *   вводятся: отрицательный остаток — факт журнала, возвращается как есть;
 * - landed_cost / cost_per_gram_micro не вводятся (Q2а: производные
 *   денежные поля вне среза);
 * - колонка brew_session_id добавлена сразу (NULL в срезе) — схема
 *   готова к RD-B4 без новой миграции (Q4а); FK на brew_session не
 *   добавляется до подключения BrewSession-расхода (план §3.2).
 *
 * CHECK-набор (план §§3.1–3.2, критерии приёмки §7.3): целые граммы
 * (UP-1: purchase_weight_g > 0, quantity_grams <> 0, typeof integer),
 * деньги — целые minor units (И-13: purchase_price/discount/shipping >= 0),
 * version >= 1, тип × знак движения (MOVEMENT_PURCHASE → quantity > 0),
 * enum типов среза. note/correction_of/brew_session_id-правила (§1.4)
 * проверяются доменным слоем (план §§3.2, 4: «проверяется на уровне
 * модели»).
 *
 * Идемпотентность (И-10, Б-12): op_id — PRIMARY KEY; повторная
 * обработка того же op_id не создаёт второго движения. Отдельный
 * UNIQUE-индекс на op_id не создаётся: PK уже обеспечивает уникальность
 * (отклонение от плана §3.2 зафиксировано в отчёте этапа).
 *
 * Целостность: CREATE TABLE/INDEX/TRIGGER IF NOT EXISTS; повторный
 * прогон 004 после user_version >= 4 не выполняется (MigrationRunner);
 * DDL применяется в транзакции runner'а (BEGIN IMMEDIATE ... COMMIT).
 */

import type { RawSqlExecutor } from '../types';
import type { Migration } from './runner';

/**
 * DDL создания срез-таблиц Inventory: coffee_lot, inventory_movement +
 * индексы + триггеры запрета физического удаления. Применяется
 * MigrationRunner'ом в транзакции; ошибки приводят к ROLLBACK без
 * изменения user_version.
 */
export const inventoryMigration: Migration = {
  version: 4,

  async up(executor: RawSqlExecutor) {
    // 1. coffee_lot — партия кофе (класс A, план §3.1).
    // purchase_weight_g — целые граммы > 0 (UP-1); purchase_price/
    // discount/shipping — целые minor units >= 0 (И-13, N-12: стоимость
    // покупки хранится только на партии); currency — ISO 4217 (формат
    // проверяется доменным слоем); version >= 1 (монотонный счётчик,
    // класс A); deleted_at — tombstone (NULL = партия активна, И-7).
    await executor.execAsync(
      'CREATE TABLE IF NOT EXISTS coffee_lot ('
        + 'id TEXT PRIMARY KEY NOT NULL,'
        + 'name TEXT NOT NULL,'
        + 'purchase_weight_g INTEGER NOT NULL,'
        + 'purchase_price INTEGER NOT NULL,'
        + 'discount INTEGER NOT NULL,'
        + 'shipping INTEGER NOT NULL,'
        + 'currency TEXT NOT NULL,'
        + 'purchased_at TEXT NOT NULL,'
        + 'version INTEGER NOT NULL,'
        + 'updated_at TEXT NOT NULL,'
        + 'deleted_at TEXT,'
        + 'CHECK (typeof(purchase_weight_g) = \'integer\' AND purchase_weight_g > 0),'
        + 'CHECK (typeof(purchase_price) = \'integer\' AND purchase_price >= 0),'
        + 'CHECK (typeof(discount) = \'integer\' AND discount >= 0),'
        + 'CHECK (typeof(shipping) = \'integer\' AND shipping >= 0),'
        + 'CHECK (typeof(version) = \'integer\' AND version >= 1)'
        + ')',
    );

    // 2. inventory_movement — движение кофе (класс B, append-only,
    // план §3.2). op_id PK — идемпотентный ключ операции (И-10, Б-12).
    // lot_id FK → coffee_lot (И-2: движение без партии невозможно;
    // DELETE партии запрещён триггером, RESTRICT — защита от
    // случайного удаления). brew_session_id — заготовка под RD-B4 (Q4а),
    // в срезе всегда NULL. Знак × тип (§1.4): MOVEMENT_PURCHASE →
    // quantity_grams > 0 (CHECK на уровне схемы); note для
    // MOVEMENT_ADJUSTMENT и correction_of для MOVEMENT_VOID проверяются
    // доменным слоем.
    await executor.execAsync(
      'CREATE TABLE IF NOT EXISTS inventory_movement ('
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
        + "CHECK (type IN ('MOVEMENT_PURCHASE', 'MOVEMENT_ADJUSTMENT', 'MOVEMENT_VOID')),"
        + 'CHECK (typeof(quantity_grams) = \'integer\' AND quantity_grams <> 0),'
        + "CHECK (type <> 'MOVEMENT_PURCHASE' OR quantity_grams > 0)"
        + ')',
    );

    // 3. Индексы (план §3.2): движения по партии (остаток = SUM по
    // lot_id, И-1) и по correction_of (цепочки компенсаций, §1.8).
    // Уникальность op_id обеспечивает PRIMARY KEY — отдельный
    // UNIQUE-индекс не требуется (см. заголовок файла).
    await executor.execAsync(
      'CREATE INDEX IF NOT EXISTS idx_inventory_movement_lot ON inventory_movement (lot_id)',
    );
    await executor.execAsync(
      'CREATE INDEX IF NOT EXISTS idx_inventory_movement_correction_of'
        + ' ON inventory_movement (correction_of)',
    );

    // 4. Триггеры запрета физического удаления (план §§3.1–3.2,
    // критерии приёмки §7.3; образец — 002/003). coffee_lot: только
    // tombstone deleted_at (И-7/P-3); inventory_movement: append-only
    // (И-4/И-6) — исправление ошибки только новым MOVEMENT_VOID.
    await executor.execAsync(
      'CREATE TRIGGER IF NOT EXISTS coffee_lot_no_physical_delete'
        + ' BEFORE DELETE ON coffee_lot'
        + ' BEGIN'
        + "   SELECT RAISE(ABORT, 'физическое удаление coffee_lot запрещено (И-7/P-3); используйте tombstone deleted_at');"
        + ' END',
    );
    await executor.execAsync(
      'CREATE TRIGGER IF NOT EXISTS inventory_movement_no_physical_delete'
        + ' BEFORE DELETE ON inventory_movement'
        + ' BEGIN'
        + "   SELECT RAISE(ABORT, 'удаление inventory_movement запрещено (И-4/И-6): append-only журнал; исправление — MOVEMENT_VOID с correction_of');"
        + ' END',
    );
  },
};