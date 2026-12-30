/**
 * Тесты чистых функций ui/equipment-form (RB-EQ2).
 *
 * Модуль импортируется без рендера UI-компонентов (компонентные тесты
 * требуют отдельного согласования зависимости — та же политика, что в
 * equipment-store.test.ts). Покрыты: строгий разбор purchased_at
 * (Q4/UP-3: round-trip Y/M/D, нормализации нет), integer-настройки по
 * дескриптору (О-3/EQ-7, Q3: пустая строка — ключ отсутствует),
 * сборка settings из состояния формы и diff правки (О-14: type_code
 * не включается в изменения; null-поля сравниваются как '').
 */
import type { Equipment } from '../src/domain/equipment/types';
import {
  buildEquipmentUpdateChanges,
  buildSettingsInput,
  emptyEquipmentFormInitial,
  equipmentFormInitialFromEquipment,
  parseIntegerSetting,
  parsePurchasedAt,
  type EquipmentFormDraft,
} from '../src/ui/equipment-form';
import { getEquipmentType, listEquipmentTypes } from '../src/domain/equipment/type-catalog';

const NOW_ISO = '2026-12-26T10:00:00.000Z';

function makeEquipment(overrides: Partial<Equipment> = {}): Equipment {
  return {
    id: '018f3b2e-7c4a-7abc-8cde-f01234567899',
    type_code: 'coffee_machine',
    name: 'Кофемашина',
    manufacturer: null,
    model: null,
    purchased_at: null,
    notes: null,
    settings: null,
    version: 1,
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
    deleted_at: null,
    ...overrides,
  };
}

function makeDraft(overrides: Partial<EquipmentFormDraft> = {}): EquipmentFormDraft {
  return {
    type_code: 'coffee_machine',
    name: 'Кофемашина',
    manufacturer: null,
    model: null,
    purchased_at: null,
    notes: null,
    settings: null,
    ...overrides,
  };
}

describe('parsePurchasedAt (Q4/UP-3: строгий YYYY-MM-DD)', () => {
  it('пустая строка → null (поле необязательное)', () => {
    expect(parsePurchasedAt('')).toEqual({ value: null });
    expect(parsePurchasedAt('   ')).toEqual({ value: null });
  });

  it('корректная дата → value (trim разрешён)', () => {
    expect(parsePurchasedAt('2026-12-30')).toEqual({ value: '2026-12-30' });
    expect(parsePurchasedAt('  2026-12-30  ')).toEqual({ value: '2026-12-30' });
  });

  it('високосный день существует → value', () => {
    expect(parsePurchasedAt('2024-02-29')).toEqual({ value: '2024-02-29' });
  });

  it('невалидный формат → ошибка (нормализации нет)', () => {
    expect(parsePurchasedAt('2026-3-5').error).toBeDefined();
    expect(parsePurchasedAt('30.12.2026').error).toBeDefined();
    expect(parsePurchasedAt('abc').error).toBeDefined();
  });

  it('месяц вне диапазона → ошибка', () => {
    expect(parsePurchasedAt('2026-13-01').error).toBeDefined();
    expect(parsePurchasedAt('2026-00-01').error).toBeDefined();
  });

  it('день не существует в месяце (round-trip Y/M/D) → ошибка', () => {
    expect(parsePurchasedAt('2026-02-30').error).toBeDefined();
    expect(parsePurchasedAt('2026-12-32').error).toBeDefined();
  });
});

describe('parseIntegerSetting (О-3/EQ-7: дескриптор integer)', () => {
  const descriptor = {
    type: 'integer' as const,
    required: false,
    min: 1,
    max: 5,
    label: 'Ступени помола',
  };

  it('пустая строка → null (ключ отсутствует — optional, Q3)', () => {
    expect(parseIntegerSetting(descriptor, '')).toEqual({ value: null });
    expect(parseIntegerSetting(descriptor, '  ')).toEqual({ value: null });
  });

  it('целое в диапазоне (границы включительно) → value', () => {
    expect(parseIntegerSetting(descriptor, '1')).toEqual({ value: 1 });
    expect(parseIntegerSetting(descriptor, '5')).toEqual({ value: 5 });
    expect(parseIntegerSetting(descriptor, '3')).toEqual({ value: 3 });
  });

  it('отрицательное целое при min < 0 → value', () => {
    const offset = { type: 'integer' as const, required: false, min: -5, max: 5, label: 'Смещение' };
    expect(parseIntegerSetting(offset, '-3')).toEqual({ value: -3 });
  });

  it('значение вне [min, max] → ошибка', () => {
    expect(parseIntegerSetting(descriptor, '0').error).toContain('Ступени помола');
    expect(parseIntegerSetting(descriptor, '6').error).toContain('Ступени помола');
  });

  it('нецелый/мусорный ввод → ошибка', () => {
    expect(parseIntegerSetting(descriptor, 'abc').error).toBeDefined();
    expect(parseIntegerSetting(descriptor, '3.5').error).toBeDefined();
    expect(parseIntegerSetting(descriptor, '+3').error).toBeDefined();
    expect(parseIntegerSetting(descriptor, '1e3').error).toBeDefined();
  });
});

describe('buildSettingsInput (сборка settings по дескрипторам)', () => {
  const descriptors = {
    steam_wand: { type: 'boolean' as const, required: false, label: 'Паровая насадка' },
    grind_steps: { type: 'integer' as const, required: false, min: 1, max: 10, label: 'Ступени' },
  };

  it('boolean: true/false → значение; не выбран → ключ отсутствует', () => {
    expect(buildSettingsInput('coffee_machine', { steam_wand: true }, descriptors))
      .toEqual({ settings: { steam_wand: true } });
    expect(buildSettingsInput('coffee_machine', { steam_wand: false }, descriptors))
      .toEqual({ settings: { steam_wand: false } });
    expect(buildSettingsInput('coffee_machine', {}, descriptors))
      .toEqual({ settings: {} });
  });

  it('integer: строка → число; пустая строка → ключ отсутствует', () => {
    expect(buildSettingsInput('grinder', { grind_steps: '3' }, descriptors))
      .toEqual({ settings: { grind_steps: 3 } });
    expect(buildSettingsInput('grinder', { grind_steps: '' }, descriptors))
      .toEqual({ settings: {} });
  });

  it('ошибка парсинга integer — первой найденной', () => {
    const result = buildSettingsInput('grinder', { grind_steps: 'abc' }, descriptors);
    expect(result.error).toBeDefined();
    expect(result.settings).toBeUndefined();
  });

  it('other_equipment: дескрипторов нет → settings = {}', () => {
    const other = getEquipmentType('other_equipment');
    expect(other).toBeDefined();
    expect(buildSettingsInput('other_equipment', {}, other!.settings))
      .toEqual({ settings: {} });
  });
});

describe('emptyEquipmentFormInitial / equipmentFormInitialFromEquipment', () => {
  it('пустое состояние: тип — первый каталожный, строки пустые', () => {
    const initial = emptyEquipmentFormInitial();
    expect(initial.typeCode).toBe(listEquipmentTypes()[0].code);
    expect(initial.name).toBe('');
    expect(initial.manufacturer).toBe('');
    expect(initial.model).toBe('');
    expect(initial.purchasedAt).toBe('');
    expect(initial.notes).toBe('');
    expect(initial.settings).toEqual({});
  });

  it('из сущности: null-поля → пустая строка; boolean → boolean; integer → строка', () => {
    const equipment = makeEquipment({
      manufacturer: 'BrewDr',
      purchased_at: '2026-12-30',
      settings: { steam_wand: true, grind_steps: 3 },
    });
    const initial = equipmentFormInitialFromEquipment(equipment);
    expect(initial.typeCode).toBe('coffee_machine');
    expect(initial.name).toBe('Кофемашина');
    expect(initial.manufacturer).toBe('BrewDr');
    expect(initial.model).toBe('');
    expect(initial.purchasedAt).toBe('2026-12-30');
    expect(initial.notes).toBe('');
    expect(initial.settings).toEqual({ steam_wand: true, grind_steps: '3' });
  });

  it('undefined-значения settings пропускаются', () => {
    const equipment = makeEquipment({ settings: { steam_wand: undefined } });
    const initial = equipmentFormInitialFromEquipment(equipment);
    expect(initial.settings).toEqual({});
  });
});

describe('buildEquipmentUpdateChanges (О-14: только изменённые поля)', () => {
  it('нет изменений → null', () => {
    const equipment = makeEquipment({ manufacturer: 'BrewDr', purchased_at: '2026-12-30' });
    const draft = makeDraft({ manufacturer: 'BrewDr', purchased_at: '2026-12-30' });
    expect(buildEquipmentUpdateChanges(equipment, draft)).toBeNull();
  });

  it('изменено имя → только name', () => {
    const changes = buildEquipmentUpdateChanges(makeEquipment(), makeDraft({ name: 'Новая' }));
    expect(changes).toEqual({ name: 'Новая' });
  });

  it('null → строка и строка → null (очистка nullable-поля)', () => {
    expect(buildEquipmentUpdateChanges(makeEquipment(), makeDraft({ manufacturer: 'BrewDr' })))
      .toEqual({ manufacturer: 'BrewDr' });
    expect(
      buildEquipmentUpdateChanges(
        makeEquipment({ manufacturer: 'BrewDr' }),
        makeDraft({ manufacturer: null }),
      ),
    ).toEqual({ manufacturer: null });
  });

  it('purchased_at: строка → null (очистка)', () => {
    const changes = buildEquipmentUpdateChanges(
      makeEquipment({ purchased_at: '2026-12-30' }),
      makeDraft({ purchased_at: null }),
    );
    expect(changes).toEqual({ purchased_at: null });
  });

  it('notes: null → строка', () => {
    const changes = buildEquipmentUpdateChanges(makeEquipment(), makeDraft({ notes: 'Заметка' }));
    expect(changes).toEqual({ notes: 'Заметка' });
  });

  it('settings: изменение boolean включается в changes', () => {
    const equipment = makeEquipment({ settings: { steam_wand: false } });
    const draft = makeDraft({ settings: { steam_wand: true } });
    expect(buildEquipmentUpdateChanges(equipment, draft))
      .toEqual({ settings: { steam_wand: true } });
  });

  it('settings: пустой integer-ключ → settings = {} (ключи очищены)', () => {
    const equipment = makeEquipment({ type_code: 'grinder', settings: { grind_steps: 3 } });
    const draft = makeDraft({ type_code: 'grinder', settings: {} });
    expect(buildEquipmentUpdateChanges(equipment, draft)).toEqual({ settings: {} });
  });

  it('О-14: type_code никогда не включается в изменения', () => {
    const equipment = makeEquipment({ type_code: 'coffee_machine' });
    const draft = makeDraft({ type_code: 'grinder', name: 'Новая' });
    const changes = buildEquipmentUpdateChanges(equipment, draft);
    expect(changes).toEqual({ name: 'Новая' });
    expect(changes).not.toHaveProperty('type_code');
  });
});
