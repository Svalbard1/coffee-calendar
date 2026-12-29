/**
 * Zustand-стор Inventory UI (RB-UI3; TB-8 state management — zustand,
 * решение владельца 2026-12-29).
 *
 * Стор — единственное состояние UI-слоя партий кофе:
 * - данные берутся и записываются ТОЛЬКО через InventoryRepository
 *   (прямых SQL-запросов из UI нет);
 * - остаток партии (И-1) вычисляется репозиторием из журнала движений
 *   (SUM quantity_grams) и никогда не хранится в сторе как факт;
 * - MOVEMENT_VOID — новое движение с correction_of (И-4/И-6): исходное
 *   движение не изменяется;
 * - ошибки домена/repository превращаются в безопасные сообщения
 *   (`describeError`) и попадают в `error` — UI показывает баннер;
 * - Б-12: op_id движения генерируется ОДИН раз на отправку формы
 *   (adjustment/void): непотверждённый op_id хранится в pending-слоте;
 *   повторная отправка той же формы использует тот же op_id
 *   (идемпотентная доставка), конфликт с другими данными —
 *   MOVEMENT_OP_ID_CONFLICT отображается через describeError и слот
 *   освобождается. op_id PURCHASE-движения генерируется внутри
 *   композитного метода репозитория (createLotWithPurchase).
 *
 * Фабрика `createInventoryStore(repo, deviceIdSource, randomSource)`
 * принимает зависимости: приложение создаёт инстанс с реальным
 * репозиторием и устройственным device_id (src/state/app-stores),
 * тесты — с репозиторием поверх NodeSqliteExecutor и FakeSecureStore.
 */
import { create } from 'zustand';

import type {
  CoffeeLot,
  InventoryMovement,
  NewCoffeeLotInput,
} from '../domain/inventory/types';
import { InventoryValidationError } from '../domain/inventory/validation';
import { generateUuidV7, type RandomSource } from '../domain/recipe/uuid';
import { InventoryRepositoryError } from '../repositories/inventory-repository';
import type { InventoryRepository } from '../repositories/inventory-repository';
import type { DeviceIdSource } from './device-identity';

/** Состояние и действия стора Inventory. */
export interface InventoryStoreState {
  /** Активные партии (deleted_at IS NULL), purchased_at DESC. */
  lots: CoffeeLot[];
  /** Tombstone-партии (И-7), deleted_at DESC; загружаются при showDeleted. */
  deletedLots: CoffeeLot[];
  /** Тумблер «показать удалённые» (read-only tombstone). */
  showDeleted: boolean;
  /** Остаток каждой активной партии из журнала (И-1): lotId → граммы. */
  balances: Record<string, number>;
  /** Партия открытого экрана деталей (null — экран закрыт/не найдена). */
  detail: CoffeeLot | null;
  /** Журнал движений открытой партии (append-only, И-4/И-6). */
  movements: InventoryMovement[];
  /** Остаток открытой партии из журнала (И-1); null — деталей не загружены. */
  detailBalance: number | null;
  loading: boolean;
  /** Безопасное сообщение последней ошибки (null — ошибок нет). */
  error: string | null;
  /**
   * Непотверждённые op_id по слотам форм (Б-12):
   * `adjust:<lotId>` — корректировка, `void:<sourceOpId>` — компенсация.
   */
  pendingOpIds: Record<string, string>;
  loadList(): Promise<void>;
  setShowDeleted(show: boolean): Promise<void>;
  loadDetail(id: string): Promise<CoffeeLot | null>;
  /** Создание партии + автоматического MOVEMENT_PURCHASE (Q1=(a), атомарно). */
  create(input: NewCoffeeLotInput): Promise<boolean>;
  /** Переименование: только name; version + 1 — зона домена (N-12). */
  rename(lot: CoffeeLot, name: string): Promise<boolean>;
  /** Корректировка ± (MOVEMENT_ADJUSTMENT); note обязателен (§1.4.3). */
  recordAdjustment(draft: AdjustmentDraft): Promise<boolean>;
  /** Компенсация движения (MOVEMENT_VOID с correction_of, И-4/И-6). */
  voidMovement(draft: VoidDraft): Promise<boolean>;
  /** Удаление-tombstone (И-7): партия скрыта, журнал переживает удаление. */
  remove(id: string): Promise<boolean>;
  clearError(): void;
}

/** Черновик корректировки остатка (форма на экране деталей). */
export interface AdjustmentDraft {
  readonly lotId: string;
  /** Целые граммы, ≠ 0 (UP-1); знак свободен (И-1: остаток — сумма журнала). */
  readonly quantityGrams: number;
  /** Обязательная заметка (§1.4.3); валидируется доменом. */
  readonly note: string;
}

/** Черновик компенсации движения (форма на экране деталей). */
export interface VoidDraft {
  /** op_id исходного движения (MOVEMENT_VOID получает correction_of). */
  readonly sourceOpId: string;
  /** Целые граммы; знак обязан быть обратен знаку исходного движения. */
  readonly quantityGrams: number;
  /** Необязательная заметка компенсации. */
  readonly note?: string;
}

/**
 * Безопасное описание ошибки для UI: код доменной/repository-ошибки +
 * сообщение валидации (содержит только имена полей и числовые значения —
 * пользовательские данные в диагностику не включаются, §8). Неизвестные
 * ошибки описываются обобщённо, без утечки деталей.
 */
export function describeError(error: unknown): string {
  if (error instanceof InventoryValidationError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof InventoryRepositoryError) {
    return `${error.code}: ${error.message}`;
  }
  return 'Непредвиденная ошибка; повторите попытку.';
}

/** Б-12: op_id занят другим движением — слот формы подлежит освобождению. */
function isOpIdConflict(error: unknown): boolean {
  return error instanceof InventoryRepositoryError
    && error.code === 'MOVEMENT_OP_ID_CONFLICT';
}

function withoutKey(source: Record<string, string>, key: string): Record<string, string> {
  const next = { ...source };
  delete next[key];
  return next;
}

/**
 * Фабрика стора Inventory: репозиторий, источник device_id и генератор
 * UUIDv7 внедряются. Мутации после успеха перезагружают список; для
 * мутаций открытой партии перезагружаются и детали (остаток, журнал).
 */
export function createInventoryStore(
  repo: InventoryRepository,
  deviceIdSource: DeviceIdSource,
  randomSource: RandomSource,
) {
  return create<InventoryStoreState>()((set, get) => {
    /** Список + детали открытой партии (остаток и журнал — И-1). */
    async function refreshLot(lotId: string): Promise<void> {
      await get().loadList();
      await get().loadDetail(lotId);
    }

    return {
      lots: [],
      deletedLots: [],
      showDeleted: false,
      balances: {},
      detail: null,
      movements: [],
      detailBalance: null,
      loading: false,
      error: null,
      pendingOpIds: {},

      async loadList() {
        set({ loading: true, error: null });
        try {
          const lots = await repo.listLots();
          // Остаток — только из журнала движений (И-1): SUM по партии.
          const balances: Record<string, number> = {};
          for (const lot of lots) {
            balances[lot.id] = await repo.getBalance(lot.id);
          }
          const deletedLots = get().showDeleted
            ? await repo.listDeletedLots()
            : [];
          set({ lots, balances, deletedLots, loading: false });
        } catch (error) {
          set({
            lots: [],
            balances: {},
            deletedLots: [],
            loading: false,
            error: describeError(error),
          });
        }
      },

      async setShowDeleted(show) {
        set({ showDeleted: show });
        await get().loadList();
      },

      async loadDetail(id) {
        set({ loading: true, error: null });
        try {
          const detail = await repo.getLot(id);
          const movements = await repo.listMovements(id);
          const detailBalance = await repo.getBalance(id);
          set({ detail, movements, detailBalance, loading: false });
          return detail;
        } catch (error) {
          set({
            detail: null,
            movements: [],
            detailBalance: null,
            loading: false,
            error: describeError(error),
          });
          return null;
        }
      },

      async create(input) {
        set({ error: null });
        try {
          // Атомарная пара «партия + MOVEMENT_PURCHASE» (Q1=(a)); op_id
          // PURCHASE-движения генерируется внутри метода (Б-12).
          const deviceId = await deviceIdSource.getDeviceId();
          await repo.createLotWithPurchase({ lot: input, deviceId });
          await get().loadList();
          return true;
        } catch (error) {
          set({ error: describeError(error) });
          return false;
        }
      },

      async rename(lot, name) {
        set({ error: null });
        try {
          // N-12: purchase-факты immutable — меняется только name;
          // version + 1 и updated_at выставляют домен и репозиторий.
          await repo.updateLot(lot.id, { name });
          await refreshLot(lot.id);
          return true;
        } catch (error) {
          set({ error: describeError(error) });
          return false;
        }
      },

      async recordAdjustment(draft) {
        set({ error: null });
        const slot = `adjust:${draft.lotId}`;
        // Б-12: op_id генерируется один раз на отправку формы; повторная
        // отправка использует тот же op_id (идемпотентная доставка).
        const opId = get().pendingOpIds[slot]
          ?? await generateUuidV7(randomSource);
        set({ pendingOpIds: { ...get().pendingOpIds, [slot]: opId } });
        try {
          const deviceId = await deviceIdSource.getDeviceId();
          await repo.recordMovement({
            lot_id: draft.lotId,
            type: 'MOVEMENT_ADJUSTMENT',
            quantity_grams: draft.quantityGrams,
            occurred_at: new Date().toISOString(),
            device_id: deviceId,
            op_id: opId,
            note: draft.note,
          });
          set({ pendingOpIds: withoutKey(get().pendingOpIds, slot) });
          await refreshLot(draft.lotId);
          return true;
        } catch (error) {
          if (isOpIdConflict(error)) {
            // op_id занят другим движением: слот освобождается, ошибка
            // отображается через describeError (§8 брифа).
            set({ pendingOpIds: withoutKey(get().pendingOpIds, slot) });
          }
          set({ error: describeError(error) });
          return false;
        }
      },

      async voidMovement(draft) {
        set({ error: null });
        const slot = `void:${draft.sourceOpId}`;
        const opId = get().pendingOpIds[slot]
          ?? await generateUuidV7(randomSource);
        set({ pendingOpIds: { ...get().pendingOpIds, [slot]: opId } });
        try {
          const deviceId = await deviceIdSource.getDeviceId();
          const movement = await repo.voidMovement(draft.sourceOpId, {
            quantity_grams: draft.quantityGrams,
            occurred_at: new Date().toISOString(),
            device_id: deviceId,
            note: draft.note,
            op_id: opId,
          });
          set({ pendingOpIds: withoutKey(get().pendingOpIds, slot) });
          await refreshLot(movement.lot_id);
          return true;
        } catch (error) {
          if (isOpIdConflict(error)) {
            set({ pendingOpIds: withoutKey(get().pendingOpIds, slot) });
          }
          set({ error: describeError(error) });
          return false;
        }
      },

      async remove(id) {
        set({ error: null });
        try {
          // И-7: tombstone — партия скрыта из активного списка, журнал
          // движений переживает удаление (read-only через showDeleted).
          await repo.deleteLot(id);
          await get().loadList();
          return true;
        } catch (error) {
          set({ error: describeError(error) });
          return false;
        }
      },

      clearError() {
        set({ error: null });
      },
    };
  });
}