/**
 * Тесты доменной валидации и жизненного цикла BrewSession (RB-BS1).
 *
 * Чистые доменные функции без обращения к БД: валидация входа/контекста/
 * хранимых записей, B-3 (total_dose), B-6 (доступность рецепта), B-7/B-8
 * (отмена), B-13 (согласованность сессии и снимка), D1 (неизменяемый
 * снимок), UP-1 (целые граммы/°C).
 */
import {
  assertRecipeEligibleForBrew,
  computeDefaultTotalDose,
  validateNewBrewSessionInput,
  validateBrewSessionCreationContext,
  validateBrewSession,
  validateRecipeSnapshot,
  assertSessionSnapshotConsistency,
  validateNewBrewVoidInput,
  validateBrewVoidContext,
  validateBrewVoid,
  deriveVoidedState,
  BrewSessionValidationError,
} from '../src/domain/brew-session/validation';
import { createBrewSession, voidBrewSession } from '../src/domain/brew-session/brew-session-lifecycle';
import type { Recipe } from '../src/domain/recipe/types';
import type {
  BrewSession,
  BrewSessionCreationContext,
  NewBrewSessionInput,
  NewBrewVoidInput,
  RecipeSnapshot,
} from '../src/domain/brew-session/types';

/** Валидный UUIDv7 (version nibble '7', variant '8'). */
const UUID_V7_A = '018f3b2e-7c4a-7abc-8cde-f01234567890';
const UUID_V7_B = '018f3b2e-7c4a-7abc-8cde-f01234567891';
const UUID_V7_C = '018f3b2e-7c4a-7abc-8cde-f01234567892';
const UUID_V7_D = '018f3b2e-7c4a-7abc-8cde-f01234567893';
/** UUID v4 — device_id (формат версии не ограничен, B-11). */
const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440000';
const NOW_ISO = '2026-12-25T10:00:00.000Z';

/** Валидный ACTIVE-рецепт (фикстура). */
function makeRecipe(overrides: Partial<Recipe> = {}): Recipe {
  return {
    id: UUID_V7_A,
    name: 'Эфиопия натуральная',
    method_code: 'brew_method_v60',
    dose_per_serving_g: 18,
    status: 'ACTIVE',
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
    version: 1,
    default_servings: 2,
    water_ml: 240,
    brew_time_s: 30,
    water_temp_c: 93,
    grind_size: 'MEDIUM_FINE',
    deleted_at: null,
    ingredients: [
      { ingredient_type: 'COFFEE', share_bps: 10000, position: 1, label: 'Эфиопия' },
      { ingredient_type: 'MILK', quantity: 100, unit: 'ML', position: 2 },
    ],
    ...overrides,
  };
}

/** Валидный вход создания сессии. */
function makeInput(overrides: Partial<NewBrewSessionInput> = {}): NewBrewSessionInput {
  return {
    recipe_id: UUID_V7_A,
    servings_count: 2,
    occurred_at: NOW_ISO,
    device_id: DEVICE_ID,
    lot_allocations: [],
    ...overrides,
  };
}

/** Валидный контекст создания. */
function makeContext(overrides: Partial<BrewSessionCreationContext> = {}): BrewSessionCreationContext {
  return {
    sessionId: UUID_V7_B,
    opId: UUID_V7_C,
    snapshotId: UUID_V7_D,
    nowIso: NOW_ISO,
    ...overrides,
  };
}

/** Валидная сессия (хранимая запись). */
function makeSession(overrides: Partial<BrewSession> = {}): BrewSession {
  return {
    id: UUID_V7_B,
    op_id: UUID_V7_C,
    recipe_id: UUID_V7_A,
    method_code: 'brew_method_v60',
    servings_count: 2,
    total_dose: 36,
    occurred_at: NOW_ISO,
    created_at: NOW_ISO,
    device_id: DEVICE_ID,
    rating: null,
    notes: null,
    photo_ref: null,
    actual_brew_time_s: null,
    actual_yield_g: null,
    calculated_cost: null,
    ...overrides,
  };
}

/** Валидный снимок (хранимая запись). */
function makeSnapshot(overrides: Partial<RecipeSnapshot> = {}): RecipeSnapshot {
  return {
    id: UUID_V7_D,
    brew_session_id: UUID_V7_B,
    recipe_id: UUID_V7_A,
    recipe_version: 1,
    name: 'Эфиопия натуральная',
    method_code: 'brew_method_v60',
    method_display_name: 'V60 / pour-over',
    dose_per_serving_g: 18,
    water_ml: 240,
    brew_time_s: 30,
    water_temp_c: 93,
    grind_size: 'MEDIUM_FINE',
    method_params: null,
    description: null,
    notes: null,
    created_at: NOW_ISO,
    ingredients: [
      { ingredient_type: 'COFFEE', share_bps: 10000, position: 1, label: 'Эфиопия' },
      { ingredient_type: 'MILK', quantity: 100, unit: 'ML', position: 2 },
    ],
    ...overrides,
  };
}

/** Ожидает ошибку валидации с указанным кодом. */
function expectValidationError(fn: () => unknown, code: string): void {
  let caught: unknown = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BrewSessionValidationError);
  expect((caught as BrewSessionValidationError).code).toBe(code);
}

describe('assertRecipeEligibleForBrew (B-6)', () => {
  it('ACTIVE-рецепт без tombstone допустим', () => {
    expect(() => assertRecipeEligibleForBrew(makeRecipe())).not.toThrow();
  });

  it('ARCHIVED-рецепт отклоняется: RECIPE_NOT_ACTIVE', () => {
    expectValidationError(() => assertRecipeEligibleForBrew(makeRecipe({ status: 'ARCHIVED' })), 'RECIPE_NOT_ACTIVE');
  });

  it('рецепт с tombstone отклоняется: RECIPE_DELETED', () => {
    expectValidationError(
      () => assertRecipeEligibleForBrew(makeRecipe({ deleted_at: '2026-12-25T12:00:00.000Z' })),
      'RECIPE_DELETED',
    );
  });
});

describe('computeDefaultTotalDose (B-3, UP-1)', () => {
  it('total_dose = dose_per_serving_g × servings_count (без ×1000)', () => {
    expect(computeDefaultTotalDose(makeRecipe(), 2)).toBe(36);
    expect(computeDefaultTotalDose(makeRecipe({ dose_per_serving_g: 15 }), 3)).toBe(45);
    expect(computeDefaultTotalDose(makeRecipe({ dose_per_serving_g: 1 }), 1)).toBe(1);
  });
});

describe('validateNewBrewSessionInput', () => {
  it('валидный вход проходит', () => {
    expect(() => validateNewBrewSessionInput(makeInput())).not.toThrow();
  });

  it('recipe_id не UUIDv7 → RECIPE_ID_INVALID', () => {
    expectValidationError(() => validateNewBrewSessionInput(makeInput({ recipe_id: 'not-a-uuid' })), 'RECIPE_ID_INVALID');
    // UUID v4 (не v7) также отклоняется: идентификатор рецепта — UUIDv7 (N-9).
    expectValidationError(
      () => validateNewBrewSessionInput(makeInput({ recipe_id: '550e8400-e29b-41d4-a716-446655440000' })),
      'RECIPE_ID_INVALID',
    );
  });

  it('device_id не UUID → DEVICE_ID_INVALID', () => {
    expectValidationError(() => validateNewBrewSessionInput(makeInput({ device_id: '' })), 'DEVICE_ID_INVALID');
  });

  it('servings_count: 0, отрицательное, float → SERVINGS_COUNT_INVALID', () => {
    expectValidationError(() => validateNewBrewSessionInput(makeInput({ servings_count: 0 })), 'SERVINGS_COUNT_INVALID');
    expectValidationError(() => validateNewBrewSessionInput(makeInput({ servings_count: -1 })), 'SERVINGS_COUNT_INVALID');
    expectValidationError(() => validateNewBrewSessionInput(makeInput({ servings_count: 1.5 })), 'SERVINGS_COUNT_INVALID');
  });

  it('occurred_at не UTC ISO-8601 → TIMESTAMP_INVALID (B-11)', () => {
    expectValidationError(() => validateNewBrewSessionInput(makeInput({ occurred_at: '2026-12-25T10:00:00' })), 'TIMESTAMP_INVALID');
    expectValidationError(() => validateNewBrewSessionInput(makeInput({ occurred_at: 'вчера' })), 'TIMESTAMP_INVALID');
  });

  it('rating: 0 и float → RATING_INVALID; отсутствие допустимо', () => {
    expectValidationError(() => validateNewBrewSessionInput(makeInput({ rating: 0 })), 'RATING_INVALID');
    expectValidationError(() => validateNewBrewSessionInput(makeInput({ rating: 4.5 })), 'RATING_INVALID');
    expect(() => validateNewBrewSessionInput(makeInput({ rating: 5 }))).not.toThrow();
  });

  it('total_dose: 0 и float → TOTAL_DOSE_INVALID; отсутствие допустимо (B-3)', () => {
    expectValidationError(() => validateNewBrewSessionInput(makeInput({ total_dose: 0 })), 'TOTAL_DOSE_INVALID');
    expectValidationError(() => validateNewBrewSessionInput(makeInput({ total_dose: 18.5 })), 'TOTAL_DOSE_INVALID');
    expect(() => validateNewBrewSessionInput(makeInput())).not.toThrow();
  });

  it('actual_brew_time_s/actual_yield_g: 0 и float → свои коды (UP-1)', () => {
    expectValidationError(() => validateNewBrewSessionInput(makeInput({ actual_brew_time_s: 0 })), 'ACTUAL_BREW_TIME_S_INVALID');
    expectValidationError(() => validateNewBrewSessionInput(makeInput({ actual_yield_g: 36.5 })), 'ACTUAL_YIELD_G_INVALID');
  });
});

describe('validateBrewSessionCreationContext', () => {
  it('валидный контекст проходит', () => {
    expect(() => validateBrewSessionCreationContext(makeContext())).not.toThrow();
  });

  it('sessionId не UUIDv7 → BREW_SESSION_ID_INVALID', () => {
    expectValidationError(
      () => validateBrewSessionCreationContext(makeContext({ sessionId: '550e8400-e29b-41d4-a716-446655440000' })),
      'BREW_SESSION_ID_INVALID',
    );
  });

  it('opId не UUIDv7 → OP_ID_INVALID', () => {
    expectValidationError(() => validateBrewSessionCreationContext(makeContext({ opId: 'x' })), 'OP_ID_INVALID');
  });

  it('snapshotId не UUIDv7 → SNAPSHOT_ID_INVALID', () => {
    expectValidationError(() => validateBrewSessionCreationContext(makeContext({ snapshotId: '' })), 'SNAPSHOT_ID_INVALID');
  });

  it('nowIso не UTC ISO-8601 → TIMESTAMP_INVALID', () => {
    expectValidationError(() => validateBrewSessionCreationContext(makeContext({ nowIso: '2026-12-25' })), 'TIMESTAMP_INVALID');
  });
});

describe('validateBrewSession', () => {
  it('валидная сессия проходит', () => {
    expect(() => validateBrewSession(makeSession())).not.toThrow();
  });

  it('неизвестный method_code → METHOD_CODE_UNKNOWN (§2.5)', () => {
    expectValidationError(() => validateBrewSession(makeSession({ method_code: 'brew_method_unknown' })), 'METHOD_CODE_UNKNOWN');
  });

  it('total_dose 0 → TOTAL_DOSE_INVALID (UP-1)', () => {
    expectValidationError(() => validateBrewSession(makeSession({ total_dose: 0 })), 'TOTAL_DOSE_INVALID');
  });

  it('occurred_at/created_at невалидны → TIMESTAMP_INVALID', () => {
    expectValidationError(() => validateBrewSession(makeSession({ occurred_at: 'nope' })), 'TIMESTAMP_INVALID');
    expectValidationError(() => validateBrewSession(makeSession({ created_at: 'nope' })), 'TIMESTAMP_INVALID');
  });

  it('device_id не UUID → DEVICE_ID_INVALID', () => {
    expectValidationError(() => validateBrewSession(makeSession({ device_id: 'device-1' })), 'DEVICE_ID_INVALID');
  });
});

describe('validateRecipeSnapshot (D1, UP-1)', () => {
  it('валидный снимок проходит', () => {
    expect(() => validateRecipeSnapshot(makeSnapshot())).not.toThrow();
  });

  it('пустое имя → SNAPSHOT_NAME_EMPTY (R1)', () => {
    expectValidationError(() => validateRecipeSnapshot(makeSnapshot({ name: '' })), 'SNAPSHOT_NAME_EMPTY');
  });

  it('пустое method_display_name → SNAPSHOT_METHOD_DISPLAY_NAME_EMPTY (N-4)', () => {
    expectValidationError(
      () => validateRecipeSnapshot(makeSnapshot({ method_display_name: '' })),
      'SNAPSHOT_METHOD_DISPLAY_NAME_EMPTY',
    );
  });

  it('dose_per_serving_g: 0 и float → DOSE_PER_SERVING_G_INVALID', () => {
    expectValidationError(() => validateRecipeSnapshot(makeSnapshot({ dose_per_serving_g: 0 })), 'DOSE_PER_SERVING_G_INVALID');
    expectValidationError(() => validateRecipeSnapshot(makeSnapshot({ dose_per_serving_g: 18.5 })), 'DOSE_PER_SERVING_G_INVALID');
  });

  it('water_temp_c: 0..100 включительно; -1, 101, float → WATER_TEMP_C_INVALID (UP-1)', () => {
    expect(() => validateRecipeSnapshot(makeSnapshot({ water_temp_c: 0 }))).not.toThrow();
    expect(() => validateRecipeSnapshot(makeSnapshot({ water_temp_c: 100 }))).not.toThrow();
    expectValidationError(() => validateRecipeSnapshot(makeSnapshot({ water_temp_c: -1 })), 'WATER_TEMP_C_INVALID');
    expectValidationError(() => validateRecipeSnapshot(makeSnapshot({ water_temp_c: 101 })), 'WATER_TEMP_C_INVALID');
    expectValidationError(() => validateRecipeSnapshot(makeSnapshot({ water_temp_c: 92.5 })), 'WATER_TEMP_C_INVALID');
  });

  it('grind_size: неизвестное значение → GRIND_SIZE_INVALID', () => {
    expectValidationError(
      () => validateRecipeSnapshot(makeSnapshot({ grind_size: 'EXTRA_FINE' as never })),
      'GRIND_SIZE_INVALID',
    );
  });

  it('состав COFFEE без share_bps → SNAPSHOT_INGREDIENT_INVALID с сохранением кода', () => {
    let caught: unknown = null;
    try {
      validateRecipeSnapshot(makeSnapshot({
        ingredients: [{ ingredient_type: 'COFFEE', position: 1 }],
      }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BrewSessionValidationError);
    const validationError = caught as BrewSessionValidationError;
    expect(validationError.code).toBe('SNAPSHOT_INGREDIENT_INVALID');
    expect(validationError.details['recipe_code']).toBeDefined();
  });

  it('method_params: неопи́санный ключ → METHOD_PARAMS_INVALID; corrupt-режим → METHOD_PARAMS_CORRUPT', () => {
    // v60 не имеет дескрипторов: любой ключ незнаком (§2.5).
    expectValidationError(
      () => validateRecipeSnapshot(makeSnapshot({ method_params: { yield_g: 36 } })),
      'METHOD_PARAMS_INVALID',
    );
    expectValidationError(
      () => validateRecipeSnapshot(makeSnapshot({ method_params: { yield_g: 36 } }), { corruptMethodParams: true }),
      'METHOD_PARAMS_CORRUPT',
    );
  });
});

describe('assertSessionSnapshotConsistency (B-13, B-11)', () => {
  it('согласованные сессия и снимок проходят', () => {
    expect(() => assertSessionSnapshotConsistency(makeSession(), makeSnapshot())).not.toThrow();
  });

  it('method_code снимка ≠ method_code сессии → METHOD_CODE_MISMATCH (B-13)', () => {
    expectValidationError(
      () => assertSessionSnapshotConsistency(makeSession(), makeSnapshot({ method_code: 'brew_method_chemex' })),
      'METHOD_CODE_MISMATCH',
    );
  });

  it('recipe_id снимка ≠ recipe_id сессии → RECIPE_ID_INVALID', () => {
    expectValidationError(
      () => assertSessionSnapshotConsistency(makeSession(), makeSnapshot({ recipe_id: UUID_V7_C })),
      'RECIPE_ID_INVALID',
    );
  });

  it('created_at снимка ≠ created_at сессии → SNAPSHOT_CREATED_AT_MISMATCH (B-11)', () => {
    expectValidationError(
      () => assertSessionSnapshotConsistency(makeSession(), makeSnapshot({ created_at: '2026-12-25T11:00:00.000Z' })),
      'SNAPSHOT_CREATED_AT_MISMATCH',
    );
  });
});

describe('createBrewSession (B-1, B-3, B-6, D1)', () => {
  it('создаёт сессию и снимок; total_dose по умолчанию = dose × servings (B-3)', () => {
    const result = createBrewSession(makeRecipe(), makeInput(), makeContext());
    expect(result.session.total_dose).toBe(36);
    expect(result.session.method_code).toBe('brew_method_v60');
    expect(result.session.created_at).toBe(NOW_ISO);
    expect(result.snapshot.name).toBe('Эфиопия натуральная');
    expect(result.snapshot.method_display_name).toBe('V60 / pour-over');
    expect(result.snapshot.recipe_version).toBe(1);
    expect(result.snapshot.brew_session_id).toBe(UUID_V7_B);
  });

  it('ручное исправление total_dose перекрывает произведение (N-13/RB-BS1)', () => {
    const result = createBrewSession(makeRecipe(), makeInput({ total_dose: 40 }), makeContext());
    expect(result.session.total_dose).toBe(40);
  });

  it('снимок — независимая копия состава (D1)', () => {
    const recipe = makeRecipe();
    const result = createBrewSession(recipe, makeInput(), makeContext());
    expect(result.snapshot.ingredients).not.toBe(recipe.ingredients);
    expect(result.snapshot.ingredients[0]).not.toBe(recipe.ingredients[0]);
    expect(result.snapshot.ingredients).toEqual(recipe.ingredients);
  });

  it('ARCHIVED-рецепт → RECIPE_NOT_ACTIVE (B-6)', () => {
    expectValidationError(
      () => createBrewSession(makeRecipe({ status: 'ARCHIVED' }), makeInput(), makeContext()),
      'RECIPE_NOT_ACTIVE',
    );
  });

  it('рецепт с tombstone → RECIPE_DELETED (B-6)', () => {
    expectValidationError(
      () => createBrewSession(makeRecipe({ deleted_at: NOW_ISO }), makeInput(), makeContext()),
      'RECIPE_DELETED',
    );
  });

  it('input.recipe_id ≠ recipe.id → RECIPE_ID_INVALID', () => {
    expectValidationError(
      () => createBrewSession(makeRecipe(), makeInput({ recipe_id: UUID_V7_C }), makeContext()),
      'RECIPE_ID_INVALID',
    );
  });
});

describe('voidBrewSession (BREW_VOID, B-7, B-8, D1)', () => {
  it('создаёт событие отмены: correction_of = op_id сессии, оригинал не изменяется', () => {
    const session = makeSession();
    const voidEvent = voidBrewSession(session, { occurred_at: '2026-12-25T11:00:00.000Z', device_id: DEVICE_ID }, {
      opId: UUID_V7_D,
    });
    expect(voidEvent.correction_of).toBe(session.op_id);
    expect(voidEvent.brew_session_id).toBe(session.id);
    expect(voidEvent.occurred_at).toBe('2026-12-25T11:00:00.000Z');
    expect(voidEvent.reason).toBeNull();
    // B-8: оригинальная сессия не мутируется.
    expect(session).toEqual(makeSession());
  });

  it('B-7: op_id события = op_id сессии → BREW_VOID_OP_ID_INVALID', () => {
    expectValidationError(
      () => voidBrewSession(makeSession(), { occurred_at: NOW_ISO, device_id: DEVICE_ID }, {
        opId: UUID_V7_C, // совпадает с session.op_id
      }),
      'BREW_VOID_OP_ID_INVALID',
    );
  });

  it('валидация входа отмены: device_id/occurred_at/reason', () => {
    expectValidationError(
      () => voidBrewSession(makeSession(), { occurred_at: NOW_ISO, device_id: 'bad' }, { opId: UUID_V7_D }),
      'BREW_VOID_DEVICE_ID_INVALID',
    );
    expectValidationError(
      () => voidBrewSession(makeSession(), { occurred_at: 'nope', device_id: DEVICE_ID }, { opId: UUID_V7_D }),
      'BREW_VOID_TIMESTAMP_INVALID',
    );
    expectValidationError(
      () => voidBrewSession(makeSession(), { occurred_at: NOW_ISO, device_id: DEVICE_ID, reason: 42 as never }, { opId: UUID_V7_D }),
      'TEXT_FIELD_INVALID',
    );
  });

  it('validateNewBrewVoidInput/validateBrewVoidContext — отдельные проверки входа', () => {
    expect(() => validateNewBrewVoidInput({ occurred_at: NOW_ISO, device_id: DEVICE_ID })).not.toThrow();
    expect(() => validateBrewVoidContext({ opId: UUID_V7_D })).not.toThrow();
    expectValidationError(() => validateBrewVoidContext({ opId: 'bad' }), 'BREW_VOID_OP_ID_INVALID');
  });

  it('validateBrewVoid — хранимое событие: корректное и повреждённое', () => {
    const voidEvent = voidBrewSession(makeSession(), { occurred_at: NOW_ISO, device_id: DEVICE_ID }, {
      opId: UUID_V7_D,
    });
    expect(() => validateBrewVoid(voidEvent)).not.toThrow();
    expectValidationError(
      () => validateBrewVoid({ ...voidEvent, op_id: 'not-uuid' }),
      'BREW_VOID_OP_ID_INVALID',
    );
  });
});

describe('deriveVoidedState (B-8)', () => {
  it('сессия без отмены: null', () => {
    expect(deriveVoidedState(makeSession(), [])).toBeNull();
  });

  it('сессия с совпадающим correction_of: возвращает occurred_at отмены', () => {
    const session = makeSession();
    const voidEvent = voidBrewSession(session, { occurred_at: '2026-12-25T11:00:00.000Z', device_id: DEVICE_ID }, {
      opId: UUID_V7_D,
    });
    expect(deriveVoidedState(session, [voidEvent])).toBe('2026-12-25T11:00:00.000Z');
  });

  it('чужое событие отмены (другой op_id) игнорируется', () => {
    const session = makeSession();
    expect(deriveVoidedState(session, [{
      op_id: UUID_V7_D,
      correction_of: '018f3b2e-7c4a-7abc-8cde-f01234567899',
      brew_session_id: UUID_V7_B,
      occurred_at: NOW_ISO,
      device_id: DEVICE_ID,
      reason: null,
    }])).toBeNull();
  });
});