/**
 * Экран правки рецепта (RB-UI2).
 *
 * Q1-(a) (решение владельца 2026-12-29): правка доступна только для
 * ACTIVE-рецептов; ARCHIVED открывается read-only (кнопка «Править» на
 * экране деталей для архива не рисуется, гейт здесь — защита от прямого
 * перехода). Запись — только через RecipeRepository.update из стора
 * (`update`): атомарность правки атрибутов и замены состава, version + 1
 * и updated_at — зона домена (§2.6). Прямых SQL-запросов нет.
 *
 * Экран отправляет только изменённые поля (сравнение с исходным
 * рецептом): если пользователь ничего не менял, changes получается
 * пустым — repository no-op (version/updated_at не меняются). Успех —
 * refresh детали в сторе (экран деталей снизу обновляется реактивно)
 * и возврат назад.
 */
import { useEffect, useState } from 'react';
import { StyleSheet, Text } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';

import type { RecipeUpdateChanges } from '../../../domain/recipe/recipe-lifecycle';
import type {
  Recipe,
  RecipeAttributeChanges,
  RecipeIngredient,
  RecipeMethodParams,
} from '../../../domain/recipe/types';
import { useRecipesStore } from '../../../state/app-stores';
import { Button, Screen } from '../../../ui/primitives';
import { RecipeForm, recipeFormInitialFromRecipe } from '../../../ui/recipe-form';
import type { RecipeFormDraft } from '../../../ui/recipe-form';
import { spacing, typography } from '../../../ui/theme';

/** Сравнение method_params: ключи и значения (порядок не важен). */
function sameMethodParams(
  a: RecipeMethodParams | undefined,
  b: Record<string, number> | undefined,
): boolean {
  const aEntries =
    a === undefined ? [] : Object.entries(a).filter((entry) => entry[1] !== undefined);
  const bEntries = b === undefined ? [] : Object.entries(b);
  if (aEntries.length !== bEntries.length) return false;
  return aEntries.every(([key, value]) =>
    bEntries.some(([bKey, bValue]) => bKey === key && bValue === value),
  );
}

/** Стабильная строка ингредиента для сравнения «было/стало». */
function ingredientSignature(ingredient: RecipeIngredient): string {
  return JSON.stringify([
    ingredient.ingredient_type,
    ingredient.position,
    ingredient.share_bps ?? null,
    ingredient.quantity ?? null,
    ingredient.unit ?? null,
    ingredient.label ?? null,
  ]);
}

function sameIngredients(a: RecipeIngredient[], b: RecipeIngredient[]): boolean {
  return (
    a.length === b.length &&
    a.every((item, index) => ingredientSignature(item) === ingredientSignature(b[index]))
  );
}

/**
 * Изменения для repository: только поля, отличающиеся от исходного
 * рецепта. Пустые changes → repository no-op (version/updated_at не
 * меняются); null у необязательных полей означает очистку (§2.6).
 */
function buildUpdateChanges(original: Recipe, draft: RecipeFormDraft): RecipeUpdateChanges {
  const attributes: RecipeAttributeChanges = {};
  if (draft.name !== original.name) attributes.name = draft.name;
  if (draft.method_code !== original.method_code) attributes.method_code = draft.method_code;
  if (draft.dose_per_serving_g !== original.dose_per_serving_g) {
    attributes.dose_per_serving_g = draft.dose_per_serving_g;
  }
  if (draft.description !== original.description) {
    attributes.description = draft.description ?? null;
  }
  if (draft.notes !== original.notes) attributes.notes = draft.notes ?? null;
  if (draft.default_servings !== original.default_servings) {
    attributes.default_servings = draft.default_servings ?? null;
  }
  if (draft.water_ml !== original.water_ml) attributes.water_ml = draft.water_ml ?? null;
  if (draft.brew_time_s !== original.brew_time_s) {
    attributes.brew_time_s = draft.brew_time_s ?? null;
  }
  if (draft.water_temp_c !== original.water_temp_c) {
    attributes.water_temp_c = draft.water_temp_c ?? null;
  }
  if (draft.grind_size !== original.grind_size) attributes.grind_size = draft.grind_size ?? null;
  if (!sameMethodParams(original.method_params, draft.method_params)) {
    attributes.method_params = draft.method_params ?? null;
  }

  const changes: RecipeUpdateChanges = {};
  if (Object.keys(attributes).length > 0) changes.attributes = attributes;
  if (!sameIngredients(original.ingredients, draft.ingredients)) {
    changes.ingredients = draft.ingredients;
  }
  return changes;
}

export default function EditRecipeScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const detail = useRecipesStore((state) => state.detail);
  const error = useRecipesStore((state) => state.error);
  const loadDetail = useRecipesStore((state) => state.loadDetail);
  const update = useRecipesStore((state) => state.update);
  const clearError = useRecipesStore((state) => state.clearError);

  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let active = true;
    void loadDetail(id).then(() => {
      if (active) setLoaded(true);
    });
    return () => {
      active = false;
    };
  }, [id, loadDetail]);

  if (!loaded) {
    return (
      <Screen>
        <Text style={typography.caption}>Загрузка...</Text>
      </Screen>
    );
  }

  if (detail === null) {
    return (
      <Screen>
        <Text style={typography.title}>Рецепт не найден</Text>
        <Text style={typography.caption}>
          Рецепт удалён (tombstone) или не существует (§2.2).
        </Text>
        <Button label="Назад к списку" style={styles.mt} onPress={() => router.back()} />
      </Screen>
    );
  }

  // Q1-(a): правка только ACTIVE; ARCHIVED — read-only.
  if (detail.status !== 'ACTIVE') {
    return (
      <Screen>
        <Text style={typography.title}>Правка недоступна</Text>
        <Text style={typography.caption}>
          Правке подлежат только ACTIVE-рецепты (§2.6, решение Q1-a). Восстановите рецепт
          из архива.
        </Text>
        <Button label="Назад к деталям" style={styles.mt} onPress={() => router.back()} />
      </Screen>
    );
  }

  const recipe = detail;
  const recipeId = recipe.id;
  // initial вычисляется на каждом рендере (дёшево); RecipeForm читает его
  // только при своём первом рендере (initializers useState).
  const initial = recipeFormInitialFromRecipe(recipe);

  return (
    <RecipeForm
      title="Правка рецепта"
      submitLabel="Сохранить изменения"
      initial={initial}
      error={error}
      clearError={clearError}
      onSubmit={async (draft) => {
        const ok = await update(recipeId, buildUpdateChanges(recipe, draft));
        if (ok) {
          // Refresh детали в сторе: экран деталей снизу реактивно
          // показывает новую версию (version + 1, обновлённые поля).
          await loadDetail(recipeId);
          router.back();
        }
        return ok;
      }}
      onCancel={() => router.back()}
    />
  );
}

const styles = StyleSheet.create({
  mt: { marginTop: spacing.md },
});
