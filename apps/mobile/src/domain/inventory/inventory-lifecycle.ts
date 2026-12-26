/**
 * Доменные операции Inventory (RB-INV1, план §4): создание партии,
 * обновление name, tombstone (И-7), запись движения (И-2/И-10/Б-12),
 * компенсирующее движение MOVEMENT_VOID (§1.4.4/§1.8, B-7-образец),
 * вычисление остатка (И-1/§1.6.1).
 *
 * Идентификаторы и время задаёт repository-слой через контексты
 * (образец BrewSession-домена): createCoffeeLot/createInventoryMovement
 * получают готовый UUIDv7 и время. Валидация — до и после сборки
 * агрегата; мутация класса A инкрементирует version (монотонно,
 * ≥ 1). Движения класса B неизменяемы: единственная операция
 * исправления — voidInventoryMovement (новое движение с correction_of).
 */

import type {
  CoffeeLot,
  CoffeeLotCreationContext,
  CoffeeLotMutationContext,
  CoffeeLotUpdateInput,
  InventoryMovement,
  InventoryMovementContext,
  InventoryVoidContext,
  NewCoffeeLotInput,
  NewInventoryMovementInput,
  NewInventoryVoidInput,
} from './types';
import {
  InventoryValidationError,
  validateCoffeeLot,
  validateCoffeeLotCreationContext,
  validateCoffeeLotMutationContext,
  validateCoffeeLotUpdateInput,
  validateInventoryMovement,
  validateInventoryMovementContext,
  validateInventoryVoidContext,
  validateNewCoffeeLotInput,
  validateNewInventoryMovementInput,
  validateNewInventoryVoidInput,
} from './validation';

/** undefined → null (образец BrewSession-домена). */
function toNullable<T>(value: T | undefined): T | null {
  return value === undefined ? null : value;
}

/**
 * Создание партии: id/version/updated_at/deleted_at — из контекта;
 * version = 1; discount/shipping по умолчанию 0; tombstone пуст.
 * Purchase-факты фиксируются как есть (N-12/И-13).
 */
export function createCoffeeLot(
  input: NewCoffeeLotInput,
  context: CoffeeLotCreationContext,
): CoffeeLot {
  validateNewCoffeeLotInput(input);
  validateCoffeeLotCreationContext(context);

  const lot: CoffeeLot = {
    id: context.lotId,
    name: input.name,
    purchase_weight_g: input.purchase_weight_g,
    purchase_price: input.purchase_price,
    discount: input.discount ?? 0,
    shipping: input.shipping ?? 0,
    currency: input.currency,
    purchased_at: input.purchased_at,
    version: 1,
    updated_at: context.nowIso,
    deleted_at: null,
  };

  validateCoffeeLot(lot);
  return lot;
}

/**
 * Обновление партии: изменяется только name (purchase-факты immutable,
 * N-12/И-13); version инкрементируется, updated_at — из контекта.
 */
export function updateCoffeeLot(
  lot: CoffeeLot,
  input: CoffeeLotUpdateInput,
  context: CoffeeLotMutationContext,
): CoffeeLot {
  validateCoffeeLot(lot);
  validateCoffeeLotUpdateInput(input);
  validateCoffeeLotMutationContext(context);

  const updated: CoffeeLot = {
    ...lot,
    name: input.name,
    version: lot.version + 1,
    updated_at: context.nowIso,
  };

  validateCoffeeLot(updated);
  return updated;
}

/**
 * Tombstone партии (И-7/P-3): физическое удаление запрещено —
 * deleted_at = время удаления, version инкрементируется. Журнал
 * движений не затрагивается (И-7).
 */
export function deleteCoffeeLot(
  lot: CoffeeLot,
  context: CoffeeLotMutationContext,
): CoffeeLot {
  validateCoffeeLot(lot);
  validateCoffeeLotMutationContext(context);

  const deleted: CoffeeLot = {
    ...lot,
    deleted_at: context.nowIso,
    version: lot.version + 1,
    updated_at: context.nowIso,
  };

  validateCoffeeLot(deleted);
  return deleted;
}

/**
 * Запись движения (класс B, append-only): op_id — из контекта
 * (заданный вызывающим для идемпотентности И-10/Б-12 или сгенерированный
 * repository-слоем); brew_session_id всегда NULL в срезе RB-INV1
 * (RD-B4 → D-3); correction_of NULL (компенсация — только
 * voidInventoryMovement).
 */
export function createInventoryMovement(
  input: NewInventoryMovementInput,
  context: InventoryMovementContext,
): InventoryMovement {
  validateNewInventoryMovementInput(input);
  validateInventoryMovementContext(context);

  const movement: InventoryMovement = {
    op_id: context.opId,
    lot_id: input.lot_id,
    type: input.type,
    quantity_grams: input.quantity_grams,
    occurred_at: input.occurred_at,
    brew_session_id: null,
    correction_of: null,
    device_id: input.device_id,
    note: toNullable(input.note),
  };

  validateInventoryMovement(movement);
  return movement;
}

/**
 * Компенсирующее движение (MOVEMENT_VOID, §1.4.4/§1.8): знак
 * quantity_grams обязан быть обратен знаку исходного движения;
 * correction_of = op_id исходного движения; lot_id — партия исходного
 * движения; op_id нового события обязан отличаться от op_id исходного
 * движения (B-7-образец). Исходное движение не изменяется (И-4/И-6).
 */
export function voidInventoryMovement(
  source: InventoryMovement,
  input: NewInventoryVoidInput,
  context: InventoryVoidContext,
): InventoryMovement {
  validateInventoryMovement(source);
  validateNewInventoryVoidInput(input);
  validateInventoryVoidContext(context);

  if (context.opId === source.op_id) {
    throw new InventoryValidationError(
      'MOVEMENT_VOID_OP_ID_INVALID',
      'MOVEMENT_VOID: op_id нового события обязан отличаться от op_id исходного движения',
      { field: 'op_id' },
    );
  }
  if (Math.sign(input.quantity_grams) === Math.sign(source.quantity_grams)) {
    throw new InventoryValidationError(
      'MOVEMENT_VOID_SIGN_MUST_INVERT',
      `MOVEMENT_VOID: знак количества обязан быть обратен знаку исходного движения (§1.4.4), исходное ${source.quantity_grams}`,
      { field: 'quantity_grams', value: input.quantity_grams },
    );
  }

  const voidMovement: InventoryMovement = {
    op_id: context.opId,
    lot_id: source.lot_id,
    type: 'MOVEMENT_VOID',
    quantity_grams: input.quantity_grams,
    occurred_at: input.occurred_at,
    brew_session_id: null,
    correction_of: source.op_id,
    device_id: input.device_id,
    note: toNullable(input.note),
  };

  validateInventoryMovement(voidMovement);
  return voidMovement;
}

/**
 * Остаток партии (И-1/§1.6.1): SUM знаковых quantity_grams всех
 * движений; журнал — единственный источник истины, остаток не хранится.
 * Отрицательный результат — факт журнала (D-3/И-8 вне среза), не ошибка.
 */
export function calculateBalance(movements: readonly InventoryMovement[]): number {
  let balance = 0;
  for (const movement of movements) {
    if (typeof movement.quantity_grams !== 'number' || !Number.isSafeInteger(movement.quantity_grams)) {
      throw new InventoryValidationError(
        'MOVEMENT_QUANTITY_INVALID',
        'calculateBalance: quantity_grams обязан быть целым числом (UP-1)',
        { field: 'quantity_grams' },
      );
    }
    balance += movement.quantity_grams;
  }
  return balance;
}