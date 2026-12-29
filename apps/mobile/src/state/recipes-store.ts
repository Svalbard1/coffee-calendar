/**
 * Zustand-стор списка рецептов (RB-UI1; TB-8 state management — zustand,
 * решение владельца 2026-12-29).
 *
 * Стор — единственное состояние UI-слоя рецептов:
 * - данные берутся и записываются ТОЛЬКО через RecipeRepository
 *   (прямых SQL-запросов из UI нет);
 * - все мутации делегируются репозиторию (транзакционность и доменная
 *   валидация — его зона ответственности, §6.3);
 * - ошибки домена/repository превращаются в безопасные сообщения
 *   (`describeError`) и попадают в `error` — UI показывает баннер;
 * - фабрика `createRecipesStore(repo)` принимает зависимости:
 *   приложение создаёт инстанс с реальным репозиторием (src/state/app-stores),
 *   тесты — с репозиторием поверх NodeSqliteExecutor.
 */
import { create } from 'zustand';

import { RecipeValidationError } from '../domain/recipe/validation';
import type { RecipeUpdateChanges } from '../domain/recipe/recipe-lifecycle';
import type { NewRecipeInput, Recipe, RecipeStatus } from '../domain/recipe/types';
import { RecipeRepositoryError } from '../repositories/recipe-repository';
import type { RecipeRepository } from '../repositories/recipe-repository';

/** Состояние и действия стора рецептов. */
export interface RecipesStoreState {
  /** Список рецептов текущего фильтра (tombstone всегда исключены). */
  recipes: Recipe[];
  /** Активный фильтр списка. */
  filter: RecipeStatus;
  loading: boolean;
  /** Безопасное сообщение последней ошибки (null — ошибок нет). */
  error: string | null;
  /** Рецепт открытого экрана деталей (null — экран закрыт/не найден). */
  detail: Recipe | null;
  loadList(): Promise<void>;
  setFilter(filter: RecipeStatus): Promise<void>;
  create(input: NewRecipeInput): Promise<boolean>;
  /** Правка рецепта (§2.6, RB-UI2): атрибуты и/или состав; version + 1 — зона домена. */
  update(id: string, changes: RecipeUpdateChanges): Promise<boolean>;
  archive(id: string): Promise<boolean>;
  restore(id: string): Promise<boolean>;
  copy(id: string): Promise<boolean>;
  remove(id: string): Promise<boolean>;
  loadDetail(id: string): Promise<Recipe | null>;
  clearError(): void;
}

/**
 * Безопасное описание ошибки для UI: код доменной/repository-ошибки +
 * сообщение валидации (сообщения валидации не содержат пользовательских
 * данных — это описания нарушений инвариантов, §8). Неизвестные ошибки
 * описываются обобщённо, без утечки деталей.
 */
export function describeError(error: unknown): string {
  if (error instanceof RecipeValidationError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof RecipeRepositoryError) {
    return `${error.code}: ${error.message}`;
  }
  return 'Непредвиденная ошибка; повторите попытку.';
}

/**
 * Фабрика стора рецептов: один репозиторий на инстанс стора.
 * Мутации после успеха перезагружают список (фильтр сохраняется).
 */
export function createRecipesStore(recipeRepo: RecipeRepository) {
  return create<RecipesStoreState>()((set, get) => ({
    recipes: [],
    filter: 'ACTIVE',
    loading: false,
    error: null,
    detail: null,

    async loadList() {
      set({ loading: true, error: null });
      try {
        const recipes = await recipeRepo.list({ status: get().filter });
        set({ recipes, loading: false });
      } catch (error) {
        set({ recipes: [], loading: false, error: describeError(error) });
      }
    },

    async setFilter(filter) {
      if (get().filter === filter) return;
      set({ filter });
      await get().loadList();
    },

    async create(input) {
      set({ error: null });
      try {
        await recipeRepo.create(input);
        await get().loadList();
        return true;
      } catch (error) {
        set({ error: describeError(error) });
        return false;
      }
    },

    async update(id, changes) {
      set({ error: null });
      try {
        await recipeRepo.update(id, changes);
        await get().loadList();
        return true;
      } catch (error) {
        set({ error: describeError(error) });
        return false;
      }
    },

    async archive(id) {
      set({ error: null });
      try {
        await recipeRepo.archive(id);
        await get().loadList();
        return true;
      } catch (error) {
        set({ error: describeError(error) });
        return false;
      }
    },

    async restore(id) {
      set({ error: null });
      try {
        await recipeRepo.restore(id);
        await get().loadList();
        return true;
      } catch (error) {
        set({ error: describeError(error) });
        return false;
      }
    },

    async copy(id) {
      set({ error: null });
      try {
        await recipeRepo.copy(id);
        await get().loadList();
        return true;
      } catch (error) {
        set({ error: describeError(error) });
        return false;
      }
    },

    async remove(id) {
      set({ error: null });
      try {
        await recipeRepo.delete(id);
        await get().loadList();
        return true;
      } catch (error) {
        set({ error: describeError(error) });
        return false;
      }
    },

    async loadDetail(id) {
      set({ error: null });
      try {
        const detail = await recipeRepo.getById(id);
        set({ detail });
        return detail;
      } catch (error) {
        set({ detail: null, error: describeError(error) });
        return null;
      }
    },

    clearError() {
      set({ error: null });
    },
  }));
}

export type RecipesStore = ReturnType<typeof createRecipesStore>;