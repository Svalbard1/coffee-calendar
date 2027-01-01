/**
 * RB-FIN1: тесты доменного модуля cost.ts (RD-B2, Q1–Q2).
 *
 * Вся арифметика целочисленная (И-13/UP-1); граница half-up — ровно .5;
 * NULL-ветки defensive (Q2): несколько валют, ноль строк расхода,
 * landed_minor < 0, небезопасный промежуток. Числа ниже посчитаны вручную.
 */

import {
  calculateSessionCost,
  deriveSessionCurrency,
  formatMinorUnits,
  halfUpDivide,
  perServingCostMinor,
  type CostConsumptionRow,
  type LotCostFacts,
} from '../src/domain/brew-session/cost';

/** Партия по умолчанию: 1200.00 RUB за 500 g (minor units). */
function lot(overrides: Partial<LotCostFacts> = {}): LotCostFacts {
  return {
    purchase_weight_g: 500,
    purchase_price: 120_000,
    discount: 0,
    shipping: 0,
    currency: 'RUB',
    ...overrides,
  };
}

function row(grams: number, lotFacts: LotCostFacts = lot()): CostConsumptionRow {
  return { grams, lot: lotFacts };
}

describe('halfUpDivide: целочисленный half-up (Q1)', () => {
  it('ровно .5 округляется вверх (граница)', () => {
    expect(halfUpDivide(1, 2)).toBe(1); // 0.5 → 1
    expect(halfUpDivide(3, 2)).toBe(2); // 1.5 → 2
    expect(halfUpDivide(5, 2)).toBe(3); // 2.5 → 3
    expect(halfUpDivide(7, 2)).toBe(4); // 3.5 → 4
    expect(halfUpDivide(500_000, 1_000_000)).toBe(1); // граница micro → minor
    expect(halfUpDivide(1_500_000, 1_000_000)).toBe(2); // 1.5 → 2
  });

  it('ниже .5 — вниз, выше .5 — вверх', () => {
    expect(halfUpDivide(1, 3)).toBe(0); // 0.333… → 0
    expect(halfUpDivide(2, 3)).toBe(1); // 0.667… → 1
    expect(halfUpDivide(499_999, 1_000_000)).toBe(0);
    expect(halfUpDivide(0, 5)).toBe(0);
  });

  it('defensive: небезопасный промежуток / неположительный знаменатель → null', () => {
    expect(halfUpDivide(Number.MAX_SAFE_INTEGER, 2)).toBeNull(); // 2·num вне диапазона
    expect(halfUpDivide(1, 0)).toBeNull();
    expect(halfUpDivide(-1, 2)).toBeNull();
    expect(halfUpDivide(1.5, 2)).toBeNull(); // не integer
  });
});

describe('deriveSessionCurrency: производная валюта сессии (Q2)', () => {
  it('ровно одна валюта → она же, OK', () => {
    expect(deriveSessionCurrency(['RUB'])).toEqual({ currency: 'RUB', reason: 'OK' });
    expect(deriveSessionCurrency(['RUB', 'RUB'])).toEqual({ currency: 'RUB', reason: 'OK' });
  });

  it('несколько валют → null, MIXED_CURRENCY', () => {
    expect(deriveSessionCurrency(['RUB', 'USD'])).toEqual({
      currency: null,
      reason: 'MIXED_CURRENCY',
    });
  });

  it('ноль строк → null, NO_CONSUMPTION', () => {
    expect(deriveSessionCurrency([])).toEqual({ currency: null, reason: 'NO_CONSUMPTION' });
  });
});

describe('calculateSessionCost: purchase-факты партий (Q1)', () => {
  it('одновалютная сессия: 1200.00 RUB / 500 g, 2×18 g → 8640 minor', () => {
    // cpg = 120 000 × 10^6 / 500 = 240 000 000 micro/g;
    // 36 g × 240 000 000 = 8 640 000 000 micro → floor((…+500 000)/10^6) = 8640.
    expect(calculateSessionCost([row(18), row(18)])).toEqual({
      calculatedCostMinor: 8640,
      currency: 'RUB',
      reason: 'OK',
    });
  });

  it('мультистрочная суммировка по разным партиям одной валюты', () => {
    // Партия A: 1200.00/500 g → 240 000 000 micro/g; 18 g → 4 320 000 000.
    // Партия B: 600.00/1000 g → 60 000 000 micro/g; 18 g → 1 080 000 000.
    // Итого 5 400 000 000 micro → 5400 minor (54.00).
    expect(
      calculateSessionCost([row(18), row(18, lot({ purchase_price: 60_000, purchase_weight_g: 1000 }))]),
    ).toEqual({ calculatedCostMinor: 5400, currency: 'RUB', reason: 'OK' });
  });

  it('landed = price − discount + shipping', () => {
    // 1000 − 100 + 50 = 950 minor за 950 g → 1 000 000 micro/g → 1 g = 1 minor.
    expect(
      calculateSessionCost([row(1, lot({ purchase_price: 1000, discount: 100, shipping: 50, purchase_weight_g: 950 }))]),
    ).toEqual({ calculatedCostMinor: 1, currency: 'RUB', reason: 'OK' });
  });

  it('граница half-up cost_per_gram_micro: 1 minor / 128 g = 7812.5 → 7813', () => {
    // cpg half-up(7812.5) = 7813; 64 g × 7813 = 500 032 micro →
    // floor((500 032 + 500 000)/10^6) = 1. У отсечения к целому (7812) вышло бы 0.
    expect(
      calculateSessionCost([row(64, lot({ purchase_price: 1, purchase_weight_g: 128 }))]),
    ).toEqual({ calculatedCostMinor: 1, currency: 'RUB', reason: 'OK' });
  });

  it('округление micro → minor на границе 500 000', () => {
    // cpg = 150 × 10^6 / 100 = 1 500 000 micro/g; 1 g → 1.5 minor → 2.
    expect(
      calculateSessionCost([row(1, lot({ purchase_price: 150, purchase_weight_g: 100 }))]),
    ).toEqual({ calculatedCostMinor: 2, currency: 'RUB', reason: 'OK' });
    // cpg = 499 999 × 10^6 / 10^6 = 499 999; 1 g → 0.499999 → 0.
    expect(
      calculateSessionCost([row(1, lot({ purchase_price: 499_999, purchase_weight_g: 1_000_000 }))]),
    ).toEqual({ calculatedCostMinor: 0, currency: 'RUB', reason: 'OK' });
    // cpg = 500 000; 1 g → ровно 0.5 → 1.
    expect(
      calculateSessionCost([row(1, lot({ purchase_price: 500_000, purchase_weight_g: 1_000_000 }))]),
    ).toEqual({ calculatedCostMinor: 1, currency: 'RUB', reason: 'OK' });
  });
});

describe('calculateSessionCost: NULL-ветки (Q2, defensive)', () => {
  it('смешанные валюты → null, MIXED_CURRENCY', () => {
    expect(calculateSessionCost([row(18), row(18, lot({ currency: 'USD' }))])).toEqual({
      calculatedCostMinor: null,
      currency: null,
      reason: 'MIXED_CURRENCY',
    });
  });

  it('пустой расход → null, NO_CONSUMPTION', () => {
    expect(calculateSessionCost([])).toEqual({
      calculatedCostMinor: null,
      currency: null,
      reason: 'NO_CONSUMPTION',
    });
  });

  it('landed_minor < 0 → null, NEGATIVE_LANDED (валюта при этом определена)', () => {
    expect(
      calculateSessionCost([row(10, lot({ purchase_price: 1000, discount: 2000 }))]),
    ).toEqual({ calculatedCostMinor: null, currency: 'RUB', reason: 'NEGATIVE_LANDED' });
  });

  it('небезопасный промежуток → null, UNSAFE_INTEGER', () => {
    // landed × 10^6 вне Number.isSafeInteger.
    expect(
      calculateSessionCost([row(1, lot({ purchase_price: Number.MAX_SAFE_INTEGER }))]),
    ).toEqual({ calculatedCostMinor: null, currency: 'RUB', reason: 'UNSAFE_INTEGER' });
    // weight <= 0.
    expect(
      calculateSessionCost([row(1, lot({ purchase_weight_g: 0 }))]).reason,
    ).toBe('UNSAFE_INTEGER');
    // grams <= 0.
    expect(calculateSessionCost([row(0)]).reason).toBe('UNSAFE_INTEGER');
  });
});

describe('perServingCostMinor / formatMinorUnits (UI-конвенции)', () => {
  it('на порцию: half-up от деления на число порций', () => {
    expect(perServingCostMinor(8640, 2)).toBe(4320);
    expect(perServingCostMinor(125, 2)).toBe(63); // 62.5 → 63 (граница .5)
    expect(perServingCostMinor(12_345, 2)).toBe(6173); // 6172.5 → 6173
    expect(perServingCostMinor(100, 3)).toBe(33); // 33.33 → 33
  });

  it('null-вход и некорректное число порций → null', () => {
    expect(perServingCostMinor(null, 2)).toBeNull();
    expect(perServingCostMinor(100, 0)).toBeNull();
    expect(perServingCostMinor(-5, 2)).toBeNull();
  });

  it('formatMinorUnits: конвенция `${trunc/100},${pad2(%100)}`', () => {
    expect(formatMinorUnits(123_456)).toBe('1234,56');
    expect(formatMinorUnits(5)).toBe('0,05');
    expect(formatMinorUnits(1)).toBe('0,01');
    expect(formatMinorUnits(0)).toBe('0,00');
    expect(formatMinorUnits(100)).toBe('1,00');
    expect(formatMinorUnits(-1050)).toBe('-10,50');
  });
});