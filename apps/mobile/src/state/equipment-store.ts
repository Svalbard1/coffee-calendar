/**
 * Zustand-стор Equipment UI (RB-EQ1; TB-8 state management — zustand,
 * решение владельца 2026-12-29). UI-экраны — RB-EQ2; стор Preparation
 * data-layer уже сейчас и тестируется без UI (план §3.5).
 *
 * Стор — единственное состояние UI-слоя оборудования:
 * - данные берутся и записываются ТОЛЬКО через EquipmentRepository /
 *   RecipeEquipmentRepository (прямых SQL-запросов из UI нет);
 * - type_code неизменяем (О-14/EQ-12): стор не предлагает его
 *   изменение — вход обновления не содержит type_code;
 * - tombstone окончателен (О-1/EQ-10): restore-операций нет;
 * - EQ-15: связи рецепта загружаются с атрибутами equipment ВКЛЮЧАЯ
 *   tombstone-оборудование (флаг equipmentDeleted — UI показывает
 *   «Удалено», RB-EQ2);
 * - RB-EQ3: связи приготовления с equipment (brewSessionLinks) загружаются
 *   тем же принципом — tombstone-оборудование видно (deleted_at !== null →
 *   бейдж «Удалено», EQ-9); tombstone equipment перезагружает связи
 *   открытой сессии;
 * - ошибки домена/repository превращаются в безопасные сообщения
 *   (`describeError`) и попадают в `error` — UI показывает баннер;
 * - после успешных мутаций список equipment и открытые связи рецепта
 *   инвалидируются (перезагружаются).
 *
 * Фабрика `createEquipmentStore(equipmentRepo, recipeEquipmentRepo)`
 * принимает зависимости: приложение создаёт инстанс с реальными
 * репозиториями (src/state/app-stores), тесты — с репозиториями поверх
 * NodeSqliteExecutor.
 */
import { create } from 'zustand';

import type {
  BrewSessionEquipmentLinkView,
  Equipment,
  EquipmentUpdateInput,
  NewEquipmentInput,
} from '../domain/equipment/types';
import { EquipmentValidationError } from '../domain/equipment/validation';
import { EquipmentRepositoryError } from '../repositories/equipment-repository';
import type { EquipmentRepository } from '../repositories/equipment-repository';
import { RecipeEquipmentRepositoryError } from '../repositories/recipe-equipment-repository';
import type {
  RecipeEquipmentLinkView,
  RecipeEquipmentRepository,
} from '../repositories/recipe-equipment-repository';

/** Состояние и действия стора Equipment. */
export interface EquipmentStoreState {
  /** Активные единицы оборудования (deleted_at IS NULL), детерминированный порядок. */
  equipment: Equipment[];
  /** Tombstone-единицы (deleted_at IS NOT NULL), deleted_at DESC; при showDeleted. */
  deletedEquipment: Equipment[];
  /** Тумблер «показать удалённые» (read-only tombstone; зеркало inventory-store). */
  showDeleted: boolean;
  /** Id рецепта открытого экрана связей (null — экран закрыт). */
  recipeLinksId: string | null;
  /**
   * Связи открытого рецепта с атрибутами equipment, ВКЛЮЧАЯ
   * tombstone-оборудование (EQ-15); null — связи не загружены.
   */
  recipeLinks: RecipeEquipmentLinkView[] | null;
  /** Id приготовления открытого экрана деталей (null — экран закрыт). */
  brewSessionLinksId: string | null;
  /**
   * Связи приготовления с equipment, ВКЛЮЧАЯ tombstone-оборудование
   * (RB-EQ3, EQ-9 — бейдж «Удалено»); null — связи не загружены.
   */
  brewSessionLinks: BrewSessionEquipmentLinkView[] | null;
  loading: boolean;
  /** Безопасное сообщение последней ошибки (null — ошибок нет). */
  error: string | null;
  /** Загрузка активных единиц оборудования; при showDeleted — и tombstone. */
  loadList(): Promise<void>;
  /** Тумблер «показать удалённые»: состояние + перезагрузка списка. */
  setShowDeleted(show: boolean): Promise<void>;
  /** Создание единицы equipment; успех — true (список перезагружен). */
  create(input: NewEquipmentInput): Promise<boolean>;
  /** Обновление (без type_code — О-14/EQ-12); успех — true. */
  update(id: string, input: EquipmentUpdateInput): Promise<boolean>;
  /** Tombstone единицы (О-1/EQ-10, окончателен); успех — true. */
  tombstone(id: string): Promise<boolean>;
  /** Загрузка связей рецепта (EQ-15); успех перезаписывает recipeLinks. */
  loadRecipeLinks(recipeId: string): Promise<void>;
  /**
   * Загрузка связей приготовления с equipment (RB-EQ3, EQ-9); успех
   * перезаписывает brewSessionLinks/brewSessionLinksId. Tombstone-
   * оборудование видно (deleted_at !== null).
   */
  loadBrewSessionLinks(brewSessionId: string): Promise<void>;
  /** Создание связи recipe ↔ equipment (EQ-6/EQ-13); успех — true. */
  link(recipeId: string, equipmentId: string): Promise<boolean>;
  /** Tombstone связи (EQ-10/EQ-13); успех — true. */
  unlink(linkId: string): Promise<boolean>;
  /** Сброс последней ошибки перед новой отправкой формы (паритет lot-form). */
  clearError(): void;
}

/**
 * Безопасное описание ошибки для баннера UI: код домена/repository +
 * сообщение; неизвестные ошибки — общая фраза (без деталей, Stage 4.1 §8).
 */
export function describeError(error: unknown): string {
  if (error instanceof EquipmentValidationError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof EquipmentRepositoryError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof RecipeEquipmentRepositoryError) {
    return `${error.code}: ${error.message}`;
  }
  return 'Непредвиденная ошибка; повторите попытку.';
}

/**
 * Фабрика стора Equipment: репозитории внедряются. Мутации после
 * успеха перезагружают список equipment; для мутаций связей
 * перезагружаются связи открытого рецепта (если экран открыт).
 */
export function createEquipmentStore(
  equipmentRepo: EquipmentRepository,
  recipeEquipmentRepo: RecipeEquipmentRepository,
) {
  return create<EquipmentStoreState>()((set, get) => ({
    equipment: [],
    deletedEquipment: [],
    showDeleted: false,
    recipeLinksId: null,
    recipeLinks: null,
    brewSessionLinksId: null,
    brewSessionLinks: null,
    loading: false,
    error: null,

    async loadList() {
      set({ loading: true, error: null });
      try {
        const equipment = await equipmentRepo.listActiveEquipment();
        // Tombstone-список загружается только при showDeleted
        // (зеркало inventory-store.loadList).
        const deletedEquipment = get().showDeleted
          ? await equipmentRepo.listDeletedEquipment()
          : [];
        set({ equipment, deletedEquipment, loading: false });
      } catch (error) {
        set({
          equipment: [],
          deletedEquipment: [],
          loading: false,
          error: describeError(error),
        });
      }
    },

    async setShowDeleted(show) {
      set({ showDeleted: show });
      await get().loadList();
    },

    async create(input) {
      try {
        await equipmentRepo.createEquipment(input);
        set({ error: null });
        await get().loadList();
        return true;
      } catch (error) {
        set({ error: describeError(error) });
        return false;
      }
    },

    async update(id, input) {
      try {
        await equipmentRepo.updateEquipment(id, input);
        set({ error: null });
        await get().loadList();
        return true;
      } catch (error) {
        set({ error: describeError(error) });
        return false;
      }
    },

    async tombstone(id) {
      try {
        await equipmentRepo.tombstoneEquipment(id);
        set({ error: null });
        await get().loadList();
        // RB-EQ3: tombstone equipment меняет видимость связи приготовления
        // (бейдж «Удалено», EQ-9) — перезагружаем связи открытой сессии,
        // если экран деталей открыт (по образцу unlink → loadRecipeLinks).
        const { brewSessionLinksId } = get();
        if (brewSessionLinksId !== null) {
          await get().loadBrewSessionLinks(brewSessionLinksId);
        }
        return true;
      } catch (error) {
        set({ error: describeError(error) });
        return false;
      }
    },

    async loadRecipeLinks(recipeId) {
      set({ loading: true, error: null });
      try {
        const recipeLinks = await recipeEquipmentRepo.listActiveByRecipe(recipeId);
        set({ recipeLinksId: recipeId, recipeLinks, loading: false });
      } catch (error) {
        set({ loading: false, error: describeError(error) });
      }
    },

    async loadBrewSessionLinks(brewSessionId) {
      set({ loading: true, error: null });
      try {
        const brewSessionLinks = await equipmentRepo.listByBrewSession(brewSessionId);
        // При смене id старые связи перезаписываются (brewSessionLinksId +
        // brewSessionLinks атомарно) — «сброс при смене id» (RB-EQ3).
        set({ brewSessionLinksId: brewSessionId, brewSessionLinks, loading: false });
      } catch (error) {
        set({ loading: false, error: describeError(error) });
      }
    },

    async link(recipeId, equipmentId) {
      try {
        await recipeEquipmentRepo.createRecipeEquipment({
          recipe_id: recipeId,
          equipment_id: equipmentId,
        });
        set({ error: null });
        if (get().recipeLinksId === recipeId) {
          await get().loadRecipeLinks(recipeId);
        }
        return true;
      } catch (error) {
        set({ error: describeError(error) });
        return false;
      }
    },

    async unlink(linkId) {
      try {
        await recipeEquipmentRepo.tombstoneRecipeEquipment(linkId);
        set({ error: null });
        const { recipeLinksId } = get();
        if (recipeLinksId !== null) {
          await get().loadRecipeLinks(recipeLinksId);
        }
        return true;
      } catch (error) {
        set({ error: describeError(error) });
        return false;
      }
    },

    clearError() {
      set({ error: null });
    },
  }));
}