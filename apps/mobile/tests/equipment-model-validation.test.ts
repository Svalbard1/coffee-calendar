/**
 * Тесты доменной валидации Equipment (RB-EQ1; src/domain/equipment/
 * validation.ts): каталог типов (Q2), settings по дескрипторам (О-3/Q3),
 * name без обрамляющих пробелов (Q5), purchased_at YYYY-MM-DD round-trip
 * (Q4), UUIDv7 (N-9), UTC ISO 8601 (И-14), неизменяемость type_code
 * (О-14/EQ-12), предикаты EQ-6, безопасность диагностики (Stage 4.1 §8).
 */
import {
  EQUIPMENT_TYPE_COUNT,
  EQUIPMENT_TYPE_CATALOG,
  getEquipmentType,
  isEquipmentTypeCode,
  listEquipmentTypes,
} from '../src/domain/equipment/type-catalog';
import {
  EquipmentValidationError,
  equipmentActiveForLink,
  recipeActiveForLink,
  validateEquipment,
  validateEquipmentCreationContext,
  validateEquipmentMutationContext,
  validateEquipmentUpdateInput,
  validateNewEquipmentInput,
  validateNewRecipeEquipmentInput,
  validateRecipeEquipment,
  validateRecipeEquipmentCreationContext,
  validateRecipeEquipmentMutationContext,
} from '../src/domain/equipment/validation';
import type {
  Equipment,
  EquipmentUpdateInput,
  NewEquipmentInput,
  RecipeEquipment,
} from '../src/domain/equipment/types';

const UUID_V7 = '018f3b2e-7c4a-7abc-8cde-f01234567893';
const UUID_V7_2 = '018f3b2e-7c4a-7abc-8cde-f012345678a1';
const UUID_V4 = '550e8400-e29b-41d4-a716-446655440000'; // не UUIDv7
const TS = '2026-12-26T10:00:00.000Z';

function makeInput(overrides: Partial<NewEquipmentInput> = {}): NewEquipmentInput {
  return {
    type_code: 'coffee_machine',
    name: 'Кофемашина',
    ...overrides,
  };
}

/** Ожидает EquipmentValidationError с ожидаемым кодом. */
function expectValidationCode(fn: () => unknown, code: string): void {
  let error: unknown;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(EquipmentValidationError);
  expect((error as EquipmentValidationError).code).toBe(code);
}

describe('Каталог EquipmentTypeCatalog (Q2: закрытый seed-каталог, 3 типа)', () => {
  it('EQUIPMENT_TYPE_COUNT = 3; коды и порядок каталога', () => {
    expect(EQUIPMENT_TYPE_COUNT).toBe(3);
    expect(EQUIPMENT_TYPE_CATALOG.map((entry) => entry.code)).toEqual([
      'coffee_machine',
      'grinder',
      'other_equipment',
    ]);
  });

  it('отображаемые имена на русском', () => {
    expect(getEquipmentType('coffee_machine')?.display_name).toBe('Кофемашина');
    expect(getEquipmentType('grinder')?.display_name).toBe('Кофемолка');
    expect(getEquipmentType('other_equipment')?.display_name).toBe('Прочее оборудование');
  });

  it('illustration_asset_id = null для всех типов (EQ-11 п.7: иллюстрации вне scope)', () => {
    for (const entry of EQUIPMENT_TYPE_CATALOG) {
      expect(entry.illustration_asset_id).toBeNull();
    }
  });

  it('дескрипторы settings (Q3): coffee_machine.steam_wand boolean, опционален', () => {
    const descriptor = getEquipmentType('coffee_machine')?.settings['steam_wand'];
    expect(descriptor).toBeDefined();
    expect(descriptor?.type).toBe('boolean');
    expect(descriptor?.required).toBe(false);
  });

  it('дескрипторы settings (Q3): grinder.grind_steps integer >= 1, calibration_offset integer', () => {
    const settings = getEquipmentType('grinder')?.settings;
    const grind = settings?.['grind_steps'];
    const calibration = settings?.['calibration_offset'];
    expect(grind).toBeDefined();
    expect(grind?.type).toBe('integer');
    expect(grind?.min).toBe(1);
    expect(grind?.required).toBe(false);
    expect(calibration).toBeDefined();
    expect(calibration?.type).toBe('integer');
    expect(calibration?.min).toBeUndefined(); // отрицательные смещения допустимы
  });

  it('other_equipment: дескрипторов нет (settings обязан быть пустым)', () => {
    expect(Object.keys(getEquipmentType('other_equipment')?.settings ?? {})).toEqual([]);
  });

  it('getEquipmentType/isEquipmentTypeCode: неизвестный код → undefined/false', () => {
    expect(getEquipmentType('custom_type')).toBeUndefined();
    expect(isEquipmentTypeCode('custom_type')).toBe(false);
    expect(isEquipmentTypeCode('grinder')).toBe(true);
  });

  it('listEquipmentTypes возвращает замороженный массив каталога', () => {
    const types = listEquipmentTypes();
    expect(Object.isFrozen(types)).toBe(true);
    expect(types).toHaveLength(EQUIPMENT_TYPE_COUNT);
  });
});

describe('validateNewEquipmentInput (О-2, О-3, Q4, Q5)', () => {
  it('валидный вход всех трёх типов проходит', () => {
    expect(() => validateNewEquipmentInput(makeInput())).not.toThrow();
    expect(() => validateNewEquipmentInput(makeInput({ type_code: 'grinder' }))).not.toThrow();
    expect(() => validateNewEquipmentInput(makeInput({ type_code: 'other_equipment' }))).not.toThrow();
  });

  it('неизвестный type_code отклоняется (О-2)', () => {
    expectValidationCode(
      () => validateNewEquipmentInput(makeInput({ type_code: 'custom_type' as never })),
      'EQUIPMENT_TYPE_CODE_INVALID',
    );
  });

  it('name: пустая строка и обрамляющие пробелы отклоняются (Q5)', () => {
    expectValidationCode(() => validateNewEquipmentInput(makeInput({ name: '' })), 'EQUIPMENT_NAME_INVALID');
    expectValidationCode(() => validateNewEquipmentInput(makeInput({ name: '   ' })), 'EQUIPMENT_NAME_INVALID');
    expectValidationCode(() => validateNewEquipmentInput(makeInput({ name: ' Кофемашина ' })), 'EQUIPMENT_NAME_INVALID');
    // Внутренние пробелы допустимы.
    expect(() => validateNewEquipmentInput(makeInput({ name: 'Машина "основная"' }))).not.toThrow();
  });

  it('manufacturer/model/notes: не-строка отклоняется; null допустим', () => {
    expectValidationCode(
      () => validateNewEquipmentInput(makeInput({ manufacturer: 42 as never })),
      'EQUIPMENT_MANUFACTURER_INVALID',
    );
    expectValidationCode(
      () => validateNewEquipmentInput(makeInput({ model: 42 as never })),
      'EQUIPMENT_MODEL_INVALID',
    );
    expectValidationCode(
      () => validateNewEquipmentInput(makeInput({ notes: 42 as never })),
      'EQUIPMENT_NOTES_INVALID',
    );
    expect(() => validateNewEquipmentInput(makeInput({ manufacturer: null, model: null, notes: null }))).not.toThrow();
  });

  it('purchased_at: YYYY-MM-DD round-trip (Q4); некорректные даты отклоняются', () => {
    expect(() => validateNewEquipmentInput(makeInput({ purchased_at: '2026-11-01' }))).not.toThrow();
    expect(() => validateNewEquipmentInput(makeInput({ purchased_at: null }))).not.toThrow();
    expectValidationCode(
      () => validateNewEquipmentInput(makeInput({ purchased_at: '2026-13-01' })),
      'EQUIPMENT_PURCHASED_AT_INVALID',
    );
    expectValidationCode(
      () => validateNewEquipmentInput(makeInput({ purchased_at: '2026-02-30' })),
      'EQUIPMENT_PURCHASED_AT_INVALID',
    );
    expectValidationCode(
      () => validateNewEquipmentInput(makeInput({ purchased_at: '2026-11-01T00:00:00Z' })),
      'EQUIPMENT_PURCHASED_AT_INVALID',
    );
  });

  it('settings по дескриптору типа (О-3/Q3): неизвестный ключ и неверный тип отклоняются', () => {
    expect(() => validateNewEquipmentInput(makeInput({ settings: { steam_wand: true } }))).not.toThrow();
    expectValidationCode(
      () => validateNewEquipmentInput(makeInput({ settings: { unknown_key: true } })),
      'EQUIPMENT_SETTINGS_INVALID',
    );
    expectValidationCode(
      () => validateNewEquipmentInput(makeInput({ settings: { steam_wand: 1 } as never })),
      'EQUIPMENT_SETTINGS_INVALID',
    );
    // grind_steps >= 1 (Q3: integer >= 1).
    expectValidationCode(
      () => validateNewEquipmentInput(makeInput({ type_code: 'grinder', settings: { grind_steps: 0 } })),
      'EQUIPMENT_SETTINGS_INVALID',
    );
    expect(() => validateNewEquipmentInput(makeInput({ type_code: 'grinder', settings: { grind_steps: 1 } }))).not.toThrow();
    // other_equipment: дескриптор пуст — любой ключ отклоняется.
    expectValidationCode(
      () => validateNewEquipmentInput(makeInput({ type_code: 'other_equipment', settings: { anything: true } })),
      'EQUIPMENT_SETTINGS_INVALID',
    );
    expect(() => validateNewEquipmentInput(makeInput({ type_code: 'other_equipment', settings: {} }))).not.toThrow();
    expect(() => validateNewEquipmentInput(makeInput({ settings: null }))).not.toThrow();
  });

  it('безопасная диагностика (§8): текст ошибки не содержит содержимого полей', () => {
    let error: unknown;
    try {
      validateNewEquipmentInput(makeInput({ name: ' Секретный текст ' }));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(EquipmentValidationError);
    const message = (error as EquipmentValidationError).message;
    expect(message).not.toContain('Секретный текст');
    expect((error as EquipmentValidationError).details?.['field']).toBe('name');
  });
});

describe('validateEquipmentUpdateInput (О-14/EQ-12: type_code неизменяем)', () => {
  it('валидный частичный вход проходит', () => {
    expect(() => validateEquipmentUpdateInput({ name: 'Новое имя' }, 'coffee_machine')).not.toThrow();
    expect(() => validateEquipmentUpdateInput({ manufacturer: null, settings: null }, 'coffee_machine')).not.toThrow();
  });

  it('наличие ключа type_code во входе отклоняется (даже с null)', () => {
    expectValidationCode(
      () => validateEquipmentUpdateInput({ type_code: null } as unknown as EquipmentUpdateInput, 'coffee_machine'),
      'EQUIPMENT_TYPE_CODE_INVALID',
    );
    expectValidationCode(
      () => validateEquipmentUpdateInput({ type_code: 'grinder' } as unknown as EquipmentUpdateInput, 'grinder'),
      'EQUIPMENT_TYPE_CODE_INVALID',
    );
  });

  it('некорректные поля отклоняются теми же кодами', () => {
    expectValidationCode(() => validateEquipmentUpdateInput({ name: '' }, 'coffee_machine'), 'EQUIPMENT_NAME_INVALID');
    expectValidationCode(
      () => validateEquipmentUpdateInput({ purchased_at: 'нет-даты' }, 'coffee_machine'),
      'EQUIPMENT_PURCHASED_AT_INVALID',
    );
  });
});

describe('Контексты создания/мутации (N-9, И-14)', () => {
  it('validateEquipmentCreationContext: id — UUIDv7, nowIso — И-14', () => {
    expect(() => validateEquipmentCreationContext({ equipmentId: UUID_V7, nowIso: TS })).not.toThrow();
    expectValidationCode(
      () => validateEquipmentCreationContext({ equipmentId: UUID_V4, nowIso: TS }),
      'EQUIPMENT_ID_INVALID',
    );
    expectValidationCode(
      () => validateEquipmentCreationContext({ equipmentId: UUID_V7, nowIso: '2026-12-26' }),
      'EQUIPMENT_TIMESTAMP_INVALID',
    );
  });

  it('validateEquipmentMutationContext: nowIso — И-14', () => {
    expect(() => validateEquipmentMutationContext({ nowIso: TS })).not.toThrow();
    expectValidationCode(
      () => validateEquipmentMutationContext({ nowIso: 'не дата' }),
      'EQUIPMENT_TIMESTAMP_INVALID',
    );
  });

  it('validateNewRecipeEquipmentInput: оба идентификатора — UUIDv7', () => {
    expect(() => validateNewRecipeEquipmentInput({ recipe_id: UUID_V7, equipment_id: UUID_V7_2 })).not.toThrow();
    expectValidationCode(
      () => validateNewRecipeEquipmentInput({ recipe_id: UUID_V4, equipment_id: UUID_V7_2 }),
      'RECIPE_EQUIPMENT_RECIPE_ID_INVALID',
    );
    expectValidationCode(
      () => validateNewRecipeEquipmentInput({ recipe_id: UUID_V7, equipment_id: UUID_V4 }),
      'RECIPE_EQUIPMENT_EQUIPMENT_ID_INVALID',
    );
  });

  it('validateRecipeEquipmentCreationContext/MutationContext: контексты связи', () => {
    expect(() => validateRecipeEquipmentCreationContext({ recipeEquipmentId: UUID_V7, nowIso: TS })).not.toThrow();
    expectValidationCode(
      () => validateRecipeEquipmentCreationContext({ recipeEquipmentId: UUID_V4, nowIso: TS }),
      'RECIPE_EQUIPMENT_ID_INVALID',
    );
    expect(() => validateRecipeEquipmentMutationContext({ nowIso: TS })).not.toThrow();
    expectValidationCode(
      () => validateRecipeEquipmentMutationContext({ nowIso: 'не дата' }),
      'RECIPE_EQUIPMENT_TIMESTAMP_INVALID',
    );
  });
});

describe('validateEquipment / validateRecipeEquipment: гидратированные модели', () => {
  function makeEquipment(overrides: Partial<Equipment> = {}): Equipment {
    return {
      id: UUID_V7,
      type_code: 'coffee_machine',
      name: 'Кофемашина',
      manufacturer: null,
      model: null,
      purchased_at: '2026-11-01',
      notes: null,
      settings: null,
      version: 1,
      created_at: TS,
      updated_at: TS,
      deleted_at: null,
      ...overrides,
    };
  }

  function makeLink(overrides: Partial<RecipeEquipment> = {}): RecipeEquipment {
    return {
      id: UUID_V7,
      recipe_id: UUID_V7,
      equipment_id: UUID_V7_2,
      version: 1,
      created_at: TS,
      updated_at: TS,
      deleted_at: null,
      ...overrides,
    };
  }

  it('валидная модель проходит; version < 1 и битый timestamp отклоняются', () => {
    expect(() => validateEquipment(makeEquipment())).not.toThrow();
    expectValidationCode(() => validateEquipment(makeEquipment({ version: 0 })), 'EQUIPMENT_VERSION_INVALID');
    expectValidationCode(
      () => validateEquipment(makeEquipment({ created_at: '2026-12-26' })),
      'EQUIPMENT_TIMESTAMP_INVALID',
    );
    expectValidationCode(
      () => validateEquipment(makeEquipment({ type_code: 'unknown' as never })),
      'EQUIPMENT_TYPE_CODE_INVALID',
    );
    // Tombstone-модель валидна (deleted_at — И-14 timestamp).
    expect(() => validateEquipment(makeEquipment({ deleted_at: TS }))).not.toThrow();
  });

  it('валидная связь проходит; version < 1 отклоняется', () => {
    expect(() => validateRecipeEquipment(makeLink())).not.toThrow();
    expectValidationCode(() => validateRecipeEquipment(makeLink({ version: 0 })), 'RECIPE_EQUIPMENT_VERSION_INVALID');
  });
});

describe('Предикаты EQ-6 (для repository-слоя)', () => {
  it('equipmentActiveForLink: активен ⇔ deleted_at = null', () => {
    expect(equipmentActiveForLink({ deleted_at: null })).toBe(true);
    expect(equipmentActiveForLink({ deleted_at: TS })).toBe(false);
  });

  it('recipeActiveForLink: только ACTIVE и не tombstone (status + deleted_at)', () => {
    expect(recipeActiveForLink({ status: 'ACTIVE', deleted_at: null })).toBe(true);
    expect(recipeActiveForLink({ status: 'ARCHIVED', deleted_at: null })).toBe(false);
    expect(recipeActiveForLink({ status: 'ACTIVE', deleted_at: TS })).toBe(false);
  });
});