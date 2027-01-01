/**
 * Валидация domain-слоя Inventory (RB-INV1, план §4): UUIDv7
 * (id/op_id/lot_id — N-9), device_id — UUID без ограничения версии
 * (B-11), целые граммы (UP-1, Number.isSafeInteger), деньги — целые
 * minor units (И-13), знак × тип движения (§1.4), note обязателен для
 * MOVEMENT_ADJUSTMENT, correction_of обязателен для MOVEMENT_VOID,
 * UTC-дата (round-trip Y/M/D, И-14), version >= 1 (класс A).
 *
 * Безопасная диагностика (образец recipe/brew-session validation):
 * details и сообщения содержат только имена полей и числовые значения;
 * содержимое текстовых полей пользователя (name, note, currency) в
 * диагностику не включается.
 */

import { isUuidFormat } from '../recipe/uuid';
import { isUtcIsoTimestamp } from '../recipe/validation';
import type {
  CoffeeLot,
  CoffeeLotCreationContext,
  CoffeeLotMutationContext,
  CoffeeLotUpdateInput,
  InventoryMovement,
  InventoryMovementContext,
  InventoryMovementType,
  NewInventoryMovementInput,
  NewInventoryVoidInput,
  NewCoffeeLotInput,
} from './types';

/** Коды ошибок валидации Inventory. */
export type InventoryValidationErrorCode =
  | 'LOT_ID_INVALID'
  | 'LOT_NAME_INVALID'
  | 'LOT_WEIGHT_INVALID'
  | 'LOT_PRICE_INVALID'
  | 'LOT_DISCOUNT_INVALID'
  | 'LOT_SHIPPING_INVALID'
  | 'LOT_CURRENCY_INVALID'
  | 'LOT_PURCHASED_AT_INVALID'
  | 'LOT_TIMESTAMP_INVALID'
  | 'LOT_VERSION_INVALID'
  | 'MOVEMENT_LOT_ID_INVALID'
  | 'MOVEMENT_TYPE_INVALID'
  | 'MOVEMENT_QUANTITY_INVALID'
  | 'MOVEMENT_OCCURRED_AT_INVALID'
  | 'MOVEMENT_DEVICE_ID_INVALID'
  | 'MOVEMENT_NOTE_REQUIRED'
  | 'MOVEMENT_NOTE_INVALID'
  | 'MOVEMENT_OP_ID_INVALID'
  | 'MOVEMENT_CORRECTION_OF_INVALID'
  | 'MOVEMENT_BREW_SESSION_ID_INVALID'
  | 'MOVEMENT_VOID_CORRECTION_REQUIRED'
  | 'MOVEMENT_VOID_SIGN_MUST_INVERT'
  | 'MOVEMENT_VOID_OP_ID_INVALID'
  | 'MOVEMENT_CONSUMPTION_SIGN_INVALID'
  | 'MOVEMENT_CONSUMPTION_BREW_SESSION_REQUIRED'
  | 'MOVEMENT_CONSUMPTION_CORRECTION_FORBIDDEN'
  | 'MOVEMENT_CONSUMPTION_NOTE_FORBIDDEN';

export type InventoryValidationErrorDetails = Record<string, string | number | boolean | null>;

/** Типизированная ошибка валидации Inventory (образец RecipeValidationError). */
export class InventoryValidationError extends Error {
  readonly code: InventoryValidationErrorCode;

  readonly details: InventoryValidationErrorDetails;

  constructor(
    code: InventoryValidationErrorCode,
    message: string,
    details: InventoryValidationErrorDetails = {},
  ) {
    super(message);
    this.name = 'InventoryValidationError';
    this.code = code;
    this.details = details;
  }
}

/**
 * UUIDv7: формат UUID + version nibble '7' (13-й hex-символ).
 * Протокольная константа; совпадает с UUID_V7_RE recipe/brew-session
 * доменов (N-9).
 */
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** ISO 4217: три заглавные латинские буквы (И-13; P-5 — status quo). */
const CURRENCY_RE = /^[A-Z]{3}$/;

const MOVEMENT_TYPES: readonly InventoryMovementType[] = [
  'MOVEMENT_PURCHASE',
  'MOVEMENT_ADJUSTMENT',
  'MOVEMENT_VOID',
  'MOVEMENT_CONSUMPTION',
];

/** UUIDv7-идентификатор или типизированная ошибка. */
function assertUuidV7(
  value: unknown,
  field: string,
  code: InventoryValidationErrorCode,
): void {
  if (typeof value !== 'string' || !UUID_V7_RE.test(value)) {
    throw new InventoryValidationError(code, `${field}: требуется UUIDv7 (N-9)`, { field });
  }
}

/** UUID без ограничения версии (B-11: устройство не генерирует UUIDv7). */
function assertUuid(value: unknown, field: string, code: InventoryValidationErrorCode): void {
  if (typeof value !== 'string' || !isUuidFormat(value)) {
    throw new InventoryValidationError(code, `${field}: требуется UUID (B-11)`, { field });
  }
}

/** Целое число в диапазоне Number.isSafeInteger или типизированная ошибка. */
function assertSafeInteger(
  value: unknown,
  field: string,
  code: InventoryValidationErrorCode,
  requirement: string,
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new InventoryValidationError(
      code,
      `${field}: ${requirement}, получено не целое число`,
      { field },
    );
  }
  return value;
}

/** Non-empty строка (после trim) или типизированная ошибка. */
function assertNonEmptyString(
  value: unknown,
  field: string,
  code: InventoryValidationErrorCode,
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new InventoryValidationError(code, `${field}: требуется непустая строка`, { field });
  }
  return value;
}

/** UTC ISO 8601 (round-trip Y/M/D) или типизированная ошибка (И-14). */
function assertTimestamp(
  value: unknown,
  field: string,
  code: InventoryValidationErrorCode,
): string {
  if (!isUtcIsoTimestamp(value)) {
    throw new InventoryValidationError(code, `${field}: требуется UTC ISO 8601 (И-14)`, { field });
  }
  return value;
}

/**
 * Валидация входа создания партии: name — непустая строка; вес — целые
 * граммы > 0 (UP-1); деньги — целые minor units >= 0 (И-13); currency —
 * ISO 4217; purchased_at — UTC ISO 8601 (И-14).
 */
export function validateNewCoffeeLotInput(input: NewCoffeeLotInput): void {
  assertNonEmptyString(input.name, 'name', 'LOT_NAME_INVALID');
  const weight = assertSafeInteger(
    input.purchase_weight_g,
    'purchase_weight_g',
    'LOT_WEIGHT_INVALID',
    'требуется целое число граммов > 0 (UP-1)',
  );
  if (weight <= 0) {
    throw new InventoryValidationError(
      'LOT_WEIGHT_INVALID',
      `purchase_weight_g: требуется целое число граммов > 0 (UP-1), получено ${weight}`,
      { field: 'purchase_weight_g', value: weight },
    );
  }
  const price = assertSafeInteger(
    input.purchase_price,
    'purchase_price',
    'LOT_PRICE_INVALID',
    'требуется целое число minor units >= 0 (И-13)',
  );
  if (price < 0) {
    throw new InventoryValidationError(
      'LOT_PRICE_INVALID',
      `purchase_price: требуется целое число minor units >= 0 (И-13), получено ${price}`,
      { field: 'purchase_price', value: price },
    );
  }
  if (input.discount !== undefined) {
    const discount = assertSafeInteger(
      input.discount,
      'discount',
      'LOT_DISCOUNT_INVALID',
      'требуется целое число minor units >= 0 (И-13)',
    );
    if (discount < 0) {
      throw new InventoryValidationError(
        'LOT_DISCOUNT_INVALID',
        `discount: требуется целое число minor units >= 0 (И-13), получено ${discount}`,
        { field: 'discount', value: discount },
      );
    }
  }
  if (input.shipping !== undefined) {
    const shipping = assertSafeInteger(
      input.shipping,
      'shipping',
      'LOT_SHIPPING_INVALID',
      'требуется целое число minor units >= 0 (И-13)',
    );
    if (shipping < 0) {
      throw new InventoryValidationError(
        'LOT_SHIPPING_INVALID',
        `shipping: требуется целое число minor units >= 0 (И-13), получено ${shipping}`,
        { field: 'shipping', value: shipping },
      );
    }
  }
  if (typeof input.currency !== 'string' || !CURRENCY_RE.test(input.currency)) {
    throw new InventoryValidationError(
      'LOT_CURRENCY_INVALID',
      'currency: требуется код ISO 4217 из трёх заглавных латинских букв (И-13)',
      { field: 'currency' },
    );
  }
  assertTimestamp(input.purchased_at, 'purchased_at', 'LOT_PURCHASED_AT_INVALID');
}

/** Валидация входа обновления партии: изменяется только name (§1.3.1, N-12). */
export function validateCoffeeLotUpdateInput(input: CoffeeLotUpdateInput): void {
  assertNonEmptyString(input.name, 'name', 'LOT_NAME_INVALID');
}

/** Валидация контекста создания партии. */
export function validateCoffeeLotCreationContext(context: CoffeeLotCreationContext): void {
  assertUuidV7(context.lotId, 'lotId', 'LOT_ID_INVALID');
  assertTimestamp(context.nowIso, 'nowIso', 'LOT_TIMESTAMP_INVALID');
}

/** Валидация контекста мутации партии (update/tombstone). */
export function validateCoffeeLotMutationContext(context: CoffeeLotMutationContext): void {
  assertTimestamp(context.nowIso, 'nowIso', 'LOT_TIMESTAMP_INVALID');
}

/**
 * Валидация входа записи движения: lot_id/op_id — UUIDv7; type — enum
 * среза; quantity_grams — целые граммы ≠ 0 (UP-1), знак × тип (§1.4:
 * MOVEMENT_PURCHASE → > 0); occurred_at — UTC; device_id — UUID (B-11);
 * note обязателен для MOVEMENT_ADJUSTMENT (§1.4.3).
 */
export function validateNewInventoryMovementInput(input: NewInventoryMovementInput): void {
  assertUuidV7(input.lot_id, 'lot_id', 'MOVEMENT_LOT_ID_INVALID');
  if (!MOVEMENT_TYPES.includes(input.type)) {
    throw new InventoryValidationError(
      'MOVEMENT_TYPE_INVALID',
      `type: неизвестный вид движения '${String(input.type)}' (§1.4)`,
      { field: 'type' },
    );
  }
  assertQuantityNonZero(input.quantity_grams);
  if (input.type === 'MOVEMENT_PURCHASE' && input.quantity_grams <= 0) {
    throw new InventoryValidationError(
      'MOVEMENT_QUANTITY_INVALID',
      `MOVEMENT_PURCHASE: количество > 0 (§1.4.1), получено ${input.quantity_grams}`,
      { field: 'quantity_grams', value: input.quantity_grams },
    );
  }
  // RB-CONS1: правило знака списания. brew_session_id/correction_of/note
  // в этом входе не задаются (MOVEMENT_CONSUMPTION пишется напрямую
  // BrewSessionRepository — см. комментарий к NewInventoryMovementInput);
  // полный набор правил CONSUMPTION проверяет validateInventoryMovement.
  if (input.type === 'MOVEMENT_CONSUMPTION' && input.quantity_grams >= 0) {
    throw new InventoryValidationError(
      'MOVEMENT_CONSUMPTION_SIGN_INVALID',
      `MOVEMENT_CONSUMPTION: количество < 0 (списание, RB-CONS1), получено ${input.quantity_grams}`,
      { field: 'quantity_grams', value: input.quantity_grams },
    );
  }
  validateNote(input);
  assertTimestamp(input.occurred_at, 'occurred_at', 'MOVEMENT_OCCURRED_AT_INVALID');
  assertUuid(input.device_id, 'device_id', 'MOVEMENT_DEVICE_ID_INVALID');
  if (input.op_id !== undefined) {
    assertUuidV7(input.op_id, 'op_id', 'MOVEMENT_OP_ID_INVALID');
  }
}

/**
 * Валидация входа компенсирующего движения (MOVEMENT_VOID): те же
 * правила quantity/occurred_at/device_id/note/op_id; знак относительно
 * исходного движения проверяет voidInventoryMovement (§1.4.4).
 */
export function validateNewInventoryVoidInput(input: NewInventoryVoidInput): void {
  assertQuantityNonZero(input.quantity_grams);
  validateNote(input);
  assertTimestamp(input.occurred_at, 'occurred_at', 'MOVEMENT_OCCURRED_AT_INVALID');
  assertUuid(input.device_id, 'device_id', 'MOVEMENT_DEVICE_ID_INVALID');
  if (input.op_id !== undefined) {
    assertUuidV7(input.op_id, 'op_id', 'MOVEMENT_OP_ID_INVALID');
  }
}

/** Валидация контекста записи движения. */
export function validateInventoryMovementContext(context: InventoryMovementContext): void {
  assertUuidV7(context.opId, 'opId', 'MOVEMENT_OP_ID_INVALID');
}

/** Валидация контекста компенсации. */
export function validateInventoryVoidContext(context: { opId: string }): void {
  assertUuidV7(context.opId, 'opId', 'MOVEMENT_OP_ID_INVALID');
}

/**
 * Валидация агрегатной записи партии (чтение из БД / доменные вычисления):
 * все атрибуты §1.3.1, включая tombstone deleted_at (И-7).
 */
export function validateCoffeeLot(lot: CoffeeLot): void {
  assertUuidV7(lot.id, 'id', 'LOT_ID_INVALID');
  assertNonEmptyString(lot.name, 'name', 'LOT_NAME_INVALID');
  assertSafeInteger(
    lot.purchase_weight_g,
    'purchase_weight_g',
    'LOT_WEIGHT_INVALID',
    'требуется целое число граммов > 0 (UP-1)',
  );
  if (lot.purchase_weight_g <= 0) {
    throw new InventoryValidationError(
      'LOT_WEIGHT_INVALID',
      `purchase_weight_g: требуется целое число граммов > 0 (UP-1), получено ${lot.purchase_weight_g}`,
      { field: 'purchase_weight_g', value: lot.purchase_weight_g },
    );
  }
  assertSafeInteger(
    lot.purchase_price,
    'purchase_price',
    'LOT_PRICE_INVALID',
    'требуется целое число minor units >= 0 (И-13)',
  );
  if (lot.purchase_price < 0) {
    throw new InventoryValidationError(
      'LOT_PRICE_INVALID',
      `purchase_price: требуется целое число minor units >= 0 (И-13), получено ${lot.purchase_price}`,
      { field: 'purchase_price', value: lot.purchase_price },
    );
  }
  assertSafeInteger(
    lot.discount,
    'discount',
    'LOT_DISCOUNT_INVALID',
    'требуется целое число minor units >= 0 (И-13)',
  );
  if (lot.discount < 0) {
    throw new InventoryValidationError(
      'LOT_DISCOUNT_INVALID',
      `discount: требуется целое число minor units >= 0 (И-13), получено ${lot.discount}`,
      { field: 'discount', value: lot.discount },
    );
  }
  assertSafeInteger(
    lot.shipping,
    'shipping',
    'LOT_SHIPPING_INVALID',
    'требуется целое число minor units >= 0 (И-13)',
  );
  if (lot.shipping < 0) {
    throw new InventoryValidationError(
      'LOT_SHIPPING_INVALID',
      `shipping: требуется целое число minor units >= 0 (И-13), получено ${lot.shipping}`,
      { field: 'shipping', value: lot.shipping },
    );
  }
  if (typeof lot.currency !== 'string' || !CURRENCY_RE.test(lot.currency)) {
    throw new InventoryValidationError(
      'LOT_CURRENCY_INVALID',
      'currency: требуется код ISO 4217 из трёх заглавных латинских букв (И-13)',
      { field: 'currency' },
    );
  }
  assertTimestamp(lot.purchased_at, 'purchased_at', 'LOT_PURCHASED_AT_INVALID');
  assertSafeInteger(lot.version, 'version', 'LOT_VERSION_INVALID', 'требуется целое число >= 1');
  if (lot.version < 1) {
    throw new InventoryValidationError(
      'LOT_VERSION_INVALID',
      `version: требуется целое число >= 1, получено ${lot.version}`,
      { field: 'version', value: lot.version },
    );
  }
  assertTimestamp(lot.updated_at, 'updated_at', 'LOT_TIMESTAMP_INVALID');
  if (lot.deleted_at !== null) {
    assertTimestamp(lot.deleted_at, 'deleted_at', 'LOT_TIMESTAMP_INVALID');
  }
}

/**
 * Валидация агрегатной записи движения (чтение из БД / доменные
 * вычисления): полный набор правил §1.3.2/§1.4, включая правила
 * уровня модели (plan §3.2): note для MOVEMENT_ADJUSTMENT,
 * correction_of для MOVEMENT_VOID.
 */
export function validateInventoryMovement(movement: InventoryMovement): void {
  assertUuidV7(movement.op_id, 'op_id', 'MOVEMENT_OP_ID_INVALID');
  assertUuidV7(movement.lot_id, 'lot_id', 'MOVEMENT_LOT_ID_INVALID');
  if (!MOVEMENT_TYPES.includes(movement.type)) {
    throw new InventoryValidationError(
      'MOVEMENT_TYPE_INVALID',
      `type: неизвестный вид движения '${String(movement.type)}' (§1.4)`,
      { field: 'type' },
    );
  }
  assertQuantityNonZero(movement.quantity_grams);
  if (movement.type === 'MOVEMENT_PURCHASE' && movement.quantity_grams <= 0) {
    throw new InventoryValidationError(
      'MOVEMENT_QUANTITY_INVALID',
      `MOVEMENT_PURCHASE: количество > 0 (§1.4.1), получено ${movement.quantity_grams}`,
      { field: 'quantity_grams', value: movement.quantity_grams },
    );
  }
  if (movement.type === 'MOVEMENT_VOID' && movement.correction_of === null) {
    throw new InventoryValidationError(
      'MOVEMENT_VOID_CORRECTION_REQUIRED',
      'MOVEMENT_VOID: correction_of обязателен (§1.4.4)',
      { field: 'correction_of' },
    );
  }
  if (movement.type === 'MOVEMENT_ADJUSTMENT' && movement.note === null) {
    throw new InventoryValidationError(
      'MOVEMENT_NOTE_REQUIRED',
      'MOVEMENT_ADJUSTMENT: note обязателен (§1.4.3)',
      { field: 'note' },
    );
  }
  // RB-CONS1: полный набор правил MOVEMENT_CONSUMPTION при чтении
  // (запись движений типа CONSUMPTION выполняет BrewSessionRepository).
  if (movement.type === 'MOVEMENT_CONSUMPTION') {
    if (movement.quantity_grams >= 0) {
      throw new InventoryValidationError(
        'MOVEMENT_CONSUMPTION_SIGN_INVALID',
        `MOVEMENT_CONSUMPTION: количество < 0 (списание, RB-CONS1), получено ${movement.quantity_grams}`,
        { field: 'quantity_grams', value: movement.quantity_grams },
      );
    }
    if (movement.brew_session_id === null) {
      throw new InventoryValidationError(
        'MOVEMENT_CONSUMPTION_BREW_SESSION_REQUIRED',
        'MOVEMENT_CONSUMPTION: brew_session_id обязателен (RB-CONS1, И-3)',
        { field: 'brew_session_id' },
      );
    }
    if (movement.correction_of !== null) {
      throw new InventoryValidationError(
        'MOVEMENT_CONSUMPTION_CORRECTION_FORBIDDEN',
        'MOVEMENT_CONSUMPTION: correction_of запрещён (списание — первичное движение)',
        { field: 'correction_of' },
      );
    }
    if (movement.note !== null) {
      throw new InventoryValidationError(
        'MOVEMENT_CONSUMPTION_NOTE_FORBIDDEN',
        'MOVEMENT_CONSUMPTION: note запрещён (note обязателен только для MOVEMENT_ADJUSTMENT)',
        { field: 'note' },
      );
    }
  }
  if (movement.correction_of !== null) {
    assertUuidV7(movement.correction_of, 'correction_of', 'MOVEMENT_CORRECTION_OF_INVALID');
  }
  if (movement.brew_session_id !== null) {
    assertUuidV7(movement.brew_session_id, 'brew_session_id', 'MOVEMENT_BREW_SESSION_ID_INVALID');
  }
  assertTimestamp(movement.occurred_at, 'occurred_at', 'MOVEMENT_OCCURRED_AT_INVALID');
  assertUuid(movement.device_id, 'device_id', 'MOVEMENT_DEVICE_ID_INVALID');
  if (movement.note !== null) {
    assertNonEmptyString(movement.note, 'note', 'MOVEMENT_NOTE_INVALID');
  }
}

/** Целые граммы ≠ 0 (UP-1; знак по типу — отдельно). */
function assertQuantityNonZero(value: number): void {
  assertSafeInteger(value, 'quantity_grams', 'MOVEMENT_QUANTITY_INVALID', 'требуется целое число граммов ≠ 0 (UP-1)');
  if (value === 0) {
    throw new InventoryValidationError(
      'MOVEMENT_QUANTITY_INVALID',
      'quantity_grams: количество ≠ 0 (§1.3.2)',
      { field: 'quantity_grams', value },
    );
  }
}

/**
 * Валидация note входа: обязателен для MOVEMENT_ADJUSTMENT (§1.4.3);
 * для прочих типов — опционален, но если задан, непустая строка.
 */
function validateNote(input: { type?: InventoryMovementType; note?: string | undefined }): void {
  const note = input.note;
  if (input.type === 'MOVEMENT_ADJUSTMENT') {
    assertNonEmptyString(note, 'note', 'MOVEMENT_NOTE_REQUIRED');
    return;
  }
  if (note !== undefined) {
    assertNonEmptyString(note, 'note', 'MOVEMENT_NOTE_INVALID');
  }
}