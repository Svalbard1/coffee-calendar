/**
 * RB-FIN1 (RD-B2): себестоимость сессии приготовления из purchase-фактов
 * партий (решения владельца 2027-01-02, Q1–Q4 = вариант (a)).
 *
 * Чистый модуль: без side effects и без импортов из repositories; только
 * целочисленная арифметика (И-13/UP-1, float в расчётах не участвует).
 *
 * Формула (Q1=(a)):
 * - landed_minor = purchase_price − discount + shipping (целые minor units);
 * - cost_per_gram_micro = half-up(landed_minor × 1 000 000 /
 *   purchase_weight_g);
 * - micro = Σ grams_i × cost_per_gram_micro_i по строкам расхода сессии
 *   (brew_log_coffee_consumption);
 * - calculated_cost (minor units) = half-up(micro → minor) =
 *   floor((micro + 500 000) / 1 000 000).
 *
 * Half-up для неотрицательных значений: floor((2·num + den) / (2·den));
 * каждое промежуточное значение проверяется Number.isSafeInteger —
 * небезопасный промежуток → NULL (defensive-ветка, Q2).
 *
 * Заморозка (RD-B2): calculateSessionCost вызывается BrewSessionRepository
 * .create() в той же транзакции, что и вставка сессии и строк расхода;
 * после создания calculated_cost не пересчитывается (никаких UPDATE).
 */

/** Micro-units в одной мажорной единице (масштаб micro → minor). */
const MICRO_PER_MAJOR = 1_000_000;

/**
 * Purchase-факты партии, необходимые для расчёта стоимости (структуральная
 * часть CoffeeLot; репозиторий передаёт строку coffee_lot, форма создания —
 * полный CoffeeLot).
 */
export interface LotCostFacts {
  readonly purchase_weight_g: number;
  readonly purchase_price: number;
  readonly discount: number;
  readonly shipping: number;
  readonly currency: string;
}

/** Строка расхода сессии для расчёта: граммы × purchase-факты партии. */
export interface CostConsumptionRow {
  readonly grams: number;
  readonly lot: LotCostFacts;
}

/** Причина, по которой calculated_cost не вычисляется (Q2, NULL-ветки). */
export type SessionCostReason =
  /** Нет строк расхода у сессии. */
  | 'NO_CONSUMPTION'
  /** Несколько валют среди партий сессии. */
  | 'MIXED_CURRENCY'
  /** landed_minor < 0 (defensive: discount больше цены покупки). */
  | 'NEGATIVE_LANDED'
  /** Промежуточное значение вне диапазона Number.isSafeInteger. */
  | 'UNSAFE_INTEGER'
  /** Успешный расчёт. */
  | 'OK';

/** Результат расчёта стоимости сессии (Q1/Q2). */
export interface SessionCostResult {
  /** Общая стоимость в minor units; null — не вычисляется (см. reason). */
  readonly calculatedCostMinor: number | null;
  /** Валюта сессии (единая среди партий); null — не определена. */
  readonly currency: string | null;
  readonly reason: SessionCostReason;
}

/** Производная валюта сессии из валют партий (Q2). */
export interface SessionCurrencyDerivation {
  readonly currency: string | null;
  readonly reason: SessionCostReason;
}

/**
 * Производная валюта сессии (Q2): ровно одна валюта среди строк расхода →
 * эта валюта; несколько валют → null (MIXED_CURRENCY); ноль строк → null
 * (NO_CONSUMPTION). Общая точка для расчёта стоимости и для стора
 * (производная валюта в состоянии детали) — правило не дублируется.
 */
export function deriveSessionCurrency(
  currencies: readonly string[],
): SessionCurrencyDerivation {
  if (currencies.length === 0) {
    return { currency: null, reason: 'NO_CONSUMPTION' };
  }
  if (new Set(currencies).size !== 1) {
    return { currency: null, reason: 'MIXED_CURRENCY' };
  }
  return { currency: currencies[0], reason: 'OK' };
}

/**
 * Целочисленный half-up округления num/den (num ≥ 0, den > 0, safe integer):
 * floor((2·num + den) / (2·den)). Null, если любое промежуточное значение
 * вне диапазона Number.isSafeInteger (defensive-ветка, Q2).
 */
export function halfUpDivide(num: number, den: number): number | null {
  if (
    !Number.isSafeInteger(num)
    || !Number.isSafeInteger(den)
    || num < 0
    || den <= 0
  ) {
    return null;
  }
  const numerator = 2 * num + den;
  const denominator = 2 * den;
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator)) {
    return null;
  }
  return Math.floor(numerator / denominator);
}

/**
 * Purchase-факты партии → стоимость за грамм в micro-units (Q1).
 * Null-ветки: landed_minor < 0 → NEGATIVE_LANDED; небезопасный промежуток
 * (поля, weight, произведение landed × 1 000 000, half-up) → UNSAFE_INTEGER.
 */
function lotCostPerGramMicro(
  lot: LotCostFacts,
): { readonly ok: true; readonly costPerGramMicro: number }
  | { readonly ok: false; readonly reason: SessionCostReason } {
  const { purchase_price: price, discount, shipping } = lot;
  if (
    !Number.isSafeInteger(price)
    || !Number.isSafeInteger(discount)
    || !Number.isSafeInteger(shipping)
  ) {
    return { ok: false, reason: 'UNSAFE_INTEGER' };
  }
  const landed = price - discount + shipping;
  if (!Number.isSafeInteger(landed)) {
    return { ok: false, reason: 'UNSAFE_INTEGER' };
  }
  if (landed < 0) {
    return { ok: false, reason: 'NEGATIVE_LANDED' };
  }
  const weight = lot.purchase_weight_g;
  if (!Number.isSafeInteger(weight) || weight <= 0) {
    return { ok: false, reason: 'UNSAFE_INTEGER' };
  }
  const numerator = landed * MICRO_PER_MAJOR;
  if (!Number.isSafeInteger(numerator)) {
    return { ok: false, reason: 'UNSAFE_INTEGER' };
  }
  const costPerGramMicro = halfUpDivide(numerator, weight);
  if (costPerGramMicro === null) {
    return { ok: false, reason: 'UNSAFE_INTEGER' };
  }
  return { ok: true, costPerGramMicro };
}

/**
 * Стоимость сессии (Q1/Q2): Σ grams_i × cost_per_gram_micro_i по строкам
 * расхода, затем half-up micro → minor. NULL-ветки: ноль строк расхода,
 * несколько валют, landed_minor < 0, небезопасный промежуток. Блокировка
 * создания сессии не вводится — результат интерпретирует вызывающий слой.
 */
export function calculateSessionCost(
  rows: readonly CostConsumptionRow[],
): SessionCostResult {
  const currencyDerivation = deriveSessionCurrency(
    rows.map((row) => row.lot.currency),
  );
  if (currencyDerivation.reason !== 'OK') {
    return {
      calculatedCostMinor: null,
      currency: null,
      reason: currencyDerivation.reason,
    };
  }
  const currency = currencyDerivation.currency;
  let micro = 0;
  for (const row of rows) {
    if (!Number.isSafeInteger(row.grams) || row.grams <= 0) {
      return { calculatedCostMinor: null, currency, reason: 'UNSAFE_INTEGER' };
    }
    const lotCost = lotCostPerGramMicro(row.lot);
    if (!lotCost.ok) {
      return { calculatedCostMinor: null, currency, reason: lotCost.reason };
    }
    const contribution = row.grams * lotCost.costPerGramMicro;
    if (!Number.isSafeInteger(contribution)) {
      return { calculatedCostMinor: null, currency, reason: 'UNSAFE_INTEGER' };
    }
    micro += contribution;
    if (!Number.isSafeInteger(micro)) {
      return { calculatedCostMinor: null, currency, reason: 'UNSAFE_INTEGER' };
    }
  }
  const calculatedCostMinor = halfUpDivide(micro, MICRO_PER_MAJOR);
  if (calculatedCostMinor === null) {
    return { calculatedCostMinor: null, currency, reason: 'UNSAFE_INTEGER' };
  }
  return { calculatedCostMinor, currency, reason: 'OK' };
}

/**
 * Стоимость на порцию в minor units (RB-FIN1, UI): half-up(calculated_cost
 * / servings_count). Null — стоимость не вычислена или вход некорректен.
 */
export function perServingCostMinor(
  calculatedCostMinor: number | null,
  servingsCount: number,
): number | null {
  if (calculatedCostMinor === null) {
    return null;
  }
  return halfUpDivide(calculatedCostMinor, servingsCount);
}

/**
 * Отображение minor units в мажорную единицу (конвенция И-13, только
 * экран): `${trunc(abs / 100)},${pad2(abs % 100)}` — та же конвенция, что
 * formatMoney в inventory/[id].tsx. Целочисленная арифметика, без float.
 */
export function formatMinorUnits(minorUnits: number): string {
  const sign = minorUnits < 0 ? '-' : '';
  const abs = Math.abs(minorUnits);
  const major = Math.trunc(abs / 100);
  const fraction = String(abs % 100).padStart(2, '0');
  return `${sign}${major},${fraction}`;
}