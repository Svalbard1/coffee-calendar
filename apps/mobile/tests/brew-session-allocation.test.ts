/**
 * Unit-тесты распределения RB-CONS1 (Q3 владельца 2027-01-01):
 * детерминизм метода наибольших остатков, гарантия И-12 (Σ = total_dose),
 * tie-break по position, слияние по партии. Чистые функции — без БД.
 */
import { allocateDose, mergeByLot } from '../src/domain/brew-session/allocation';
import type { AllocationComponent } from '../src/domain/brew-session/allocation';

describe('allocateDose (метод наибольших остатков, целая арифметика)', () => {
  it('один компонент — вся доза ему', () => {
    expect(allocateDose(36, [{ position: 1, share_bps: 10000 }])).toEqual([
      { position: 1, grams: 36 },
    ]);
  });

  it('dose=25, shares 3000/7000 → 8/17 (остатки равны, tie → меньший position)', () => {
    // 25×3000 = 75000 → base 7, r 5000; 25×7000 = 175000 → base 17, r 5000.
    // Σ base = 24, remainder = 1; r равны → +1 первому по position (1).
    const result = allocateDose(25, [
      { position: 1, share_bps: 3000 },
      { position: 2, share_bps: 7000 },
    ]);
    expect(result).toEqual([
      { position: 1, grams: 8 },
      { position: 2, grams: 17 },
    ]);
  });

  it('И-12: Σ grams = total_dose на наборе доз/долей (включая нецелые доли)', () => {
    const cases: readonly (readonly [number, readonly AllocationComponent[]])[] = [
      [36, [{ position: 1, share_bps: 5000 }, { position: 2, share_bps: 5000 }]],
      [37, [
        { position: 1, share_bps: 3333 },
        { position: 2, share_bps: 3333 },
        { position: 3, share_bps: 3334 },
      ]],
      [100, [{ position: 1, share_bps: 1 }, { position: 2, share_bps: 9999 }]],
      [7, [{ position: 1, share_bps: 10000 }]],
      [0, [{ position: 1, share_bps: 10000 }]],
      [13, [
        { position: 2, share_bps: 6000 },
        { position: 1, share_bps: 4000 },
      ]],
    ];
    for (const [dose, components] of cases) {
      const result = allocateDose(dose, components);
      const sum = result.reduce((acc, row) => acc + row.grams, 0);
      expect(sum).toBe(dose);
      for (const row of result) {
        expect(Number.isInteger(row.grams)).toBe(true);
        expect(row.grams).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('tie-break: равные остатки → грамм получает меньший position', () => {
    // dose=11, shares 5000/5000 → base 5/5, r 5000/5000; remainder 1 → позиция 1.
    expect(
      allocateDose(11, [
        { position: 1, share_bps: 5000 },
        { position: 2, share_bps: 5000 },
      ]),
    ).toEqual([
      { position: 1, grams: 6 },
      { position: 2, grams: 5 },
    ]);
  });

  it('детерминизм: одинаковый вход → одинаковый результат', () => {
    const components: readonly AllocationComponent[] = [
      { position: 1, share_bps: 4500 },
      { position: 2, share_bps: 4500 },
      { position: 3, share_bps: 1000 },
    ];
    const first = allocateDose(41, components);
    for (let i = 0; i < 5; i += 1) {
      expect(allocateDose(41, components)).toEqual(first);
    }
  });

  it('пустые компоненты: доза 0 → []; доза > 0 → ошибка (страховка)', () => {
    expect(allocateDose(0, [])).toEqual([]);
    expect(() => allocateDose(5, [])).toThrow();
  });
});

describe('mergeByLot (слияние по партии, Q3)', () => {
  it('одинаковая партия → одна строка: Σ grams и Σ share_bps', () => {
    expect(
      mergeByLot([
        { position: 1, lot_id: 'lot-a', share_bps: 3000, grams: 11 },
        { position: 2, lot_id: 'lot-a', share_bps: 7000, grams: 25 },
      ]),
    ).toEqual([{ lot_id: 'lot-a', grams: 36, share_bps: 10000 }]);
  });

  it('разные партии → строки в порядке первого появления', () => {
    expect(
      mergeByLot([
        { position: 1, lot_id: 'lot-b', share_bps: 4000, grams: 14 },
        { position: 2, lot_id: 'lot-a', share_bps: 6000, grams: 22 },
        { position: 3, lot_id: 'lot-b', share_bps: 0, grams: 0 },
      ]),
    ).toEqual([
      { lot_id: 'lot-b', grams: 14, share_bps: 4000 },
      { lot_id: 'lot-a', grams: 22, share_bps: 6000 },
    ]);
  });

  it('пустой массив → []', () => {
    expect(mergeByLot([])).toEqual([]);
  });
});