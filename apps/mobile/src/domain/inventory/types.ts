/**
 * Доменные типы среза Inventory (RB-INV1, утверждён владельцем
 * 2026-12-26; план /tmp/coffee-calendar-stage-inventory-inv1.md §4).
 *
 * Источник истины: docs/domain/DOMAIN_MODEL.md §1 (статус DRAFT, D.16):
 * CoffeeLot (§1.3.1, класс A), InventoryMovement (§1.3.2, класс B,
 * append-only), виды движений (§1.4), остаток = SUM (§1.6.1, И-1).
 *
 * Денежные поля партии — целые minor units + ISO 4217, float запрещён
 * (И-13, N-12); производные landed_cost / cost_per_gram_micro в срез не
 * включаются (Q2а, RD-B2 открыта). Вес — целые граммы (UP-1).
 */

/**
 * Виды движений журнала (§1.4). MOVEMENT_CONSUMPTION (списание при чашке)
 * — RB-CONS1: создаётся только атомарно с BrewSession (И-3), знак < 0,
 * brew_session_id обязателен; RD-B4 → D-3 закрыты решением владельца
 * 2027-01-01 (Q1–Q4 = вариант (a)).
 */
export type InventoryMovementType =
  | 'MOVEMENT_PURCHASE'
  | 'MOVEMENT_ADJUSTMENT'
  | 'MOVEMENT_VOID'
  | 'MOVEMENT_CONSUMPTION';

/**
 * Партия кофе (класс A, §1.3.1). Purchase-факты immutable (N-12/И-13):
 * purchase_weight_g, purchase_price, discount, shipping, currency,
 * purchased_at; изменяемы name (+ version/updated_at при любой мутации,
 * + deleted_at при tombstone). deleted_at = NULL — партия активна;
 * непустое deleted_at — tombstone (И-7): журнал движений переживает
 * tombstone партии.
 */
export interface CoffeeLot {
  /** UUIDv7, задаётся клиентом (N-9). */
  readonly id: string;
  /** Название партии. */
  readonly name: string;
  /** Вес при покупке, целые граммы > 0 (UP-1). */
  readonly purchase_weight_g: number;
  /** Цена покупки, целые minor units >= 0 (И-13, N-12). */
  readonly purchase_price: number;
  /** Скидка, целые minor units >= 0 (И-13). */
  readonly discount: number;
  /** Доставка, целые minor units >= 0 (И-13). */
  readonly shipping: number;
  /** Валюта, ISO 4217 (3 заглавные латинские буквы; P-5 — status quo). */
  readonly currency: string;
  /** Дата покупки, UTC ISO 8601 (И-14). */
  readonly purchased_at: string;
  /** Монотонный счётчик версий >= 1 (класс A). */
  readonly version: number;
  /** Время последней мутации, UTC ISO 8601 (И-14). */
  readonly updated_at: string;
  /** Tombstone: NULL — активна; иначе UTC ISO 8601 удаления (И-7). */
  readonly deleted_at: string | null;
}

/**
 * Движение кофе (класс B, append-only, §1.3.2). Только INSERT;
 * исправление ошибки — новое движение с correction_of (§1.8), исходное
 * движение не меняется (И-4/И-6).
 */
export interface InventoryMovement {
  /** UUIDv7 — идемпотентный ключ операции (И-10, Б-12). */
  readonly op_id: string;
  /** Партия, которой принадлежит движение (И-2, UUIDv7). */
  readonly lot_id: string;
  /** Вид движения (§1.4). */
  readonly type: InventoryMovementType;
  /**
   * Знаковое количество, целые граммы ≠ 0 (UP-1): приход > 0,
   * корректировка ±, списание < 0 (RB-CONS1), компенсация — знак
   * обратен исходному движению.
   */
  readonly quantity_grams: number;
  /** Время события, UTC ISO 8601 (И-14). */
  readonly occurred_at: string;
  /**
   * Сессия заваривания (UUIDv7 | null). MOVEMENT_CONSUMPTION: всегда
   * непустой UUIDv7 (RB-CONS1); прочие виды движений среза Inventory —
   * NULL (колонка — заготовка схемы 004, FK подключён миграцией 007).
   */
  readonly brew_session_id: string | null;
  /** op_id исходного движения (UUIDv7 | null); обязателен для MOVEMENT_VOID. */
  readonly correction_of: string | null;
  /** Идентификатор устройства, UUID (B-11: формат версии не ограничен). */
  readonly device_id: string;
  /** Примечание; обязательно для MOVEMENT_ADJUSTMENT (§1.4.3). */
  readonly note: string | null;
}

/**
 * Вход создания партии: id/version/updated_at/deleted_at задаёт
 * repository-слой через контекст создания (UUIDv7 + время).
 * discount/shipping по умолчанию 0.
 */
export interface NewCoffeeLotInput {
  readonly name: string;
  readonly purchase_weight_g: number;
  readonly purchase_price: number;
  readonly discount?: number | undefined;
  readonly shipping?: number | undefined;
  readonly currency: string;
  readonly purchased_at: string;
}

/** Контекст создания партии: идентификатор и время задаёт repository. */
export interface CoffeeLotCreationContext {
  readonly lotId: string;
  readonly nowIso: string;
}

/**
 * Вход обновления партии: изменяется только name (purchase-факты
 * immutable, N-12/И-13); version/updated_at увеличивает repository-слой.
 */
export interface CoffeeLotUpdateInput {
  readonly name: string;
}

/** Контекст мутации партии (update/tombstone): время задаёт repository. */
export interface CoffeeLotMutationContext {
  readonly nowIso: string;
}

/**
 * Вход записи движения. op_id — ключ идемпотентности (И-10/Б-12):
 * повторная доставка с тем же op_id не создаёт второе движение; если не
 * задан, repository-слой генерирует UUIDv7. brew_session_id и
 * correction_of вызывающим не задаются: correction_of заполняет
 * voidInventoryMovement; MOVEMENT_CONSUMPTION пишется напрямую
 * BrewSessionRepository (RB-CONS1), не через этот вход.
 */
export interface NewInventoryMovementInput {
  readonly lot_id: string;
  readonly type: InventoryMovementType;
  readonly quantity_grams: number;
  readonly occurred_at: string;
  readonly device_id: string;
  readonly note?: string | undefined;
  readonly op_id?: string | undefined;
}

/** Контекст записи движения: разрешённый op_id (заданный или сгенерированный). */
export interface InventoryMovementContext {
  readonly opId: string;
}

/**
 * Вход компенсирующего движения (MOVEMENT_VOID). correction_of —
 * первый аргумент repository-метода voidMovement (op_id исходного
 * движения); знак quantity_grams обязан быть обратен знаку исходного
 * движения (§1.4.4, проверяется доменным слоем).
 */
export interface NewInventoryVoidInput {
  readonly quantity_grams: number;
  readonly occurred_at: string;
  readonly device_id: string;
  readonly note?: string | undefined;
  readonly op_id?: string | undefined;
}

/** Контекст компенсации: новый op_id события (обязан отличаться от исходного). */
export interface InventoryVoidContext {
  readonly opId: string;
}