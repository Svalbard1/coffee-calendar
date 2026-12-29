/**
 * Экран создания рецепта (RB-UI1).
 *
 * Форма — общий модуль ui/recipe-form (извлечён в RB-UI2; поведение
 * создания не изменилось: те же поля, та же локальная валидация, тот же
 * баннер ошибок стора). Черновик NewRecipeInput строится формой и
 * передаётся в RecipeRepository через стор (прямых SQL-запросов нет;
 * вся валидация — доменный слой: §2.4 состав, §2.5 method_params,
 * инварианты dose/name). Доменные ошибки показываются баннером стора.
 */
import { useMemo } from 'react';
import { router } from 'expo-router';

import { useRecipesStore } from '../../state/app-stores';
import { emptyRecipeFormInitial, RecipeForm } from '../../ui/recipe-form';

export default function NewRecipeScreen() {
  const create = useRecipesStore((state) => state.create);
  const error = useRecipesStore((state) => state.error);
  const clearError = useRecipesStore((state) => state.clearError);

  const initial = useMemo(() => emptyRecipeFormInitial(), []);

  return (
    <RecipeForm
      title="Новый рецепт"
      submitLabel="Создать рецепт"
      initial={initial}
      error={error}
      clearError={clearError}
      onSubmit={async (draft) => {
        const ok = await create(draft);
        if (ok) {
          router.back();
        }
        return ok;
      }}
      onCancel={() => router.back()}
    />
  );
}
