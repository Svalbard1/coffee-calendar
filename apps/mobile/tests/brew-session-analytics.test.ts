/**
 * RB-FIN2: юнит-тесты чистого доменного модуля аналитики (агрегация строк +
 * каталог пресетов периода + cutoff от часов устройства).
 *
 * Репозиторный запрос SELECT_SESSION_ANALYTICS_SQL проверяется на реальном
 * SQLite — tests/brew-session-repository.test.ts; действия стора
 * loadAnalytics — tests/brew-session-store.test.ts.
 *
 * Покрытие (§9.7 брифа): пустой период; все сессии без стоимости; смешанные
 * валюты (блоки раздельно); VOIDED исключается из всех показателей включая
 * чашки; half-up среднего (случаи .5); нулевой расход (calculated_cost = 0);
 * defensive-ветки safe-integer.
 */
import {
  aggregateBrewSessionAnalytics,
  analyticsCutoffIso,
  ANALYTICS_PRESETS,
  type AnalyticsPreset,
  type BrewSessionAnalyticsRow,
} from '../src/domain/brew-session/analytics';

/** Базовая строка периода для переопределений (значения по умолчанию). */
function row(overrides: Partial<BrewSessionAnalyticsRow> = {}): BrewSessionAnalyticsRow {
  return {
    occurred_at: '2026-12-25T10:00:00.000Z',
    servings_count: 2,
    calculated_cost: 1000,
    voided: false,
    currency: 'RUB',
    ...overrides,
  };
}

/** Литерал пресета (типизация без ссылок на каталог). */
function preset(id: AnalyticsPreset['id'], days: number | null, months: number | null): AnalyticsPreset {
  return { id, days, months, label: id };
}

describe('aggregateBrewSessionAnalytics — пустой период', () => {
  it('ноль сессий, ноль чашек, пустые блоки валют', () => {
    expect(aggregateBrewSessionAnalytics([])).toEqual({
      sessionCount: 0,
      totalServings: 0,
      currencyBlocks: [],
      sessionsWithoutCost: 0,
    });
  });
});

describe('aggregateBrewSessionAnalytics — одна валюта', () => {
  it('сумма, число сессий со стоимостью и среднее по валюте', () => {
    const aggregate = aggregateBrewSessionAnalytics([
      row({ calculated_cost: 1000, servings_count: 2 }),
      row({ calculated_cost: 2000, servings_count: 3 }),
    ]);
    expect(aggregate.sessionCount).toBe(2);
    expect(aggregate.totalServings).toBe(5);
    expect(aggregate.sessionsWithoutCost).toBe(0);
    expect(aggregate.currencyBlocks).toEqual([
      { currency: 'RUB', totalMinor: 3000, sessionCount: 2, averageMinor: 1500 },
    ]);
  });
});

describe('aggregateBrewSessionAnalytics — исключение VOIDED (Q1=(a))', () => {
  it('отменённая сессия не участвует ни в одном показателе, включая чашки', () => {
    const aggregate = aggregateBrewSessionAnalytics([
      row({ calculated_cost: 1000, servings_count: 2 }),
      row({ calculated_cost: 5000, servings_count: 3, voided: true }),
      row({ calculated_cost: null, currency: null, servings_count: 4, voided: true }),
    ]);
    expect(aggregate.sessionCount).toBe(1);
    expect(aggregate.totalServings).toBe(2);
    expect(aggregate.sessionsWithoutCost).toBe(0);
    expect(aggregate.currencyBlocks).toEqual([
      { currency: 'RUB', totalMinor: 1000, sessionCount: 1, averageMinor: 1000 },
    ]);
  });

  it('все сессии отменены — период пуст', () => {
    const aggregate = aggregateBrewSessionAnalytics([row({ voided: true }), row({ voided: true })]);
    expect(aggregate).toEqual({
      sessionCount: 0,
      totalServings: 0,
      currencyBlocks: [],
      sessionsWithoutCost: 0,
    });
  });
});

describe('aggregateBrewSessionAnalytics — сессии без стоимости', () => {
  it('calculated_cost NULL и неопределённая валюта — в счётчике sessionsWithoutCost', () => {
    const aggregate = aggregateBrewSessionAnalytics([
      row({ calculated_cost: 1000 }),
      row({ calculated_cost: null, servings_count: 1 }),
      row({ calculated_cost: null, currency: null, servings_count: 3 }),
      row({ calculated_cost: 1000, currency: null, servings_count: 1 }),
    ]);
    expect(aggregate.sessionCount).toBe(4);
    expect(aggregate.totalServings).toBe(2 + 1 + 3 + 1);
    expect(aggregate.sessionsWithoutCost).toBe(3);
    expect(aggregate.currencyBlocks).toEqual([
      { currency: 'RUB', totalMinor: 1000, sessionCount: 1, averageMinor: 1000 },
    ]);
  });

  it('все сессии без стоимости — блоки валют пусты', () => {
    const aggregate = aggregateBrewSessionAnalytics([
      row({ calculated_cost: null }),
      row({ calculated_cost: null, currency: null }),
    ]);
    expect(aggregate.sessionCount).toBe(2);
    expect(aggregate.sessionsWithoutCost).toBe(2);
    expect(aggregate.currencyBlocks).toEqual([]);
  });
});

describe('aggregateBrewSessionAnalytics — смешанные валюты (Q3=(a))', () => {
  it('блоки раздельны по валютам, отсортированы по коду', () => {
    const aggregate = aggregateBrewSessionAnalytics([
      row({ currency: 'USD', calculated_cost: 500 }),
      row({ currency: 'RUB', calculated_cost: 1000 }),
      row({ currency: 'RUB', calculated_cost: 2000 }),
      row({ currency: 'EUR', calculated_cost: 300 }),
    ]);
    expect(aggregate.sessionCount).toBe(4);
    expect(aggregate.currencyBlocks.map((block) => block.currency)).toEqual(['EUR', 'RUB', 'USD']);
    expect(aggregate.currencyBlocks[1]).toEqual({
      currency: 'RUB',
      totalMinor: 3000,
      sessionCount: 2,
      averageMinor: 1500,
    });
    expect(aggregate.sessionsWithoutCost).toBe(0);
  });
});

describe('aggregateBrewSessionAnalytics — среднее (half-up)', () => {
  it('1.5 округляется вверх до 2 (half-up, не усечение)', () => {
    const aggregate = aggregateBrewSessionAnalytics([
      row({ calculated_cost: 1 }),
      row({ calculated_cost: 2 }),
    ]);
    expect(aggregate.currencyBlocks[0].totalMinor).toBe(3);
    expect(aggregate.currencyBlocks[0].averageMinor).toBe(2);
  });

  it('50.5 округляется вверх до 51', () => {
    const aggregate = aggregateBrewSessionAnalytics([
      row({ calculated_cost: 101 }),
      row({ calculated_cost: 0 }),
    ]);
    expect(aggregate.currencyBlocks[0].totalMinor).toBe(101);
    expect(aggregate.currencyBlocks[0].averageMinor).toBe(51);
  });

  it('0.5 округляется вверх до 1', () => {
    const aggregate = aggregateBrewSessionAnalytics([
      row({ calculated_cost: 1 }),
      row({ calculated_cost: 0 }),
    ]);
    expect(aggregate.currencyBlocks[0].totalMinor).toBe(1);
    expect(aggregate.currencyBlocks[0].averageMinor).toBe(1);
  });
});

describe('aggregateBrewSessionAnalytics — нулевой расход', () => {
  it('calculated_cost = 0 атрибутируется блоку валюты (среднее 0)', () => {
    const aggregate = aggregateBrewSessionAnalytics([
      row({ calculated_cost: 0 }),
      row({ calculated_cost: 0 }),
    ]);
    expect(aggregate.sessionsWithoutCost).toBe(0);
    expect(aggregate.currencyBlocks).toEqual([
      { currency: 'RUB', totalMinor: 0, sessionCount: 2, averageMinor: 0 },
    ]);
  });
});

describe('aggregateBrewSessionAnalytics — defensive-ветки (Number.isSafeInteger)', () => {
  it('структурно некорректные числа строки не атрибутируются блоку валюты', () => {
    const aggregate = aggregateBrewSessionAnalytics([
      row({ calculated_cost: Number.MAX_SAFE_INTEGER + 1 }), // unsafe integer
      row({ calculated_cost: -5 }), // отрицательное (схема CHECK исключает)
      row({ servings_count: -1 }), // отрицательное: в чашки не добавляется
    ]);
    expect(aggregate.sessionCount).toBe(3);
    expect(aggregate.totalServings).toBe(4); // -1 пропущено
    expect(aggregate.sessionsWithoutCost).toBe(2);
    // Третья строка имеет валидную стоимость (дефолт хелпера 1000) →
    // атрибутирована RUB; unsafe и отрицательная стоимости не атрибутированы.
    expect(aggregate.currencyBlocks).toEqual([
      { currency: 'RUB', totalMinor: 1000, sessionCount: 1, averageMinor: 1000 },
    ]);
  });

  it('сумма блока вне safe-диапазона — totalMinor/averageMinor null', () => {
    const aggregate = aggregateBrewSessionAnalytics([
      row({ calculated_cost: Number.MAX_SAFE_INTEGER }),
      row({ calculated_cost: 1 }),
    ]);
    expect(aggregate.sessionCount).toBe(2);
    expect(aggregate.currencyBlocks[0].sessionCount).toBe(2);
    expect(aggregate.currencyBlocks[0].totalMinor).toBeNull();
    expect(aggregate.currencyBlocks[0].averageMinor).toBeNull();
  });
});

describe('ANALYTICS_PRESETS — каталог пресетов (Q2=(a))', () => {
  it('четыре фиксированных пресета в порядке 30d/90d/12m/all', () => {
    expect(ANALYTICS_PRESETS.map((item) => item.id)).toEqual(['30d', '90d', '12m', 'all']);
    expect(ANALYTICS_PRESETS.map((item) => item.label)).toEqual([
      '30 дней',
      '90 дней',
      '12 месяцев',
      'Всё время',
    ]);
    expect(ANALYTICS_PRESETS.map((item) => item.days)).toEqual([30, 90, null, null]);
    expect(ANALYTICS_PRESETS.map((item) => item.months)).toEqual([null, null, 12, null]);
  });
});

describe('analyticsCutoffIso — cutoff периода от часов устройства', () => {
  const nowMs = Date.parse('2026-12-25T10:00:00.000Z');

  it('30 дней: now минус 30*24 часа (UTC ISO-8601)', () => {
    expect(analyticsCutoffIso(preset('30d', 30, null), nowMs)).toBe('2026-11-25T10:00:00.000Z');
  });

  it('90 дней: now минус 90*24 часа', () => {
    expect(analyticsCutoffIso(preset('90d', 90, null), nowMs)).toBe('2026-09-26T10:00:00.000Z');
  });

  it('12 месяцев: now минус 12 месяцев (тот же день и время)', () => {
    expect(analyticsCutoffIso(preset('12m', null, 12), nowMs)).toBe('2025-12-25T10:00:00.000Z');
  });

  it('12 месяцев: закатление в коротком месяце (29.02.2024 → 01.03.2023)', () => {
    const leapMs = Date.parse('2024-02-29T10:00:00.000Z');
    expect(analyticsCutoffIso(preset('12m', null, 12), leapMs)).toBe('2023-03-01T10:00:00.000Z');
  });

  it('всё время: cutoff null (ветка SQL без фильтра)', () => {
    expect(analyticsCutoffIso(preset('all', null, null), nowMs)).toBeNull();
  });

  it('каталог: каждый пресет даёт валидный cutoff или null', () => {
    for (const item of ANALYTICS_PRESETS) {
      const cutoff = analyticsCutoffIso(item, nowMs);
      if (item.id === 'all') {
        expect(cutoff).toBeNull();
      } else {
        expect(typeof cutoff).toBe('string');
        expect(Date.parse(cutoff as string)).toBeLessThan(nowMs);
      }
    }
  });
});