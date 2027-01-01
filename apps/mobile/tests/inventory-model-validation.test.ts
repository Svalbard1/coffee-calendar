/**
 * Тесты domain-слоя Inventory (RB-INV1, план §4): валидация входов и
 * агрегатов (UUIDv7 id/op_id/lot_id — N-9; device_id — UUID B-11; целые
 * граммы UP-1; деньги — целые minor units И-13; знак × тип §1.4;
 * note для MOVEMENT_ADJUSTMENT; correction_of для MOVEMENT_VOID;
 * UTC-дата И-14; version ≥ 1), lifecycle-операции (create/update/
 * tombstone/movement/void/calculateBalance), цепочка компенсаций.
 */
import {
  calculateBalance,
  createCoffeeLot,
  createInventoryMovement,
  deleteCoffeeLot,
  updateCoffeeLot,
  voidInventoryMovement,
} from '../src/domain/inventory/inventory-lifecycle';
import type {
  CoffeeLot,
  InventoryMovement,
  NewCoffeeLotInput,
  NewInventoryMovementInput,
  NewInventoryVoidInput,
} from '../src/domain/inventory/types';
import {
  InventoryValidationError,
  validateCoffeeLot,
  validateInventoryMovement,
} from '../src/domain/inventory/validation';

const LOT_ID = '018f3b2e-7c4a-7abc-8cde-f01234567890';
const OP_ID = '018f3b2e-7c4a-7abc-8cde-f01234567891';
const OP_ID_2 = '018f3b2e-7c4a-7abc-8cde-f01234567892';
const NOW_ISO = '2026-12-26T10:00:00.000Z';
const LATER_ISO = '2026-12-26T11:00:00.000Z';
// B-11: device_id — UUID любой версии (устройство не генерирует UUIDv7).
const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440000';

function makeLotInput(overrides: Partial<NewCoffeeLotInput> = {}): NewCoffeeLotInput {
  return {
    name: 'Партия Эфиопия',
    purchase_weight_g: 1000,
    purchase_price: 120000,
    currency: 'RUB',
    purchased_at: NOW_ISO,
    ...overrides,
  };
}

function makeMovementInput(
  overrides: Partial<NewInventoryMovementInput> = {},
): NewInventoryMovementInput {
  return {
    lot_id: LOT_ID,
    type: 'MOVEMENT_PURCHASE',
    quantity_grams: 1000,
    occurred_at: NOW_ISO,
    device_id: DEVICE_ID,
    ...overrides,
  };
}

function makeVoidInput(overrides: Partial<NewInventoryVoidInput> = {}): NewInventoryVoidInput {
  return {
    quantity_grams: -1000,
    occurred_at: LATER_ISO,
    device_id: DEVICE_ID,
    ...overrides,
  };
}

/** Ожидает InventoryValidationError с ожидаемым кодом. */
async function expectValidationCode(
  run: () => unknown,
  code: string,
): Promise<void> {
  let error: unknown;
  try {
    run();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(InventoryValidationError);
  expect((error as InventoryValidationError).code).toBe(code);
}

describe('createCoffeeLot: валидация входа и контекста', () => {
  it('создаёт партию: version = 1, deleted_at = null, discount/shipping по умолчанию 0', () => {
    const lot = createCoffeeLot(makeLotInput(), { lotId: LOT_ID, nowIso: NOW_ISO });
    expect(lot.id).toBe(LOT_ID);
    expect(lot.version).toBe(1);
    expect(lot.deleted_at).toBeNull();
    expect(lot.discount).toBe(0);
    expect(lot.shipping).toBe(0);
    expect(lot.updated_at).toBe(NOW_ISO);
    expect(lot.purchase_price).toBe(120000);
    expect(lot.currency).toBe('RUB');
  });

  it('name: пустая и состоящая из пробелов строки отклоняются', async () => {
    await expectValidationCode(
      () => createCoffeeLot(makeLotInput({ name: '' }), { lotId: LOT_ID, nowIso: NOW_ISO }),
      'LOT_NAME_INVALID',
    );
    await expectValidationCode(
      () => createCoffeeLot(makeLotInput({ name: '   ' }), { lotId: LOT_ID, nowIso: NOW_ISO }),
      'LOT_NAME_INVALID',
    );
  });

  it('purchase_weight_g: 0, отрицательное, float и не-число отклоняются (UP-1)', async () => {
    for (const weight of [0, -100, 1.5, Number.NaN, '1000']) {
      await expectValidationCode(
        () => createCoffeeLot(
          makeLotInput({ purchase_weight_g: weight as number }),
          { lotId: LOT_ID, nowIso: NOW_ISO },
        ),
        'LOT_WEIGHT_INVALID',
      );
    }
  });

  it('purchase_price: отрицательное и float отклоняются (И-13)', async () => {
    await expectValidationCode(
      () => createCoffeeLot(makeLotInput({ purchase_price: -1 }), { lotId: LOT_ID, nowIso: NOW_ISO }),
      'LOT_PRICE_INVALID',
    );
    await expectValidationCode(
      () => createCoffeeLot(makeLotInput({ purchase_price: 1.5 }), { lotId: LOT_ID, nowIso: NOW_ISO }),
      'LOT_PRICE_INVALID',
    );
  });

  it('discount/shipping: отрицательные значения отклоняются (И-13)', async () => {
    await expectValidationCode(
      () => createCoffeeLot(makeLotInput({ discount: -1 }), { lotId: LOT_ID, nowIso: NOW_ISO }),
      'LOT_DISCOUNT_INVALID',
    );
    await expectValidationCode(
      () => createCoffeeLot(makeLotInput({ shipping: -0.5 }), { lotId: LOT_ID, nowIso: NOW_ISO }),
      'LOT_SHIPPING_INVALID',
    );
  });

  it('currency: не-ISO 4217 отклоняется (строчные, короткий/длинный код)', async () => {
    for (const currency of ['rub', 'RU', 'RUBX', '123', '']) {
      await expectValidationCode(
        () => createCoffeeLot(makeLotInput({ currency }), { lotId: LOT_ID, nowIso: NOW_ISO }),
        'LOT_CURRENCY_INVALID',
      );
    }
  });

  it('purchased_at: не-UTC и не-ISO отклоняются (И-14)', async () => {
    for (const purchasedAt of ['2026-12-26T10:00:00', '2026-12-26 10:00:00Z', 'вчера', '']) {
      await expectValidationCode(
        () => createCoffeeLot(makeLotInput({ purchased_at: purchasedAt }), { lotId: LOT_ID, nowIso: NOW_ISO }),
        'LOT_PURCHASED_AT_INVALID',
      );
    }
  });

  it('контекст: lotId не-UUIDv7 (включая UUIDv4) и не-UTC nowIso отклоняются', async () => {
    await expectValidationCode(
      () => createCoffeeLot(makeLotInput(), { lotId: DEVICE_ID, nowIso: NOW_ISO }),
      'LOT_ID_INVALID',
    );
    await expectValidationCode(
      () => createCoffeeLot(makeLotInput(), { lotId: 'не-uuid', nowIso: NOW_ISO }),
      'LOT_ID_INVALID',
    );
    await expectValidationCode(
      () => createCoffeeLot(makeLotInput(), { lotId: LOT_ID, nowIso: '2026-12-26T10:00:00' }),
      'LOT_TIMESTAMP_INVALID',
    );
  });
});

describe('updateCoffeeLot/deleteCoffeeLot: мутации класса A', () => {
  it('update: изменяется только name; version инкрементируется; purchase-факты неизменны (N-12)', () => {
    const lot = createCoffeeLot(
      makeLotInput({ purchase_price: 120000, discount: 500, shipping: 300 }),
      { lotId: LOT_ID, nowIso: NOW_ISO },
    );
    const updated = updateCoffeeLot(lot, { name: 'Новое имя' }, { nowIso: LATER_ISO });
    expect(updated.name).toBe('Новое имя');
    expect(updated.version).toBe(2);
    expect(updated.updated_at).toBe(LATER_ISO);
    expect(updated.purchase_price).toBe(120000);
    expect(updated.discount).toBe(500);
    expect(updated.shipping).toBe(300);
    expect(updated.purchase_weight_g).toBe(1000);
    expect(updated.purchased_at).toBe(NOW_ISO);
    expect(updated.deleted_at).toBeNull();
  });

  it('update: пустое имя отклоняется', async () => {
    const lot = createCoffeeLot(makeLotInput(), { lotId: LOT_ID, nowIso: NOW_ISO });
    await expectValidationCode(
      () => updateCoffeeLot(lot, { name: '' }, { nowIso: LATER_ISO }),
      'LOT_NAME_INVALID',
    );
  });

  it('delete: tombstone deleted_at = время удаления; version инкрементируется; поля сохранены (И-7)', () => {
    const lot = createCoffeeLot(makeLotInput(), { lotId: LOT_ID, nowIso: NOW_ISO });
    const deleted = deleteCoffeeLot(lot, { nowIso: LATER_ISO });
    expect(deleted.deleted_at).toBe(LATER_ISO);
    expect(deleted.version).toBe(2);
    expect(deleted.updated_at).toBe(LATER_ISO);
    expect(deleted.name).toBe(lot.name);
    expect(deleted.purchase_weight_g).toBe(1000);
  });
});

describe('createInventoryMovement: валидация входа (§1.3.2/§1.4)', () => {
  it('создаёт движение: op_id из контекста; brew_session_id/correction_of = null; note undefined → null', () => {
    const movement = createInventoryMovement(makeMovementInput(), { opId: OP_ID });
    expect(movement.op_id).toBe(OP_ID);
    expect(movement.lot_id).toBe(LOT_ID);
    expect(movement.type).toBe('MOVEMENT_PURCHASE');
    expect(movement.quantity_grams).toBe(1000);
    expect(movement.brew_session_id).toBeNull();
    expect(movement.correction_of).toBeNull();
    expect(movement.note).toBeNull();
    expect(movement.device_id).toBe(DEVICE_ID);
  });

  it('MOVEMENT_PURCHASE: количество 0 и отрицательное отклоняются (§1.4.1)', async () => {
    for (const quantity of [0, -100]) {
      await expectValidationCode(
        () => createInventoryMovement(makeMovementInput({ quantity_grams: quantity }), { opId: OP_ID }),
        'MOVEMENT_QUANTITY_INVALID',
      );
    }
  });

  it('quantity_grams: float и не-число отклоняются (UP-1)', async () => {
    for (const quantity of [1.5, Number.NaN, '1000']) {
      await expectValidationCode(
        () => createInventoryMovement(
          makeMovementInput({ quantity_grams: quantity as number }),
          { opId: OP_ID },
        ),
        'MOVEMENT_QUANTITY_INVALID',
      );
    }
  });

  it('MOVEMENT_ADJUSTMENT: note обязателен; пустой/пробельный note → NOTE_REQUIRED (§1.4.3)', async () => {
    await expectValidationCode(
      () => createInventoryMovement(
        makeMovementInput({ type: 'MOVEMENT_ADJUSTMENT', quantity_grams: -250 }),
        { opId: OP_ID },
      ),
      'MOVEMENT_NOTE_REQUIRED',
    );
    await expectValidationCode(
      () => createInventoryMovement(
        makeMovementInput({ type: 'MOVEMENT_ADJUSTMENT', quantity_grams: -250, note: '  ' }),
        { opId: OP_ID },
      ),
      'MOVEMENT_NOTE_REQUIRED',
    );
    const adjustment = createInventoryMovement(
      makeMovementInput({ type: 'MOVEMENT_ADJUSTMENT', quantity_grams: -250, note: 'пересчёт' }),
      { opId: OP_ID },
    );
    expect(adjustment.note).toBe('пересчёт');
    expect(adjustment.quantity_grams).toBe(-250);
  });

  it('note у прочих типов опционален, но непустой: "" → MOVEMENT_NOTE_INVALID', async () => {
    await expectValidationCode(
      () => createInventoryMovement(makeMovementInput({ note: '' }), { opId: OP_ID }),
      'MOVEMENT_NOTE_INVALID',
    );
  });

  it('lot_id: UUIDv4 и не-UUID отклоняются (N-9: требуется UUIDv7)', async () => {
    await expectValidationCode(
      () => createInventoryMovement(makeMovementInput({ lot_id: DEVICE_ID }), { opId: OP_ID }),
      'MOVEMENT_LOT_ID_INVALID',
    );
    await expectValidationCode(
      () => createInventoryMovement(makeMovementInput({ lot_id: 'плохой' }), { opId: OP_ID }),
      'MOVEMENT_LOT_ID_INVALID',
    );
  });

  it('device_id: не-UUID отклоняется; UUIDv4 допустим (B-11)', async () => {
    await expectValidationCode(
      () => createInventoryMovement(makeMovementInput({ device_id: 'bad' }), { opId: OP_ID }),
      'MOVEMENT_DEVICE_ID_INVALID',
    );
    const movement = createInventoryMovement(
      makeMovementInput({ device_id: DEVICE_ID }),
      { opId: OP_ID },
    );
    expect(movement.device_id).toBe(DEVICE_ID);
  });

  it('occurred_at: не-UTC отклоняется (И-14); type: неизвестный отклоняется (§1.4)', async () => {
    await expectValidationCode(
      () => createInventoryMovement(makeMovementInput({ occurred_at: '2026-12-26T10:00:00' }), { opId: OP_ID }),
      'MOVEMENT_OCCURRED_AT_INVALID',
    );
    await expectValidationCode(
      () => createInventoryMovement(
        makeMovementInput({ type: 'MOVEMENT_CONSUMPTION' as NewInventoryMovementInput['type'] }),
        { opId: OP_ID },
      ),
      // RB-CONS1: CONSUMPTION — допустимый тип; положительная масса отклоняется правилом знака.
      'MOVEMENT_CONSUMPTION_SIGN_INVALID',
    );
  });

  it('op_id: не-UUIDv7 отклоняется (вход и контекст)', async () => {
    await expectValidationCode(
      () => createInventoryMovement(makeMovementInput({ op_id: DEVICE_ID }), { opId: OP_ID }),
      'MOVEMENT_OP_ID_INVALID',
    );
    await expectValidationCode(
      () => createInventoryMovement(makeMovementInput(), { opId: 'плохой' }),
      'MOVEMENT_OP_ID_INVALID',
    );
  });
});

describe('voidInventoryMovement: компенсация (§1.4.4/§1.8)', () => {
  function purchaseMovement(opId: string, quantity: number): InventoryMovement {
    return createInventoryMovement(
      makeMovementInput({ quantity_grams: quantity }),
      { opId },
    );
  }

  it('создаёт MOVEMENT_VOID: correction_of = op_id исходного; lot_id — партия исходного; знак обратен', () => {
    const source = purchaseMovement(OP_ID, 1000);
    const voidMovement = voidInventoryMovement(source, makeVoidInput({ quantity_grams: -1000 }), { opId: OP_ID_2 });
    expect(voidMovement.type).toBe('MOVEMENT_VOID');
    expect(voidMovement.correction_of).toBe(OP_ID);
    expect(voidMovement.lot_id).toBe(source.lot_id);
    expect(voidMovement.quantity_grams).toBe(-1000);
    expect(voidMovement.op_id).toBe(OP_ID_2);
    expect(voidMovement.brew_session_id).toBeNull();
  });

  it('знак не обратен исходному → отклоняется', async () => {
    const source = purchaseMovement(OP_ID, 1000);
    await expectValidationCode(
      () => voidInventoryMovement(source, makeVoidInput({ quantity_grams: 500 }), { opId: OP_ID_2 }),
      'MOVEMENT_VOID_SIGN_MUST_INVERT',
    );
  });

  it('op_id компенсации совпадает с op_id исходного движения → отклоняется', async () => {
    const source = purchaseMovement(OP_ID, 1000);
    await expectValidationCode(
      () => voidInventoryMovement(source, makeVoidInput({ quantity_grams: -1000 }), { opId: OP_ID }),
      'MOVEMENT_VOID_OP_ID_INVALID',
    );
  });

  it('компенсация MOVEMENT_ADJUSTMENT допустима (отрицательное исходное → положительная компенсация)', () => {
    const adjustment = createInventoryMovement(
      makeMovementInput({ type: 'MOVEMENT_ADJUSTMENT', quantity_grams: -250, note: 'пересчёт' }),
      { opId: OP_ID },
    );
    const voidMovement = voidInventoryMovement(adjustment, makeVoidInput({ quantity_grams: 250 }), { opId: OP_ID_2 });
    expect(voidMovement.quantity_grams).toBe(250);
    expect(voidMovement.correction_of).toBe(OP_ID);
  });

  it('цепочка компенсаций допустима: void-of-void создаёт движение с correction_of = op_id предыдущей компенсации', () => {
    const source = purchaseMovement(OP_ID, 1000);
    const firstVoid = voidInventoryMovement(source, makeVoidInput({ quantity_grams: -1000 }), { opId: OP_ID_2 });
    const restore = voidInventoryMovement(firstVoid, makeVoidInput({ quantity_grams: 1000 }), { opId: '018f3b2e-7c4a-7abc-8cde-f01234567893' });
    expect(restore.type).toBe('MOVEMENT_VOID');
    expect(restore.correction_of).toBe(OP_ID_2);
    expect(restore.quantity_grams).toBe(1000);
  });
});

describe('validateCoffeeLot/validateInventoryMovement: гидратация из БД', () => {
  it('валидная партия проходит; tombstone допустим (И-7)', () => {
    const lot = createCoffeeLot(makeLotInput(), { lotId: LOT_ID, nowIso: NOW_ISO });
    expect(() => validateCoffeeLot(lot)).not.toThrow();
    const tombstoned: CoffeeLot = { ...lot, deleted_at: LATER_ISO };
    expect(() => validateCoffeeLot(tombstoned)).not.toThrow();
  });

  it('партия с не-UTC deleted_at и version = 0 отклоняются', () => {
    const lot = createCoffeeLot(makeLotInput(), { lotId: LOT_ID, nowIso: NOW_ISO });
    expect(() => validateCoffeeLot({ ...lot, deleted_at: 'вчера' })).toThrow(InventoryValidationError);
    expect(() => validateCoffeeLot({ ...lot, version: 0 })).toThrow(InventoryValidationError);
  });

  it('MOVEMENT_VOID без correction_of отклоняется (правило уровня модели)', async () => {
    const movement: InventoryMovement = {
      op_id: OP_ID,
      lot_id: LOT_ID,
      type: 'MOVEMENT_VOID',
      quantity_grams: -1000,
      occurred_at: NOW_ISO,
      brew_session_id: null,
      correction_of: null,
      device_id: DEVICE_ID,
      note: null,
    };
    await expectValidationCode(() => validateInventoryMovement(movement), 'MOVEMENT_VOID_CORRECTION_REQUIRED');
  });

  it('MOVEMENT_ADJUSTMENT без note отклоняется; пустой note — MOVEMENT_NOTE_INVALID', async () => {
    const base = createInventoryMovement(
      makeMovementInput({ type: 'MOVEMENT_ADJUSTMENT', quantity_grams: -250, note: 'пересчёт' }),
      { opId: OP_ID },
    );
    await expectValidationCode(
      () => validateInventoryMovement({ ...base, note: null }),
      'MOVEMENT_NOTE_REQUIRED',
    );
    await expectValidationCode(
      () => validateInventoryMovement({ ...base, note: '' }),
      'MOVEMENT_NOTE_INVALID',
    );
  });

  it('correction_of/brew_session_id не-UUIDv7 отклоняются', async () => {
    const movement = createInventoryMovement(makeMovementInput(), { opId: OP_ID });
    await expectValidationCode(
      () => validateInventoryMovement({ ...movement, correction_of: DEVICE_ID }),
      'MOVEMENT_CORRECTION_OF_INVALID',
    );
    await expectValidationCode(
      () => validateInventoryMovement({ ...movement, brew_session_id: 'плохой' }),
      'MOVEMENT_BREW_SESSION_ID_INVALID',
    );
  });
});

describe('calculateBalance: остаток = SUM (И-1/§1.6.1)', () => {
  function movement(opId: string, quantity: number, type: InventoryMovement['type'] = 'MOVEMENT_PURCHASE'): InventoryMovement {
    return createInventoryMovement(
      type === 'MOVEMENT_ADJUSTMENT'
        ? makeMovementInput({ type, quantity_grams: quantity, note: 'пересчёт' })
        : makeMovementInput({ type, quantity_grams: Math.abs(quantity) }),
      { opId },
    );
  }

  it('пустой журнал → 0', () => {
    expect(calculateBalance([])).toBe(0);
  });

  it('SUM знаковых количеств: приход и корректировка', () => {
    const movements = [
      movement(OP_ID, 1000),
      movement(OP_ID_2, -250, 'MOVEMENT_ADJUSTMENT'),
    ];
    expect(calculateBalance(movements)).toBe(750);
  });

  it('отрицательный остаток — факт журнала, а не ошибка (Q3а/D-3 вне среза)', () => {
    const movements = [
      movement(OP_ID, 1000),
      movement(OP_ID_2, -1500, 'MOVEMENT_ADJUSTMENT'),
    ];
    expect(calculateBalance(movements)).toBe(-500);
  });

  it('компенсация восстанавливает остаток', () => {
    const source = movement(OP_ID, 1000);
    const voidMovement = voidInventoryMovement(source, makeVoidInput({ quantity_grams: -1000 }), { opId: OP_ID_2 });
    expect(calculateBalance([source, voidMovement])).toBe(0);
  });

  it('не-целое quantity_grams в журнале отклоняется (UP-1)', async () => {
    const good = movement(OP_ID, 1000);
    const corrupted = { ...good, quantity_grams: 1.5 };
    await expectValidationCode(() => calculateBalance([corrupted]), 'MOVEMENT_QUANTITY_INVALID');
  });
});