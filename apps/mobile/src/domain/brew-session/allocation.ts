/**
 * Распределение общей дозы между COFFEE-компонентами рецепта и
 * слияние выбранных партий в строки потребления (RB-CONS1, Q3 владельца
 * 2027-01-01). Чистые функции без IO.
 *
 * Алгоритм — метод наибольших остатков (largest remainder), ТОЛЬКО
 * целочисленная арифметика (UP-1/И-13: без float):
 * - num_i = total_dose × share_bps (целое произведение);
 * - base_i = (num_i − (num_i % 10000)) / 10000 (целочисленное деление
 *   без Math.floor — бриф §6: «используй (num_i - (num_i % 10000)) / 10000»);
 * - r_i = num_i % 10000 (остаток = дробная часть × 10000);
 * - remainder = total_dose − Σ base_i (0..n−1, т.к. Σ share_bps = 10000);
 * - первым `remainder` компонентам по убыванию r_i (+1 г), tie → меньший
 *   position первым.
 * Гарантия И-12: Σ grams_i = total_dose.
 *
 * Слияние по партии: строки с одинаковым lot_id объединяются в одну
 * (grams = Σ группы, share_bps = Σ долей группы) — одна строка в
 * brew_log_coffee_consumption и одно движение MOVEMENT_CONSUMPTION на
 * партию (UNIQUE(brew_session_id, lot_id), Q2/Q3).
 */

/** COFFEE-компонент рецепта для распределения (позиция + доля в bps). */
export interface AllocationComponent {
  readonly position: number;
  readonly share_bps: number;
}

/** Результат распределения дозы: граммы на компонент (целые, ≥ 0). */
export interface AllocatedGrams {
  readonly position: number;
  readonly grams: number;
}

/** Строка потребления после слияния по партии (RB-CONS1, Q2/Q3). */
export interface LotConsumptionRow {
  readonly lot_id: string;
  readonly grams: number;
  readonly share_bps: number;
}

/** Элемент слияния: компонент + выбранная партия + allocated-граммы. */
export interface AllocationWithLot {
  readonly position: number;
  readonly lot_id: string;
  readonly share_bps: number;
  readonly grams: number;
}

const BPS_TOTAL = 10000;

/**
 * Распределяет total_dose (целые граммы) по COFFEE-компонентам методом
 * наибольших остатков. Компоненты должны быть непусты и иметь уникальные
 * позиции (гарантии domain-валидации и Б-2 рецепта: Σ share_bps = 10000).
 */
export function allocateDose(
  totalDose: number,
  components: readonly AllocationComponent[],
): readonly AllocatedGrams[] {
  if (components.length === 0) {
    if (totalDose === 0) {
      return [];
    }
    // Недостижимо через repository-путь: рецепт всегда имеет ≥ 1
    // COFFEE-компонент (Р-2/Р-3). Страховка от регрессии.
    throw new Error(
      `allocateDose: пустой список COFFEE-компонентов при total_dose=${totalDose}`,
    );
  }

  const parts = components.map((component) => {
    const num = totalDose * component.share_bps;
    const base = (num - (num % BPS_TOTAL)) / BPS_TOTAL;
    const remainder = num % BPS_TOTAL;
    return { position: component.position, base, remainder };
  });

  let remainderTotal = totalDose;
  for (const part of parts) {
    remainderTotal -= part.base;
  }

  // Убывание остатка; tie → меньший position первым (детерминизм).
  const order = [...parts].sort((a, b) => {
    if (b.remainder !== a.remainder) {
      return b.remainder - a.remainder;
    }
    return a.position - b.position;
  });

  const extra = new Set<(typeof parts)[number]>();
  for (let i = 0; i < remainderTotal; i += 1) {
    extra.add(order[i]);
  }

  return parts.map((part) => ({
    position: part.position,
    grams: part.base + (extra.has(part) ? 1 : 0),
  }));
}

/**
 * Сливает аллокации по партии: grams = Σ группы, share_bps = Σ долей
 * группы. Порядок строк — порядок первого появления партии (детерминизм).
 */
export function mergeByLot(
  rows: readonly AllocationWithLot[],
): readonly LotConsumptionRow[] {
  const groups = new Map<string, { grams: number; shareBps: number }>();
  for (const row of rows) {
    const existing = groups.get(row.lot_id);
    if (existing === undefined) {
      groups.set(row.lot_id, { grams: row.grams, shareBps: row.share_bps });
    } else {
      existing.grams += row.grams;
      existing.shareBps += row.share_bps;
    }
  }
  return [...groups.entries()].map(([lotId, aggregate]) => ({
    lot_id: lotId,
    grams: aggregate.grams,
    share_bps: aggregate.shareBps,
  }));
}