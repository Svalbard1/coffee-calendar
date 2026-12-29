/**
 * App-level singleton'ы UI-слоя (RB-UI1).
 *
 * Здесь собираются реальные зависимости приложения:
 * - единое соединение БД (`createApplicationDatabase`, Stage 4.1 §6.4);
 * - RecipeRepository поверх этого соединения (UUIDv7 — expo-crypto);
 * - zustand-сторы: состояние инициализации БД и стор рецептов.
 *
 * Модуль импортируется ТОЛЬКО приложением (src/app/*); тесты сторов
 * используют фабрику `createRecipesStore` с собственным репозиторием.
 */
import * as Crypto from 'expo-crypto';
import { create } from 'zustand';

import { createApplicationDatabase } from '../db/runtime';
import type { CoffeeCalendarDatabase, DatabaseLayerStatus } from '../db/database-layer';
import { RecipeRepository } from '../repositories/recipe-repository';
import type { RandomSource } from '../domain/recipe/uuid';
import { createRecipesStore } from './recipes-store';

/** Адаптер expo-crypto -> RandomSource (UUIDv7 для RecipeRepository). */
const expoCryptoRandomSource: RandomSource = {
  getRandomBytes: (length: number) => Crypto.getRandomBytesAsync(length),
};

export interface AppContainer {
  db: CoffeeCalendarDatabase;
  recipeRepo: RecipeRepository;
}

let container: AppContainer | null = null;

/**
 * Ломбард контейнера приложения: БД и репозиторий создаются один раз
 * на жизненный цикл приложения (единое соединение, §6.4).
 */
export function getAppContainer(): AppContainer {
  if (container === null) {
    const db = createApplicationDatabase();
    const recipeRepo = new RecipeRepository({ db, randomSource: expoCryptoRandomSource });
    container = { db, recipeRepo };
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