/**
 * Тесты доменной модели Recipe: валидация, каталог методов, UUIDv7 и
 * жизненный цикл (RB-1; DOMAIN_MODEL §§2.3–2.8; RD-1…RD-4, UP-1/UP-2).
 *
 * Чистые доменные функции — без БД и нативных модулей.
 */
import {
  BREW_METHOD_CATALOG,
  BREW_METHOD_COUNT,
  getBrewMethod,
  isKnownMethodCode,
  listBrewMethods,
} from '../src/domain/recipe/method-catalog';
import type { BrewMethodDescriptor } from '../src/domain/recipe/method-catalog';
import {
  copyRecipe,
  createRecipe,
  applyRecipeUpdate,
  archiveRecipe,
  markRecipeDeleted,
  restoreRecipe,
} from '../src/domain/recipe/recipe-lifecycle';
import { RecipeValidationError, isUtcIsoTimestamp, validateNewRecipeInput, validateRecipe } from '../src/domain/recipe/validation';
import type { RecipeValidationErrorCode } from '../src/domain/recipe/validation';
import type { NewRecipeInput, Recipe, RecipeIngredient, RecipeMethodParams } from '../src/domain/recipe/types';
import { formatUuidV7, generateUuidV7, isUuidFormat } from '../src/domain/recipe/uuid';
import { FakeCsprng } from './test-utils/fake-csprng';

const NOW_ISO = '2026-12-25T10:00:00.000Z';
const LATER_ISO = '2026-12-25T11:30:00.000Z';

/** Валидный UUIDv7 для тестов (version nibble '7', variant '8'). */
const VALID_UUID_V7 = '018f3b2e-7c4a-7abc-8cde-f01234567890';

function makeInput(overrides: Partial<NewRecipeInput> = {}): NewRecipeInput {
  return {
    name: 'Эфиопия натуральная',
    method_code: 'brew_method_v60',
    dose_per_serving_g: 18,
    ingredients: [
      { ingredient_type: 'COFFEE', share_bps: 10000, position: 1, label: 'Эфиопия натуральная' },
    ],
    ...overrides,
  };
}

function makeRecipe(overrides: Partial<Recipe> = {}): Recipe {
  return {
    id: VALID_UUID_V7,
    name: 'Тестовый рецепт',
    method_code: 'brew_method_v60',
    dose_per_serving_g: 18,
    status: 'ACTIVE',
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
    version: 1,
    deleted_at: null,
    ingredients: [
      { ingredient_type: 'COFFEE', share_bps: 10000, position: 1 },
    ],
    ...overrides,
  };
}

/** Ожидает RecipeValidationError с ожидаемым кодом. */
function expectValidationCode(fn: () => unknown, code: RecipeValidationErrorCode): void {
  let error: unknown;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(RecipeValidationError);
  expect((error as RecipeValidationError).code).toBe(code);
}

describe('Recipe: каталог методов как данные (§2.5, RD-1, RD-2)', () => {
  it('каталог содержит 14 методов: 13 из иллюстрационного каталога + brew_method_espresso', () => {
    expect(BREW_METHOD_COUNT).toBe(14);
    expect(BREW_METHOD_CATALOG).toHaveLength(14);
    expect(listBrewMethods()).toHaveLength(14);
    // Кода иллюстрационного каталога (asset_id из coffee_calendar_catalog.json).
    const catalogCodes = [
      'brew_method_v60',
      'brew_method_kalita-wave',
      'brew_method_chemex',
      'brew_method_aeropress',
      'brew_method_french-press',
      'brew_method_siphon',
      'brew_method_moka-pot',
      'brew_method_cezve',
      'brew_method_cold-brew',
      'brew_method_nitro-coffee',
      'brew_method_immersion-press',
      'brew_method_drip-bag',
      'brew_method_manual-lever-espresso',
    ];
    for (const code of catalogCodes) {
      expect(isKnownMethodCode(code)).toBe(true);
      expect(getBrewMethod(code)).toBeDefined();
    }
    expect(isKnownMethodCode('brew_method_espresso')).toBe(true);
    expect(isKnownMethodCode('brew_method_unknown')).toBe(false);
    expect(getBrewMethod('brew_method_unknown')).toBeUndefined();
  });

  it('машинный и рычажный эспрессо — разные записи; ассет машинного отсутствует (RD-2)', () => {
    const machine = getBrewMethod('brew_method_espresso');
    const lever = getBrewMethod('brew_method_manual-lever-espresso');
    expect(machine).toBeDefined();
    expect(lever).toBeDefined();
    expect(machine?.code).not.toBe(lever?.code);
    // Ассет для brew_method_espresso НЕ выдуман и НЕ подменён рычажным.
    expect(machine?.illustrationAsset).toBeNull();
    expect(lever?.illustrationAsset).toBe('brewing_methods/13_manual-lever-espresso.jpg');
  });

  it('дескрипторы method_params: yield_g только у эспрессо-подобных (5..300 г, необязателен)', () => {
    for (const method of BREW_METHOD_CATALOG) {
      if (method.code === 'brew_method_espresso' || method.code === 'brew_method_manual-lever-espresso') {
        expect(method.params.yield_g).toEqual({
          min: 5,
          max: 300,
          required: false,
          unit: 'g',
          label: 'Выход напитка, г',
        });
      } else {
        expect(method.params).toEqual({});
      }
    }
  });

  it('каталог закрыт для изменений: массив заморожен (RD-1)', () => {
    expect(Object.isFrozen(BREW_METHOD_CATALOG)).toBe(true);
    expect(BREW_METHOD_CATALOG.every((method) => Object.isFrozen(method))).toBe(true);
  });

  it('глубокая заморозка: вложенные params и дескрипторы защищены от изменения (F2/RD-1)', () => {
    for (const method of BREW_METHOD_CATALOG) {
      expect(Object.isFrozen(method.params)).toBe(true);
      for (const descriptor of Object.values(method.params)) {
        expect(Object.isFrozen(descriptor)).toBe(true);
      }
    }
    // getBrewMethod не даёт изменяемую ссылку на внутреннее состояние каталога:
    // попытка изменения не меняет каталог (в strict mode — TypeError,
    // в sloppy mode — silent no-op; в обоих случаях состояние защищено).
    const espresso = getBrewMethod('brew_method_espresso');
    expect(espresso).toBeDefined();
    const espressoParams = espresso?.params as unknown as Record<string, unknown>;
    expect(Object.isFrozen(espressoParams)).toBe(true);
    const paramsBefore = JSON.parse(JSON.stringify(espressoParams));
    try {
      espressoParams.yield_g = { min: 0, max: 1, required: true, unit: 'g', label: 'hacked' };
    } catch {
      // strict mode: запись в замороженный объект отклоняется.
    }
    expect(JSON.parse(JSON.stringify(espressoParams))).toEqual(paramsBefore);
    const yieldDescriptor = espressoParams.yield_g as unknown as Record<string, unknown>;
    expect(Object.isFrozen(yieldDescriptor)).toBe(true);
    const descriptorBefore = JSON.parse(JSON.stringify(yieldDescriptor));
    try {
      yieldDescriptor.label = 'hacked';
    } catch {
      // strict mode: запись в замороженный дескриптор отклоняется.
    }
    expect(JSON.parse(JSON.stringify(yieldDescriptor))).toEqual(descriptorBefore);
    // listBrewMethods отдаёт замороженную копию: изменение массива невозможно.
    const listed = listBrewMethods() as BrewMethodDescriptor[];
    expect(Object.isFrozen(listed)).toBe(true);
    const listedBefore = listed.length;
    try {
      listed.push(getBrewMethod('brew_method_v60') as BrewMethodDescriptor);
    } catch {
      // strict mode: push в замороженный массив отклоняется.
    }
    expect(listed.length).toBe(listedBefore);
    // После попыток изменения каталог не изменился.
    expect(listBrewMethods()).toHaveLength(BREW_METHOD_COUNT);
    expect(getBrewMethod('brew_method_espresso')?.params.yield_g).toEqual({
      min: 5,
      max: 300,
      required: false,
      unit: 'g',
      label: 'Выход напитка, г',
    });
  });

  it('displayNames и пути ассетов соответствуют данным иллюстрационного каталога', () => {
    expect(getBrewMethod('brew_method_v60')?.displayName).toBe('V60 / pour-over');
    expect(getBrewMethod('brew_method_siphon')?.displayName).toBe('Сифон / vacuum pot');
    expect(getBrewMethod('brew_method_moka-pot')?.displayName).toBe('Мока-пот / гейзерная кофеварка');
    expect(getBrewMethod('brew_method_cezve')?.displayName).toBe('Турка / джезва');
    expect(getBrewMethod('brew_method_immersion-press')?.displayName).toBe('Иммерсионный пресс');
    expect(getBrewMethod('brew_method_manual-lever-espresso')?.displayName).toBe('Ручной рычажный эспрессо');
    expect(getBrewMethod('brew_method_v60')?.illustrationAsset).toBe('brewing_methods/01_v60.jpg');
  });
});

describe('Recipe: валидация атрибутов (§2.3, UP-1/UP-2, Р-5/Р-6)', () => {
  it('валидный вход проходит валидацию', () => {
    expect(() => validateNewRecipeInput(makeInput())).not.toThrow();
  });

  it('name: пустая строка и пробелы — RECIPE_NAME_EMPTY; не-строка — RECIPE_NAME_EMPTY', () => {
    expectValidationCode(() => validateNewRecipeInput(makeInput({ name: '' })), 'RECIPE_NAME_EMPTY');
    expectValidationCode(() => validateNewRecipeInput(makeInput({ name: '   ' })), 'RECIPE_NAME_EMPTY');
    expectValidationCode(
      () => validateNewRecipeInput(makeInput({ name: 42 as unknown as string })),
      'RECIPE_NAME_EMPTY',
    );
  });

  it('method_code: неизвестный код — METHOD_CODE_UNKNOWN (§2.5, RD-1)', () => {
    expectValidationCode(
      () => validateNewRecipeInput(makeInput({ method_code: 'brew_method_turbo' })),
      'METHOD_CODE_UNKNOWN',
    );
  });

  it('dose_per_serving_g: целое ≥ 1; 0, отрицательное, float и строка — DOSE_PER_SERVING_G_INVALID', () => {
    expect(() => validateNewRecipeInput(makeInput({ dose_per_serving_g: 1 }))).not.toThrow();
    expectValidationCode(() => validateNewRecipeInput(makeInput({ dose_per_serving_g: 0 })), 'DOSE_PER_SERVING_G_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({ dose_per_serving_g: -5 })), 'DOSE_PER_SERVING_G_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({ dose_per_serving_g: 18.5 })), 'DOSE_PER_SERVING_G_INVALID');
    expectValidationCode(
      () => validateNewRecipeInput(makeInput({ dose_per_serving_g: '18' as unknown as number })),
      'DOSE_PER_SERVING_G_INVALID',
    );
  });

  it('необязательные целые: границы default_servings/water_ml/brew_time_s (≥ 1, целые)', () => {
    expect(() => validateNewRecipeInput(makeInput({ default_servings: 1, water_ml: 1, brew_time_s: 1 }))).not.toThrow();
    expectValidationCode(() => validateNewRecipeInput(makeInput({ default_servings: 0 })), 'DEFAULT_SERVINGS_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({ water_ml: 0 })), 'WATER_ML_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({ brew_time_s: 0 })), 'BREW_TIME_S_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({ water_ml: 240.5 })), 'WATER_ML_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({ brew_time_s: -30 })), 'BREW_TIME_S_INVALID');
  });

  it('water_temp_c: целые °C 0..100 (UP-2, Р-6); границы включительно', () => {
    expect(() => validateNewRecipeInput(makeInput({ water_temp_c: 0 }))).not.toThrow();
    expect(() => validateNewRecipeInput(makeInput({ water_temp_c: 100 }))).not.toThrow();
    expectValidationCode(() => validateNewRecipeInput(makeInput({ water_temp_c: -1 })), 'WATER_TEMP_C_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({ water_temp_c: 101 })), 'WATER_TEMP_C_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({ water_temp_c: 92.5 })), 'WATER_TEMP_C_INVALID');
  });

  it('безопасный диапазон целых: значения за пределами ±(2^53 − 1) отклоняются (F4/RD-B1)', () => {
    // Number.MAX_SAFE_INTEGER = 2^53 − 1 representable точно — проходит
    // (доменные минимумы сохранены; доменный максимум на dose не задан).
    expect(() => validateNewRecipeInput(makeInput({
      dose_per_serving_g: Number.MAX_SAFE_INTEGER,
    }))).not.toThrow();
    // 2^53 + 1 — не целое representable: отклоняется (точность теряется при bind к SQLite).
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      dose_per_serving_g: Number.MAX_SAFE_INTEGER + 2,
    })), 'DOSE_PER_SERVING_G_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      water_ml: Number.MAX_SAFE_INTEGER + 2,
    })), 'WATER_ML_INVALID');
    // Ингредиенты: share_bps и quantity — то же правило.
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [{ ingredient_type: 'COFFEE', share_bps: Number.MAX_SAFE_INTEGER + 2, position: 1 }],
    })), 'COFFEE_SHARE_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      method_code: 'brew_method_french-press',
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 10000, position: 1 },
        { ingredient_type: 'MILK', quantity: Number.MAX_SAFE_INTEGER + 2, unit: 'ML', position: 2 },
      ],
    })), 'INGREDIENT_QUANTITY_INVALID');
    // Доменные верхние границы сохранены: water_temp_c ≤ 100 даже в безопасном диапазоне.
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      water_temp_c: Number.MAX_SAFE_INTEGER,
    })), 'WATER_TEMP_C_INVALID');
  });

  it('grind_size: допустимые значения enum; неизвестное — GRIND_SIZE_INVALID', () => {
    for (const grind of ['FINE', 'MEDIUM_FINE', 'MEDIUM', 'MEDIUM_COARSE', 'COARSE'] as const) {
      expect(() => validateNewRecipeInput(makeInput({ grind_size: grind }))).not.toThrow();
    }
    expectValidationCode(
      () => validateNewRecipeInput(makeInput({ grind_size: 'ULTRA' as Recipe['grind_size'] })),
      'GRIND_SIZE_INVALID',
    );
  });

  it('description/notes: не-строка — TEXT_FIELD_INVALID; пустая строка допустима', () => {
    expect(() => validateNewRecipeInput(makeInput({ description: '', notes: '' }))).not.toThrow();
    expectValidationCode(
      () => validateNewRecipeInput(makeInput({ description: 7 as unknown as string })),
      'TEXT_FIELD_INVALID',
    );
    expectValidationCode(
      () => validateNewRecipeInput(makeInput({ notes: [] as unknown as string })),
      'TEXT_FIELD_INVALID',
    );
  });
});

describe('Recipe: валидация method_params по дескриптору (§2.5)', () => {
  it('эспрессо: yield_g целое 5..300 — границы включительно', () => {
    expect(() => validateNewRecipeInput(makeInput({
      method_code: 'brew_method_espresso',
      method_params: { yield_g: 5 },
    }))).not.toThrow();
    expect(() => validateNewRecipeInput(makeInput({
      method_code: 'brew_method_espresso',
      method_params: { yield_g: 300 },
    }))).not.toThrow();
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      method_code: 'brew_method_espresso',
      method_params: { yield_g: 4 },
    })), 'METHOD_PARAMS_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      method_code: 'brew_method_espresso',
      method_params: { yield_g: 301 },
    })), 'METHOD_PARAMS_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      method_code: 'brew_method_espresso',
      method_params: { yield_g: 36.5 },
    })), 'METHOD_PARAMS_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      method_code: 'brew_method_manual-lever-espresso',
      method_params: { yield_g: 0 },
    })), 'METHOD_PARAMS_INVALID');
  });

  it('не-эспрессо метод: любой ключ method_params отклоняется (дескриптор пуст)', () => {
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      method_code: 'brew_method_v60',
      method_params: { yield_g: 36 },
    })), 'METHOD_PARAMS_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      method_code: 'brew_method_french-press',
      method_params: { unknown: 1 } as unknown as RecipeMethodParams,
    })), 'METHOD_PARAMS_INVALID');
    // Отсутствие params допустимо для любого метода.
    expect(() => validateNewRecipeInput(makeInput({ method_code: 'brew_method_v60' }))).not.toThrow();
  });

  it('параметры — данные: ключи берутся из дескриптора метода, значения проверяются по нему (F5/§2.5)', () => {
    // Дескриптор эспрессо описывает yield_g — тип принимает ключи, описанные дескриптором.
    const espresso = getBrewMethod('brew_method_espresso');
    expect(espresso?.params).toEqual({
      yield_g: { min: 5, max: 300, required: false, unit: 'g', label: 'Выход напитка, г' },
    });
    // Ключ не из дескриптора отклоняется независимо от значения (data-driven, не type-driven).
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      method_code: 'brew_method_espresso',
      method_params: { yield_g: 36, ratio: 2 },
    })), 'METHOD_PARAMS_INVALID');
    // Значение неверного типа отклоняется правилом целого дескриптора.
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      method_code: 'brew_method_espresso',
      method_params: { yield_g: '36' as unknown as number },
    })), 'METHOD_PARAMS_INVALID');
    // Значение вне безопасного целочисленного диапазона отклоняется (F4).
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      method_code: 'brew_method_espresso',
      method_params: { yield_g: Number.MAX_SAFE_INTEGER + 2 },
    })), 'METHOD_PARAMS_INVALID');
  });

  it('режим чтения из хранилища: повреждённые params — METHOD_PARAMS_CORRUPT', () => {
    const corruptRecipe = makeRecipe({
      method_code: 'brew_method_v60',
      method_params: { yield_g: 36 },
    });
    expectValidationCode(
      () => validateRecipe(corruptRecipe, { corruptMethodParams: true }),
      'METHOD_PARAMS_CORRUPT',
    );
    // Режим записи (по умолчанию) — METHOD_PARAMS_INVALID.
    expectValidationCode(() => validateRecipe(corruptRecipe), 'METHOD_PARAMS_INVALID');
  });
});

describe('Recipe: валидация состава (§2.4, Р-2/Р-3/Р-4)', () => {
  it('пустой состав и состав без COFFEE — INGREDIENTS_EMPTY', () => {
    expectValidationCode(() => validateNewRecipeInput(makeInput({ ingredients: [] })), 'INGREDIENTS_EMPTY');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [
        { ingredient_type: 'MILK', quantity: 100, unit: 'ML', position: 1 },
        { ingredient_type: 'OTHER', quantity: 5, unit: 'G', position: 2, label: 'Корица' },
      ],
    })), 'INGREDIENTS_EMPTY');
  });

  it('COFFEE: share_bps обязателен, целое ≥ 1; quantity/unit запрещены', () => {
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [{ ingredient_type: 'COFFEE', position: 1 }],
    })), 'COFFEE_SHARE_REQUIRED');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [{ ingredient_type: 'COFFEE', share_bps: 0, position: 1 }],
    })), 'COFFEE_SHARE_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [{ ingredient_type: 'COFFEE', share_bps: -100, position: 1 }],
    })), 'COFFEE_SHARE_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [{ ingredient_type: 'COFFEE', share_bps: 5000.5, position: 1 }],
    })), 'COFFEE_SHARE_INVALID');
    // COFFEE не хранит количество (Р-4): граммы выводятся из dose × share.
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [{ ingredient_type: 'COFFEE', share_bps: 10000, quantity: 18, position: 1 }],
    })), 'COFFEE_QUANTITY_FORBIDDEN');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [{ ingredient_type: 'COFFEE', share_bps: 10000, unit: 'G', position: 1 }],
    })), 'COFFEE_UNIT_FORBIDDEN');
  });

  it('MILK/OTHER: quantity целое ≥ 1 и unit G|ML обязательны; share_bps запрещён', () => {
    expect(() => validateNewRecipeInput(makeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 10000, position: 1 },
        { ingredient_type: 'MILK', quantity: 100, unit: 'ML', position: 2 },
        { ingredient_type: 'OTHER', quantity: 5, unit: 'G', position: 3, label: 'Корица' },
      ],
    }))).not.toThrow();
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 10000, position: 1 },
        { ingredient_type: 'MILK', unit: 'ML', position: 2 },
      ],
    })), 'INGREDIENT_QUANTITY_REQUIRED');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 10000, position: 1 },
        { ingredient_type: 'MILK', quantity: 0, unit: 'ML', position: 2 },
      ],
    })), 'INGREDIENT_QUANTITY_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 10000, position: 1 },
        { ingredient_type: 'MILK', quantity: 100.5, unit: 'ML', position: 2 },
      ],
    })), 'INGREDIENT_QUANTITY_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 10000, position: 1 },
        { ingredient_type: 'MILK', quantity: 100, position: 2 },
      ],
    })), 'INGREDIENT_UNIT_REQUIRED');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 10000, position: 1 },
        { ingredient_type: 'OTHER', quantity: 5, unit: 'KG' as unknown as RecipeIngredient['unit'], position: 2 },
      ],
    })), 'INGREDIENT_UNIT_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 10000, position: 1 },
        { ingredient_type: 'MILK', quantity: 100, unit: 'ML', share_bps: 500, position: 2 },
      ],
    })), 'INGREDIENT_SHARE_FORBIDDEN');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [
        {
          ingredient_type: 'WATER' as unknown as RecipeIngredient['ingredient_type'],
          position: 1,
        },
      ],
    })), 'INGREDIENT_TYPE_INVALID');
  });

  it('position: целое ≥ 1, уникально в составе', () => {
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [{ ingredient_type: 'COFFEE', share_bps: 10000, position: 0 }],
    })), 'INGREDIENT_POSITION_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [{ ingredient_type: 'COFFEE', share_bps: 10000, position: -1 }],
    })), 'INGREDIENT_POSITION_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [{ ingredient_type: 'COFFEE', share_bps: 10000, position: 1.5 }],
    })), 'INGREDIENT_POSITION_INVALID');
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 10000, position: 1 },
        { ingredient_type: 'MILK', quantity: 100, unit: 'ML', position: 1 },
      ],
    })), 'INGREDIENT_POSITION_DUPLICATE');
  });

  it('сумма share_bps COFFEE-компонентов: ровно 10000 (Р-3)', () => {
    // Один COFFEE → 10000 (частный случай одного правила).
    expect(() => validateNewRecipeInput(makeInput())).not.toThrow();
    // Два COFFEE: 6000 + 4000 = 10000 — допустимо.
    expect(() => validateNewRecipeInput(makeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 6000, position: 1, label: 'Бленд А' },
        { ingredient_type: 'COFFEE', share_bps: 4000, position: 2, label: 'Бленд Б' },
      ],
    }))).not.toThrow();
    // Некорректная сумма: 6000 + 3000 = 9000.
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 6000, position: 1 },
        { ingredient_type: 'COFFEE', share_bps: 3000, position: 2 },
      ],
    })), 'COFFEE_SHARE_SUM_INVALID');
    // Превышение: 6000 + 5000 = 11000.
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 6000, position: 1 },
        { ingredient_type: 'COFFEE', share_bps: 5000, position: 2 },
      ],
    })), 'COFFEE_SHARE_SUM_INVALID');
  });

  it('недопустимый ingredient_type — INGREDIENT_TYPE_INVALID', () => {
    expectValidationCode(() => validateNewRecipeInput(makeInput({
      ingredients: [{ ingredient_type: 'WATER' as RecipeIngredient['ingredient_type'], position: 1 }],
    })), 'INGREDIENT_TYPE_INVALID');
  });
});

describe('Recipe: валидация агрегата (§2.3, §2.8)', () => {
  it('валидный агрегат проходит валидацию', () => {
    expect(() => validateRecipe(makeRecipe())).not.toThrow();
  });

  it('id: не-UUIDv7 — RECIPE_ID_INVALID (§2.3)', () => {
    // UUID v4 (version nibble '4') — формат UUID, но не v7.
    expectValidationCode(() => validateRecipe(makeRecipe({ id: '018f3b2e-7c4a-4abc-8cde-f01234567890' })), 'RECIPE_ID_INVALID');
    expectValidationCode(() => validateRecipe(makeRecipe({ id: 'not-a-uuid' })), 'RECIPE_ID_INVALID');
    expectValidationCode(() => validateRecipe(makeRecipe({ id: '' })), 'RECIPE_ID_INVALID');
  });

  it('version/status/timestamps: некорректные значения — явные коды', () => {
    expectValidationCode(() => validateRecipe(makeRecipe({ version: 0 })), 'RECIPE_VERSION_INVALID');
    expectValidationCode(() => validateRecipe(makeRecipe({ version: 1.5 })), 'RECIPE_VERSION_INVALID');
    expectValidationCode(
      () => validateRecipe(makeRecipe({ status: 'DELETED' as Recipe['status'] })),
      'RECIPE_STATUS_INVALID',
    );
    expectValidationCode(() => validateRecipe(makeRecipe({ created_at: '2026-12-25 10:00:00' })), 'RECIPE_TIMESTAMP_INVALID');
    expectValidationCode(() => validateRecipe(makeRecipe({ updated_at: 'не-время' })), 'RECIPE_TIMESTAMP_INVALID');
    expectValidationCode(() => validateRecipe(makeRecipe({ deleted_at: 'вчера' })), 'RECIPE_TIMESTAMP_INVALID');
    // deleted_at = null — валидно (агрегат не удалён).
    expect(() => validateRecipe(makeRecipe({ deleted_at: null }))).not.toThrow();
  });

  it('isUtcIsoTimestamp: формат и календарная корректность', () => {
    expect(isUtcIsoTimestamp('2026-12-25T10:00:00.000Z')).toBe(true);
    expect(isUtcIsoTimestamp('2026-12-25T10:00:00Z')).toBe(true);
    expect(isUtcIsoTimestamp('2026-12-25T10:00:00')).toBe(false);
    expect(isUtcIsoTimestamp('2026-13-45T99:99:99Z')).toBe(false);
    expect(isUtcIsoTimestamp(12345 as unknown as string)).toBe(false);
    // Невозможные календарные даты отклоняются: Date.parse нормализует их
    // в корректную дату (2026-02-31 → 2026-03-03), поэтому нужен round-trip Y/M/D.
    expect(isUtcIsoTimestamp('2026-02-31T10:00:00.000Z')).toBe(false);
    expect(isUtcIsoTimestamp('2026-02-29T10:00:00.000Z')).toBe(false); // 2026 — не високосный
    expect(isUtcIsoTimestamp('2026-04-31T10:00:00.000Z')).toBe(false); // в апреле 30 дней
    expect(isUtcIsoTimestamp('2026-12-00T10:00:00.000Z')).toBe(false); // дня 00 не существует
    // Високосный день и корректные даты проходят.
    expect(isUtcIsoTimestamp('2024-02-29T10:00:00.000Z')).toBe(true);
    expect(isUtcIsoTimestamp('2028-02-29T23:59:59.999Z')).toBe(true);
  });
});

describe('Recipe: UUIDv7 (§2.3)', () => {
  it('formatUuidV7: version 7 и variant RFC 4122 при фиксированных байтах', () => {
    const random = new Uint8Array(16).fill(0xab);
    const id = formatUuidV7(Date.UTC(2026, 11, 25, 10, 0, 0), random);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(isUuidFormat(id)).toBe(true);
  });

  it('generateUuidV7: детерминированный источник даёт валидные уникальные id', async () => {
    const randomSource = new FakeCsprng();
    const first = await generateUuidV7(randomSource, Date.parse(NOW_ISO));
    const second = await generateUuidV7(randomSource, Date.parse(NOW_ISO));
    expect(isUuidFormat(first)).toBe(true);
    expect(isUuidFormat(second)).toBe(true);
    expect(first).toMatch(/-7[0-9a-f]{3}-/);
    expect(first).not.toBe(second);
  });

  it('generateUuidV7: недостаточная длина источника — явная ошибка', async () => {
    const shortSource = { getRandomBytes: async () => new Uint8Array(8) };
    await expect(generateUuidV7(shortSource)).rejects.toThrow(/недостаточную длину/);
  });

  it('isUuidFormat: синтаксис 8-4-4-4-12', () => {
    expect(isUuidFormat(VALID_UUID_V7)).toBe(true);
    expect(isUuidFormat('018f3b2e-7c4a-7abc-8cde-f0123456789')).toBe(false);
    expect(isUuidFormat('')).toBe(false);
  });
});

describe('Recipe: жизненный цикл — чистые функции (§2.6, §2.2)', () => {
  it('createRecipe: ACTIVE, version 1, created_at = updated_at = nowIso; вход не мутируется', () => {
    const input = makeInput();
    const snapshot = JSON.parse(JSON.stringify(input));
    const recipe = createRecipe(input, { id: VALID_UUID_V7, nowIso: NOW_ISO });

    expect(recipe.status).toBe('ACTIVE');
    expect(recipe.version).toBe(1);
    expect(recipe.created_at).toBe(NOW_ISO);
    expect(recipe.updated_at).toBe(NOW_ISO);
    expect(recipe.deleted_at).toBeNull();
    expect(recipe.id).toBe(VALID_UUID_V7);
    // Входной объект не мутирован.
    expect(input).toEqual(snapshot);
    // Состав скопирован (новые объекты).
    expect(recipe.ingredients).not.toBe(input.ingredients);
    expect(recipe.ingredients).toEqual(input.ingredients);
  });

  it('createRecipe: невалидный вход и контекст — ошибки валидации', () => {
    expectValidationCode(
      () => createRecipe(makeInput({ name: '' }), { id: VALID_UUID_V7, nowIso: NOW_ISO }),
      'RECIPE_NAME_EMPTY',
    );
    expectValidationCode(
      () => createRecipe(makeInput(), { id: 'not-a-uuid', nowIso: NOW_ISO }),
      'RECIPE_ID_INVALID',
    );
    expectValidationCode(
      () => createRecipe(makeInput(), { id: VALID_UUID_V7, nowIso: '2026-12-25T10:00:00' }),
      'RECIPE_TIMESTAMP_INVALID',
    );
  });

  it('applyRecipeUpdate: правка атрибута — version + 1, updated_at обновлён', () => {
    const recipe = makeRecipe();
    const updated = applyRecipeUpdate(recipe, { attributes: { name: 'Новое имя' } }, LATER_ISO);
    expect(updated.name).toBe('Новое имя');
    expect(updated.version).toBe(2);
    expect(updated.updated_at).toBe(LATER_ISO);
    expect(updated.created_at).toBe(NOW_ISO);
    // Исходный агрегат не мутирован.
    expect(recipe.name).toBe('Тестовый рецепт');
    expect(recipe.version).toBe(1);
  });

  it('applyRecipeUpdate: null очищает необязательный атрибут; обязательный очищать нельзя', () => {
    const withExtras = makeRecipe({ description: 'Описание', water_temp_c: 92, notes: 'Заметка' });
    const cleared = applyRecipeUpdate(
      withExtras,
      { attributes: { description: null, water_temp_c: null, notes: null } },
      LATER_ISO,
    );
    expect(cleared.description).toBeUndefined();
    expect(cleared.water_temp_c).toBeUndefined();
    expect(cleared.notes).toBeUndefined();
    expect(cleared.version).toBe(2);

    const required = { attributes: { name: null } } as never;
    expectValidationCode(
      () => applyRecipeUpdate(makeRecipe(), required, LATER_ISO),
      'RECIPE_NAME_EMPTY',
    );
  });

  it('applyRecipeUpdate: смена method_code перепроверяет method_params по новому методу', () => {
    const espresso = makeRecipe({
      method_code: 'brew_method_espresso',
      method_params: { yield_g: 36 },
    });
    // Смена на не-эспрессо метод: yield_g не описан дескриптором → отклонено.
    expectValidationCode(
      () => applyRecipeUpdate(espresso, { attributes: { method_code: 'brew_method_v60' } }, LATER_ISO),
      'METHOD_PARAMS_INVALID',
    );
    // Смена на рычажный эспрессо: yield_g допустим.
    const lever = applyRecipeUpdate(
      espresso,
      { attributes: { method_code: 'brew_method_manual-lever-espresso' } },
      LATER_ISO,
    );
    expect(lever.method_code).toBe('brew_method_manual-lever-espresso');
    expect(lever.method_params).toEqual({ yield_g: 36 });
  });

  it('applyRecipeUpdate: замена состава валидируется целиком', () => {
    const recipe = makeRecipe();
    const replaced = applyRecipeUpdate(recipe, {
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 7000, position: 1 },
        { ingredient_type: 'COFFEE', share_bps: 3000, position: 2 },
        { ingredient_type: 'MILK', quantity: 100, unit: 'ML', position: 3 },
      ],
    }, LATER_ISO);
    expect(replaced.ingredients).toHaveLength(3);
    expect(replaced.version).toBe(2);
    // Некорректная замена (сумма bps ≠ 10000) — ошибка, агрегат не меняется.
    expectValidationCode(() => applyRecipeUpdate(recipe, {
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 6000, position: 1 },
        { ingredient_type: 'COFFEE', share_bps: 3000, position: 2 },
      ],
    }, LATER_ISO), 'COFFEE_SHARE_SUM_INVALID');
  });

  it('applyRecipeUpdate: пустые изменения — no-op (version/updated_at не меняются)', () => {
    const recipe = makeRecipe();
    const unchanged = applyRecipeUpdate(recipe, {}, LATER_ISO);
    expect(unchanged.version).toBe(1);
    expect(unchanged.updated_at).toBe(NOW_ISO);
    const emptyAttributes = applyRecipeUpdate(recipe, { attributes: {} }, LATER_ISO);
    expect(emptyAttributes.version).toBe(1);
  });

  it('copyRecipe: новый id, version 1, ACTIVE; атрибуты и состав скопированы', () => {
    const source = makeRecipe({
      description: 'Описание',
      water_temp_c: 92,
      method_code: 'brew_method_espresso',
      method_params: { yield_g: 36 },
      ingredients: [
        { ingredient_type: 'COFFEE', share_bps: 10000, position: 1, label: 'Бленд' },
      ],
    });
    const copyId = '018f3b2e-7c4a-7abd-8cde-ffffffffffff';
    const copy = copyRecipe(source, { id: copyId, nowIso: LATER_ISO });

    expect(copy.id).toBe(copyId);
    expect(copy.id).not.toBe(source.id);
    expect(copy.version).toBe(1);
    expect(copy.status).toBe('ACTIVE');
    expect(copy.created_at).toBe(LATER_ISO);
    expect(copy.deleted_at).toBeNull();
    expect(copy.name).toBe(source.name);
    expect(copy.description).toBe(source.description);
    expect(copy.water_temp_c).toBe(source.water_temp_c);
    expect(copy.method_params).toEqual({ yield_g: 36 });
    expect(copy.ingredients).toEqual(source.ingredients);
    // Поле copied_from не вводится (§2.6: связи не сохраняется).
    expect(copy).not.toHaveProperty('copied_from');
    // Копия ARCHIVED-рецепта — тоже ACTIVE (новый агрегат).
    const archivedCopy = copyRecipe(makeRecipe({ status: 'ARCHIVED' }), { id: copyId, nowIso: LATER_ISO });
    expect(archivedCopy.status).toBe('ACTIVE');
  });

  it('copyRecipe: удалённый (tombstone) рецепт не копируется', () => {
    const deleted = makeRecipe({ deleted_at: LATER_ISO });
    expectValidationCode(
      () => copyRecipe(deleted, { id: VALID_UUID_V7, nowIso: LATER_ISO }),
      'RECIPE_ALREADY_DELETED',
    );
  });

  it('archiveRecipe: ACTIVE → ARCHIVED, version + 1, updated_at', () => {
    const archived = archiveRecipe(makeRecipe(), LATER_ISO);
    expect(archived.status).toBe('ARCHIVED');
    expect(archived.version).toBe(2);
    expect(archived.updated_at).toBe(LATER_ISO);
    expect(archived.created_at).toBe(NOW_ISO);
  });

  it('archiveRecipe/restoreRecipe: недопустимый переход — RECIPE_INVALID_TRANSITION', () => {
    expectValidationCode(
      () => archiveRecipe(makeRecipe({ status: 'ARCHIVED' }), LATER_ISO),
      'RECIPE_INVALID_TRANSITION',
    );
    expectValidationCode(
      () => restoreRecipe(makeRecipe({ status: 'ACTIVE' }), LATER_ISO),
      'RECIPE_INVALID_TRANSITION',
    );
  });

  it('restoreRecipe: ARCHIVED → ACTIVE, version + 1, updated_at', () => {
    const restored = restoreRecipe(makeRecipe({ status: 'ARCHIVED', version: 3 }), LATER_ISO);
    expect(restored.status).toBe('ACTIVE');
    expect(restored.version).toBe(4);
    expect(restored.updated_at).toBe(LATER_ISO);
  });

  it('markRecipeDeleted: tombstone deleted_at, version + 1, status не меняется', () => {
    const deleted = markRecipeDeleted(makeRecipe(), LATER_ISO);
    expect(deleted.deleted_at).toBe(LATER_ISO);
    expect(deleted.version).toBe(2);
    expect(deleted.updated_at).toBe(LATER_ISO);
    expect(deleted.status).toBe('ACTIVE');
  });

  it('tombstone-рецепт: повторное удаление и любые переходы — RECIPE_ALREADY_DELETED', () => {
    const deleted = makeRecipe({ deleted_at: LATER_ISO });
    expectValidationCode(() => markRecipeDeleted(deleted, LATER_ISO), 'RECIPE_ALREADY_DELETED');
    expectValidationCode(() => applyRecipeUpdate(deleted, { attributes: { name: 'X' } }, LATER_ISO), 'RECIPE_ALREADY_DELETED');
    expectValidationCode(() => archiveRecipe(deleted, LATER_ISO), 'RECIPE_ALREADY_DELETED');
    expectValidationCode(() => restoreRecipe(deleted, LATER_ISO), 'RECIPE_ALREADY_DELETED');
  });
});