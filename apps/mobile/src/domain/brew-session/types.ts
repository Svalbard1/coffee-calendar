/**
 * Типы домена BrewSession (RB-BS1, утверждён 2026-12-25,
 * docs/domain/BREW_SESSION_PROPOSAL.md, D1–D3; OWNER_DECISIONS RB-BS1;
 * UP-1: масса — целые граммы, температура — целые °C, без float).
 *
 * BrewSession — реальная сессия заваривания (B-1); RecipeSnapshot —
 * неизменяемый снимок рецепта на момент создания сессии (D1);
 * BrewVoid — событие отмены BREW_VOID (D1). Все текстовые поля —
 * произвольные Unicode-строки (R1); id — UUIDv7 (N-9).
 *
 * Типы неизменяемы (readonly); состав снимка переиспользует
 * RecipeIngredient (та же форма и те же CHECK-правила, миграция 003
 * копирует CHECK recipe_ingredient).
 */

import type { GrindSize, RecipeIngredient, RecipeMethodParams } from '../recipe/types';

/** Состав снимка — реляционная копия RecipeIngredient (D1). */
export type RecipeSnapshotIngredient = RecipeIngredient;

/**
 * Реальная сессия заваривания (B-1). Хранимая сущность: поля соответствуют
 * колонкам brew_session (миграция 003). `voided`/`void_occurred_at` —
 * производные (LEFT JOIN brew_void ON correction_of = op_id, B-7/B-8).
 */
export interface BrewSession {
  /** UUIDv7 сессии (N-9); id — первичный ключ BrewSession. */
  readonly id: string;
  /** UUIDv7 операции создания; UNIQUE, идемпотентность повторной доставки (B-12). */
  readonly op_id: string;
  /** UUID рецепта, по которому создана сессия (FK recipe, D2 — рецепт без жёсткого удаления). */
  readonly recipe_id: string;
  /** Метод из каталога; должен совпадать с method_code снимка (B-13). */
  readonly method_code: string;
  /** Количество порций, >= 1, целое. */
  readonly servings_count: number;
  /** Суммарная масса кофе (г): dose_per_serving_g × servings_count; замораживается на создании (N-13/B-3);
   *  может быть исправлена вручную (RB-BS1 N-13) — тогда отличается от произведения. */
  readonly total_dose: number;
  /** Дата-время фактического заваривания (UTC ISO-8601, B-11). */
  readonly occurred_at: string;
  /** Дата-время создания записи (UTC ISO-8601, B-11). */
  readonly created_at: string;
  /** UUID создающего устройства. */
  readonly device_id: string;
  /** Оценка, >= 1, целое; null — не оценена (RB-BS1 N-3). */
  readonly rating: number | null;
  /** Заметка пользователя; null — отсутствует (R1). */
  readonly notes: string | null;
  /** Ссылка на фото; null — отсутствует (R1). */
  readonly photo_ref: string | null;
  /** Фактическое время заваривания (сек), >= 1, целое; null — не зафиксировано. */
  readonly actual_brew_time_s: number | null;
  /** Фактический выход напитка (г), >= 1, целое; null — не зафиксирован (RB-BS1 N-2). */
  readonly actual_yield_g: number | null;
  /**
   * Замороженная себестоимость сессии в minor units (RD-B2, RB-FIN1): >= 0
   * либо null — не вычисляется (несколько валют, нет строк расхода, сессия
   * создана до RB-FIN1). Замораживается при создании (BrewSessionRepository
   * .create(), та же транзакция); отмена не пересчитывает. Валюта в
   * сессии не хранится — выводится из партий (purchase-факты immutable).
   */
  readonly calculated_cost: number | null;
}

/**
 * BrewSession в режиме чтения: хранимые поля + производное состояние
 * отмены (B-7/B-8). `voided` = существует brew_void с
 * correction_of = op_id; `void_occurred_at` = occurred_at этого BREW_VOID.
 */
export interface BrewSessionView extends BrewSession {
  /** Производная отмена: brew_void существует для этой сессии. */
  readonly voided: boolean;
  /** occurred_at события BREW_VOID, если сессия отменена; иначе null. */
  readonly void_occurred_at: string | null;
}

/**
 * Неизменяемый снимок рецепта на момент создания сессии (D1, RB-BS1 N-4).
 * Атрибуты копируются из Recipe; после создания снимок не изменяется.
 */
export interface RecipeSnapshot {
  /** UUIDv7 снимка (N-9); id — первичный ключ recipe_snapshot. */
  readonly id: string;
  /** UUIDv7 сессии, которой принадлежит снимок; UNIQUE (один снимок на сессию). */
  readonly brew_session_id: string;
  /** UUID рецепта-источника; без жёсткого FK (D2). */
  readonly recipe_id: string;
  /** Версия рецепта на момент снимка (recipe.version), >= 1. */
  readonly recipe_version: number;
  /** Копия Recipe.name (R1: произвольная строка). */
  readonly name: string;
  /** Копия Recipe.method_code (B-13: равен method_code сессии). */
  readonly method_code: string;
  /** Отображаемое имя метода из каталога на момент снимка (N-4). */
  readonly method_display_name: string;
  /** Копия Recipe.dose_per_serving_g; целые граммы >= 1 (UP-1). */
  readonly dose_per_serving_g: number;
  /** Копия Recipe.water_ml; null — отсутствует. */
  readonly water_ml: number | null;
  /** Копия Recipe.brew_time_s; null — отсутствует. */
  readonly brew_time_s: number | null;
  /** Копия Recipe.water_temp_c; целые °C 0..100; null — отсутствует (UP-1). */
  readonly water_temp_c: number | null;
  /** Копия Recipe.grind_size; null — отсутствует. */
  readonly grind_size: GrindSize | null;
  /** Копия Recipe.method_params (JSON-дескриптор); null — отсутствует. */
  readonly method_params: RecipeMethodParams | null;
  /** Копия Recipe.description; null — отсутствует (R1). */
  readonly description: string | null;
  /** Копия Recipe.notes; null — отсутствует (R1). */
  readonly notes: string | null;
  /** Дата-время создания снимка = created_at сессии (UTC ISO-8601, B-11). */
  readonly created_at: string;
  /** Копия состава рецепта (D1, реляционная копия recipe_ingredient). */
  ingredients: RecipeSnapshotIngredient[];
}

/**
 * Событие отмены BREW_VOID (D1): новая строка brew_void, оригинальная
 * сессия остаётся в истории (B-8). Физическое удаление запрещено (B-4/B-10).
 */
export interface BrewVoid {
  /** UUIDv7 события (N-9); PRIMARY KEY; новое, ≠ op_id сессии создания (B-7). */
  readonly op_id: string;
  /** op_id отменяемой сессии (индекс idx_brew_void_correction_of). */
  readonly correction_of: string;
  /** UUIDv7 сессии; UNIQUE — не более одного BREW_VOID на сессию (B-8). */
  readonly brew_session_id: string;
  /** Дата-время события (UTC ISO-8601, B-11). */
  readonly occurred_at: string;
  /** UUID устройства, создавшего событие. */
  readonly device_id: string;
  /** Причина отмены; null — отсутствует (R1). */
  readonly reason: string | null;
}

/**
 * Выбор партии кофе на COFFEE-компонент рецепта (RB-CONS1, Q3):
 * ingredient_position — позиция COFFEE-компонента в составе рецепта
 * (целое ≥ 1), lot_id — UUIDv7 партии. Репозиторий проверяет соответствие
 * компонентам рецепта и остаток партии (И-9/RD-B4).
 */
export interface LotAllocation {
  readonly ingredient_position: number;
  readonly lot_id: string;
}

/**
 * Входные данные создания сессии (без id/op_id/created_at — они
 * генерируются доменом из контекста; device_id — от вызывающего кода).
 */
export interface NewBrewSessionInput {
  /** UUID рецепта, по которому создаётся сессия (B-6: рецепт ACTIVE, не удалён). */
  readonly recipe_id: string;
  /** Количество порций, целое >= 1. */
  readonly servings_count: number;
  /** Дата-время заваривания (UTC ISO-8601, B-11). */
  readonly occurred_at: string;
  /** UUID устройства (B-11). */
  readonly device_id: string;
  /** Оценка, целое >= 1; опционально (RB-BS1 N-3). */
  readonly rating?: number | undefined;
  /** Заметка; опционально (R1). */
  readonly notes?: string | undefined;
  /** Ссылка на фото; опционально (R1). */
  readonly photo_ref?: string | undefined;
  /** Фактическое время заваривания (сек), целое >= 1; опционально. */
  readonly actual_brew_time_s?: number | undefined;
  /** Фактический выход напитка (г), целое >= 1; опционально (RB-BS1 N-2). */
  readonly actual_yield_g?: number | undefined;
  /**
   * Ручная исправленная суммарная масса (г), целое >= 1 (N-13/RB-BS1).
   * По умолчанию total_dose = dose_per_serving_g × servings_count (B-3);
   * явное значение перекрывает произведение и фиксируется как факт.
   */
  readonly total_dose?: number | undefined;
  /**
   * Идентификаторы оборудования, использованного при создании сессии
   * (RB-EQ3, EQ-3/§9.1 шаг 6): 0..N UUID активные Equipment. Пустой массив
   * или отсутствие — «без оборудования» (связь не создаётся). Валидность
   * (UUID-формат, отсутствие дублей) проверяет domain-валидация;
   * существование и активность equipment — repository-слой (EQ-6).
   * Связи создаются repository-транзакцией create() (Б-4 вариант A),
   * доменный createBrewSession их не создаёт.
   */
  readonly equipment_ids?: readonly string[] | undefined;
  /**
   * Ключ идемпотентности создания (Б-12): UUIDv7, задаётся вызывающим.
   * Повторная доставка той же операции с тем же op_id возвращает существующую
   * сессию, а не создаёт вторую (UNIQUE(op_id) — гарантия схемы). Если не задан,
   * репозиторий генерирует UUIDv7 сам.
   */
  readonly op_id?: string | undefined;
  /**
   * Выбор партии на каждый COFFEE-компонент рецепта (RB-CONS1, Q3; §1.4.2:
   * запись чашки без выбранной партии невозможна). ОБЯЗАТЕЛЬНО: рецепт
   * всегда имеет ≥ 1 COFFEE-компонент (Р-2/Р-3), каждый покрывается ровно
   * одной аллокацией. Структурная валидация (массив, целые позиции ≥ 1,
   * UUIDv7, отсутствие дублей позиций) — domain-валидация; соответствие
   * компонентам рецепта, существование/остаток партий — repository-слой.
   * Одинаковые партии объединяются в одну строку потребления с суммой долей.
   */
  readonly lot_allocations: readonly LotAllocation[];
  /**
   * Подтверждение перерасхода партии (RD-B4): true разрешает запись, даже
   * если требуемые граммы превышают остаток (итоговый остаток может стать
   * отрицательным — Q1=(a)). По умолчанию false: дефицит → ошибка
   * LOT_SHORTAGE_CONFIRMATION_REQUIRED с деталями для диалога подтверждения.
   */
  readonly confirm_overdraft?: boolean | undefined;
}

/** Контекст создания сессии: идентификаторы и время, генерируемые доменом. */
export interface BrewSessionCreationContext {
  /** UUIDv7 новой сессии (N-9). */
  readonly sessionId: string;
  /** UUIDv7 новой операции создания (N-9); UNIQUE (B-12). */
  readonly opId: string;
  /** UUIDv7 нового снимка (N-9). */
  readonly snapshotId: string;
  /** Текущее время (UTC ISO-8601) = created_at сессии и снимка (B-11). */
  readonly nowIso: string;
}

/** Результат создания сессии: сессия + её неизменяемый снимок (D1). */
export interface BrewSessionCreationResult {
  readonly session: BrewSession;
  readonly snapshot: RecipeSnapshot;
}

/**
 * Строка расхода кофе сессии (RB-CONS1, read-модель
 * listConsumptionBySession): партия, граммы, суммарная доля в bps.
 * Tombstone-партия видима (lot_deleted = true — бейдж «УДАЛЕНО»,
 * прецедент RB-EQ3 EQ-9): JOIN coffee_lot без фильтра deleted_at.
 */
export interface ConsumptionLinkView {
  readonly lot_id: string;
  readonly lot_name: string;
  readonly grams: number;
  readonly share_bps: number;
  readonly lot_deleted: boolean;
  /**
   * Валюта партии (ISO 4217) — производная валюта сессии для отображения
   * стоимости (RB-FIN1 Q2): purchase-факты immutable, валюта в brew_session
   * не хранится.
   */
  readonly lot_currency: string;
}

/** Входные данные события отмены BREW_VOID (op_id опционален — см. ниже). */
export interface NewBrewVoidInput {
  /** Дата-время события (UTC ISO-8601, B-11). */
  readonly occurred_at: string;
  /** UUID устройства (B-11). */
  readonly device_id: string;
  /** Причина отмены; опционально (R1). */
  readonly reason?: string | undefined;
  /**
   * Ключ идемпотентности аннулирования (Б-12): UUIDv7, задаётся вызывающим.
   * Повторная доставка возвращает существующий BrewVoid. Если не задан,
   * репозиторий генерирует UUIDv7 сам.
   */
  readonly op_id?: string | undefined;
}

/**
 * Контекст события отмены: новый op_id (≠ op_id сессии, B-7).
 * Время события берётся из input.occurred_at (офлайн-модель: дата-время
 * отмены фиксирует устройство, а не часы репозитория; B-11).
 */
export interface BrewVoidContext {
  /** UUIDv7 новой операции (N-9); обязан отличаться от op_id сессии. */
  readonly opId: string;
}