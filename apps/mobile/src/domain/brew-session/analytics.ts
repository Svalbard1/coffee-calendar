/**
 * RB-FIN2: read-only аналитика себестоимости BrewSession за период
 * (решения владельца 2027-01-02, Q1–Q4 = вариант (a)).
 *
 * Чистый модуль: без side effects, без импортов из repositories, без чтения
 * часов — фильтр периода выполняется в SQL (repository.analyticsRows), а
 * cutoff считается аналитикой пресетов (analyticsCutoffIso) от внедрённого
 * момента. Вся арифметика целочисленная (И-13/UP-1): суммы и среднее в
 * minor units, среднее — half-up через halfUpDivide (cost.ts).
 *
 * Агрегаты за период (Q1=(a), Q3=(a)):
 * - sessionCount — число сессий без отменённых;
 * - currencyBlocks — раздельные блоки по валютам (конвертация не вводится,
 *   блоки сортируются по коду валюты — детерминированный порядок);
 * - sessionsWithoutCost — счётчик сессий без стоимости (calculated_cost
 *   IS NULL: смешанные валюты, нулевой расход, defensive-ветки RB-FIN1);
 * - totalServings — Σ servings_count всех не отменённых сессий периода
 *   (включая сессии без стоимости).
 *
 * Отменённые сессии (voided = true) исключаются из всех показателей,
 * включая чашки. Repository исключает их на уровне SQL (NOT EXISTS
 * brew_void); флаг в строке — defensive-дубль: домен не полагается на
 * фильтр вызывающего слоя и исключает voided-строки сам.
 *
 * Defensive-ветки (Number.isSafeInteger, конвенция cost.ts): накопленные
 * суммы вне диапазона безопасных целых помечаются null (totalMinor /
 * averageMinor) и не участвуют в расчёте среднего; структурно некорректные
 * числа строки (не safe integer, отрицательные) в блок валюты не
 * атрибутируются — недостижимо при CHECK-ограничениях схемы.
 */
import { halfUpDivide } from './cost';

/** Идентификатор пресета периода (Q2=(a): фиксированные пресеты). */
export type AnalyticsPresetId = '30d' | '90d' | '12m' | 'all';

/** Пресет периода: метка для UI и правило cutoff. */
export interface AnalyticsPreset {
  readonly id: AnalyticsPresetId;
  /** Метка чипа («30 дней», «90 дней», «12 месяцев», «Всё время»). */
  readonly label: string;
  /** Глубина в сутках (86 400 000 мс/сутки); null — не днейный пресет. */
  readonly days: number | null;
  /** Глубина в календарных месяцах (только '12m'); null — не месячный. */
  readonly months: number | null;
}

/** Каталог пресетов периода (Q2=(a); порядок — порядок чипов на экране). */
export const ANALYTICS_PRESETS: readonly AnalyticsPreset[] = [
  { id: '30d', label: '30 дней', days: 30, months: null },
  { id: '90d', label: '90 дней', days: 90, months: null },
  { id: '12m', label: '12 месяцев', days: null, months: 12 },
  { id: 'all', label: 'Всё время', days: null, months: null },
];

/** Сутки в миллисекундах (целое; cutoff — целочисленная арифметика). */
const MS_PER_DAY = 86_400_000;

/**
 * Cutoff периода для фильтра `occurred_at >= cutoff` (UTC ISO-8601,
 * лексикографическое сравнение корректно при фиксированном формате
 * toISOString()). Днейные пресеты — вычитание суток; '12m' — календарных
 * 12 месяцев (setUTCMonth, перенос на более короткий месяц — дата-клампинг
 * JS Date); 'all' — null (ветка SQL без фильтра). Момент передаётся
 * вызывающим слоем в epoch-мс (injected clock: стор — Date.now(), домен
 * часы не читает).
 */
export function analyticsCutoffIso(preset: AnalyticsPreset, nowMs: number): string | null {
  if (preset.days !== null) {
    return new Date(nowMs - preset.days * MS_PER_DAY).toISOString();
  }
  if (preset.months !== null) {
    const cutoff = new Date(nowMs);
    cutoff.setUTCMonth(cutoff.getUTCMonth() - preset.months);
    return cutoff.toISOString();
  }
  return null;
}

/** Строка read-модели аналитики (repository.analyticsRows). */
export interface BrewSessionAnalyticsRow {
  /** occurred_at сессии (UTC ISO-8601); период уже отфильтрован в SQL. */
  readonly occurred_at: string;
  /** Количество порций, целое >= 1 (CHECK brew_session, миграция 003). */
  readonly servings_count: number;
  /** Замороженная себестоимость, minor units; null — не вычисляется (RB-FIN1). */
  readonly calculated_cost: number | null;
  /**
   * Производная отмена (defensive-дубль SQL-фильтра NOT EXISTS brew_void):
   * repository исключает отменённые сессии на уровне SQL и передаёт false;
   * домен исключает voided-строки сам, не полагаясь на вызывающий слой.
   */
  readonly voided: boolean;
  /**
   * Производная валюта сессии (RB-FIN1 Q2): ровно одна валюта среди партий
   * строк расхода; null — не определена (ноль строк расхода или несколько
   * валют — сессия попадает в счётчик «без стоимости»).
   */
  readonly currency: string | null;
}

/** Блок валюты (Q3=(a)): отдельный на каждую валюту, конвертация не вводится. */
export interface CurrencyCostBlock {
  readonly currency: string;
  /** Суммарная стоимость, minor units; null — сумма вне safe-integer (defensive). */
  readonly totalMinor: number | null;
  /** Число сессий со стоимостью в этой валюте. */
  readonly sessionCount: number;
  /** Среднее на сессию, minor units, half-up; null — арифметика вне safe-integer. */
  readonly averageMinor: number | null;
}

/** Агрегат аналитики за период (Q1=(a)). */
export interface BrewSessionAnalytics {
  /** Число сессий без отменённых. */
  readonly sessionCount: number;
  /** Чашки: Σ servings_count всех не отменённых сессий (включая без стоимости). */
  readonly totalServings: number;
  /** Блоки по валютам, отсортированные по коду валюты (детерминированный порядок). */
  readonly currencyBlocks: readonly CurrencyCostBlock[];
  /** Сессий без стоимости: calculated_cost IS NULL либо валюта не определена. */
  readonly sessionsWithoutCost: number;
}

/** Накопитель одного блока валюты (мутация внутри агрегации). */
interface CurrencyAccumulator {
  totalMinor: number;
  sessionCount: number;
}

/**
 * Агрегация строк периода (Q1=(a)). Отменённые сессии исключаются из всех
 * показателей, включая чашки. Сессии с calculated_cost IS NULL или с
 * неопределённой валютой (ноль/несколько валют) попадают в счётчик
 * sessionsWithoutCost и не атрибутируются ни одному блоку валюты;
 * структурно некорректные числа (вне Number.isSafeInteger, отрицательные)
 * — defensive-ветка: в блок валюты не атрибутируются, в сумму чашек не
 * включаются (недостижимо при CHECK-ограничениях схемы).
 *
 * Среднее на сессию — half-up на целой арифметике: halfUpDivide(total,
 * count) = floor((2·total + count) / (2·count)) при count > 0; блок
 * существует только при count >= 1. Сумма блока вне safe-integer диапазона
 * → totalMinor/averageMinor null (конвенция UNSAFE_INTEGER, cost.ts).
 */
export function aggregateBrewSessionAnalytics(
  rows: readonly BrewSessionAnalyticsRow[],
): BrewSessionAnalytics {
  let sessionCount = 0;
  let totalServings = 0;
  let sessionsWithoutCost = 0;
  const blocks = new Map<string, CurrencyAccumulator>();

  for (const row of rows) {
    if (row.voided) {
      continue;
    }
    sessionCount += 1;
    if (
      Number.isSafeInteger(row.servings_count)
      && row.servings_count >= 0
      && Number.isSafeInteger(totalServings + row.servings_count)
    ) {
      totalServings += row.servings_count;
    }
    const cost = row.calculated_cost;
    if (
      cost === null
      || row.currency === null
      || !Number.isSafeInteger(cost)
      || cost < 0
    ) {
      // NULL-ветка стоимости (RB-FIN1 Q2) или неопределённая валюта:
      // сессия учтена в sessionCount/чашках, но не атрибутирована валюте.
      sessionsWithoutCost += 1;
      continue;
    }
    const accumulator = blocks.get(row.currency);
    if (accumulator === undefined) {
      blocks.set(row.currency, { totalMinor: cost, sessionCount: 1 });
    } else {
      accumulator.totalMinor += cost;
      accumulator.sessionCount += 1;
    }
  }

  const currencyBlocks: CurrencyCostBlock[] = [...blocks.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([currency, accumulator]) => {
      const totalMinor = Number.isSafeInteger(accumulator.totalMinor)
        ? accumulator.totalMinor
        : null;
      return {
        currency,
        totalMinor,
        sessionCount: accumulator.sessionCount,
        averageMinor:
          totalMinor === null ? null : halfUpDivide(totalMinor, accumulator.sessionCount),
      };
    });

  return { sessionCount, totalServings, currencyBlocks, sessionsWithoutCost };
}