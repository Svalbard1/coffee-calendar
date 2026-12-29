/**
 * App-level singleton'ы UI-слоя (RB-UI1, RB-UI3).
 *
 * Здесь собираются реальные зависимости приложения:
 * - единое соединение БД (`createApplicationDatabase`, Stage 4.1 §6.4);
 * - RecipeRepository и InventoryRepository поверх этого соединения
 *   (UUIDv7 — expo-crypto);
 * - device_id для журнала Inventory: ячейка SecureStore
 *   `coffee-calendar-device-id` (НЕ ячейка ключа БД);
 * - zustand-сторы: состояние инициализации БД, стор рецептов и стор
 *   Inventory.
 *
 * Модуль импортируется ТОЛЬКО приложением (src/app/*); тесты сторов
 * используют фабрики `createRecipesStore` / `createInventoryStore` с
 * собственным репозиторием и fake-хранилищем.
 */
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { create } from 'zustand';

import { createApplicationDatabase } from '../db/runtime';
import type { CoffeeCalendarDatabase, DatabaseLayerStatus } from '../db/database-layer';
import type { SecureStoreLike } from '../db/key-provider';
import { RecipeRepository } from '../repositories/recipe-repository';
import { InventoryRepository } from '../repositories/inventory-repository';
import type { RandomSource } from '../domain/recipe/uuid';
import { createRecipesStore } from './recipes-store';
import { createInventoryStore } from './inventory-store';
import { createDeviceIdSource } from './device-identity';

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
    container = { db, recipeRepo, inventoryRepo };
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
 * Стор Inventory приложения (RB-UI3): репозиторий из контейнера,
 * device_id — из ячейки SecureStore `coffee-calendar-device-id`.
 */
export const useInventoryStore = createInventoryStore(
  getAppContainer().inventoryRepo,
  createDeviceIdSource(deviceIdSecureStore, expoCryptoRandomSource),
  expoCryptoRandomSource,
);