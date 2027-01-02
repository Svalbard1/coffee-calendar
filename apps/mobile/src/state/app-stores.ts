/**
 * App-level singleton'ы UI-слоя (RB-UI1, RB-UI3, RB-UI4, RB-UI5).
 *
 * Здесь собираются реальные зависимости приложения:
 * - единое соединение БД (`createApplicationDatabase`, Stage 4.1 §6.4);
 * - RecipeRepository, InventoryRepository и BrewSessionRepository поверх
 *   этого соединения (UUIDv7 — expo-crypto);
 * - device_id для журнала Inventory и сессий BrewSession: ячейка
 *   SecureStore `coffee-calendar-device-id` (НЕ ячейка ключа БД);
 * - zustand-сторы: состояние инициализации БД, стор рецептов, стор
 *   Inventory, стор BrewSession и стор «Данные» (RB-UI5).
 *
 * Модуль импортируется ТОЛЬКО приложением (src/app/*); тесты сторов
 * используют фабрики `createRecipesStore` / `createInventoryStore` /
 * `createBrewSessionStore` / `createDataStore` с собственным
 * репозиторием, соединением и fake-хранилищем.
 */
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { create } from 'zustand';

import { createApplicationDatabase } from '../db/runtime';
import type { CoffeeCalendarDatabase, DatabaseLayerStatus } from '../db/database-layer';
import type { SecureStoreLike } from '../db/key-provider';
import { RecipeRepository } from '../repositories/recipe-repository';
import { InventoryRepository } from '../repositories/inventory-repository';
import { BrewSessionRepository } from '../repositories/brew-session-repository';
import { EquipmentRepository } from '../repositories/equipment-repository';
import { RecipeEquipmentRepository } from '../repositories/recipe-equipment-repository';
import { MaintenanceRepository } from '../repositories/maintenance-repository';
import type { RandomSource } from '../domain/recipe/uuid';
import { createRecipesStore } from './recipes-store';
import { createInventoryStore } from './inventory-store';
import { createBrewSessionStore } from './brew-session-store';
import { createDataStore } from './data-store';
import { createEquipmentStore } from './equipment-store';
import { createMaintenanceStore } from './maintenance-store';
import { createDeviceIdSource } from './device-identity';
import { createExpoDataFileGateway } from '../files/expo-data-files';

/** Адаптер expo-crypto -> RandomSource (UUIDv7 для репозиториев). */
const expoCryptoRandomSource: RandomSource = {
  getRandomBytes: (length: number) => Crypto.getRandomBytesAsync(length),
};

/**
 * Адаптер expo-secure-store -> SecureStoreLike для device_id
 * (биометрия не включается; образец runtime.ts). Ключ БД и его ячейка
 * здесь не читаются и не меняются.
 */
const deviceIdSecureStore: SecureStoreLike = {
  getItemAsync: (key: string) => SecureStore.getItemAsync(key),
  setItemAsync: (key: string, value: string) => SecureStore.setItemAsync(key, value),
  deleteItemAsync: (key: string) => SecureStore.deleteItemAsync(key),
};

export interface AppContainer {
  db: CoffeeCalendarDatabase;
  recipeRepo: RecipeRepository;
  inventoryRepo: InventoryRepository;
  /** BrewSessionRepository зависит от RecipeRepository (источник снимка, B-6/D1) и EquipmentRepository (связи сессии, RB-EQ3). */
  brewSessionRepo: BrewSessionRepository;
  /** EquipmentRepository — единицы оборудования (RB-EQ1). */
  equipmentRepo: EquipmentRepository;
  /** RecipeEquipmentRepository — связи «Рецепт — Оборудование» (RB-EQ1). */
  recipeEquipmentRepo: RecipeEquipmentRepository;
  /** MaintenanceRepository — правила обслуживания и события (RB-MNT1). */
  maintenanceRepo: MaintenanceRepository;
}

let container: AppContainer | null = null;

/**
 * Ломбард контейнера приложения: БД и репозитории создаются один раз
 * на жизненный цикл приложения (единое соединение, §6.4).
 */
export function getAppContainer(): AppContainer {
  if (container === null) {
    const db = createApplicationDatabase();
    const recipeRepo = new RecipeRepository({ db, randomSource: expoCryptoRandomSource });
    const inventoryRepo = new InventoryRepository({ db, randomSource: expoCryptoRandomSource });
    // equipmentRepo — ДО brewSessionRepo: BrewSessionRepository.create читает
    // equipment через этот репозиторий (RB-EQ3, EQ-6).
    const equipmentRepo = new EquipmentRepository({
      db,
      randomSource: expoCryptoRandomSource,
    });
    const brewSessionRepo = new BrewSessionRepository({
      db,
      recipes: recipeRepo,
      equipment: equipmentRepo,
      randomSource: expoCryptoRandomSource,
    });
    const recipeEquipmentRepo = new RecipeEquipmentRepository({
      db,
      randomSource: expoCryptoRandomSource,
    });
    const maintenanceRepo = new MaintenanceRepository({
      db,
      randomSource: expoCryptoRandomSource,
    });
    container = {
      db,
      recipeRepo,
      inventoryRepo,
      brewSessionRepo,
      equipmentRepo,
      recipeEquipmentRepo,
      maintenanceRepo,
    };
  }
  return container;
}

/** Состояние инициализации БД (стартовый экран, §6.7). */
export interface DbStoreState {
  status: DatabaseLayerStatus | null;
  initializing: boolean;
  /** Пытается открыть/инициализировать БД один раз; повтор — после ошибки. */
  initialize(): Promise<void>;
}

export const useDbStore = create<DbStoreState>()((set, get) => ({
  status: null,
  initializing: false,

  async initialize() {
    if (get().initializing) return;
    set({ initializing: true });
    try {
      const { db } = getAppContainer();
      await db.initialize();
      set({ status: db.getStatus(), initializing: false });
    } catch {
      // getStatus() возвращает состояние failed с безопасной диагностикой
      // (codeOf, без пользовательских данных, §8); повторная инициализация
      // возможна через кнопку «Повторить» (экран состояния Stage 4.1 §6.7).
      const { db } = getAppContainer();
      set({ status: db.getStatus(), initializing: false });
    }
  },
}));

/** Стор рецептов приложения (репозиторий из контейнера). */
export const useRecipesStore = createRecipesStore(getAppContainer().recipeRepo);

/**
 * Единый источник device_id для всех сторов (RB-UI4): ячейка SecureStore
 * читается/генерируется один раз на приложение — два независимых источника
 * дали бы гонку параллельной генерации при первом одновременном обращении.
 */
const appDeviceIdSource = createDeviceIdSource(deviceIdSecureStore, expoCryptoRandomSource);

/**
 * Стор Inventory приложения (RB-UI3): репозиторий из контейнера,
 * device_id — из ячейки SecureStore `coffee-calendar-device-id`.
 */
export const useInventoryStore = createInventoryStore(
  getAppContainer().inventoryRepo,
  appDeviceIdSource,
  expoCryptoRandomSource,
);

/**
 * Стор BrewSession приложения (RB-UI4): репозиторий из контейнера,
 * device_id — та же ячейка SecureStore `coffee-calendar-device-id` (B-11).
 */
export const useBrewSessionsStore = createBrewSessionStore(
  getAppContainer().brewSessionRepo,
  appDeviceIdSource,
  expoCryptoRandomSource,
);

/**
 * Стор «Данные» приложения (RB-UI5): единое соединение БД из контейнера
 * и продакшн-гейтвей файловых операций (expo-file-system / expo-sharing /
 * expo-document-picker; тесты используют createDataStore с фейком).
 */
export const useDataStore = createDataStore(getAppContainer().db, createExpoDataFileGateway());

/**
 * Стор Equipment приложения (RB-EQ1): репозитории equipment и связей
 * recipe ↔ equipment из контейнера. UI-экраны — RB-EQ2.
 */
export const useEquipmentStore = createEquipmentStore(
  getAppContainer().equipmentRepo,
  getAppContainer().recipeEquipmentRepo,
);

/**
 * Стор Maintenance приложения (RB-MNT1): репозиторий правил из
 * контейнера, оборудование — для пикера создания правила, device_id —
 * та же ячейка SecureStore `coffee-calendar-device-id` (B-11, finding F-1).
 */
export const useMaintenanceStore = createMaintenanceStore(
  getAppContainer().maintenanceRepo,
  getAppContainer().equipmentRepo,
  appDeviceIdSource,
);