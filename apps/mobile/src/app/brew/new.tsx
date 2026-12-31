/**
 * Форма создания приготовления (RB-UI4, план §4 /brew/new).
 *
 * Поля (решения владельца 2026-12-30, clarify):
 * - рецепт: выбор из ACTIVE-рецептов (tombstone/ARCHIVED не предлагаются,
 *   B-6 на стороне repository);
 * - порции: целое >= 1, строковый парсинг (паттерн lot-form: /^\d+$/ +
 *   Number.isSafeInteger);
 * - суммарная масса (Q4=(a), N-13): переключатель «Рассчитано / Вручную»;
 *   рассчитанное = dose_per_serving_g × порций (только отображение),
 *   ручное — целое >= 1 строковым парсингом;
 * - оценка (Q3=(a)): чипы 1–5 + «Без оценки» (default null); домен
 *   разрешает целое >= 1, UI сужает диапазон до 5;
 * - фактическое время (сек) и фактический выход (г): опционально, целые
 *   >= 1 (UP-1 — строковый парсинг, float в пути значения не участвует);
 * - заметка: опционально, произвольный текст (R1);
 * - occurred_at (Q2=(a)): фиксируется текущим временем при отправке;
 *   в форме — справочная подпись, не поле.
 *
 * Форма не обращается к репозиторию напрямую: onSubmit передаёт типизированный
 * черновик CreateSessionDraft в стор; Б-12 (op_id один раз на отправку,
 * pending-слот) — внутри стора. Успех → переход в детали сессии; ошибки →
 * локальный баннер + безопасное сообщение стора (describeError, §8).
 */
import { useCallback, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';

import type { Recipe } from '../../domain/recipe/types';
import { useBrewSessionsStore, useEquipmentStore, useRecipesStore } from '../../state/app-stores';
import type { CreateSessionDraft } from '../../state/brew-session-store';
import { Button, Chip, EmptyState, ErrorBanner, Screen, TextField } from '../../ui/primitives';
import { spacing, typography } from '../../ui/theme';

/** Режим суммарной массы (Q4=(a), N-13). */
type DoseMode = 'calculated' | 'manual';

/** Диапазон оценки в UI (Q3=(a): домен >= 1, UI сужает до 5). */
const RATING_OPTIONS = [1, 2, 3, 4, 5] as const;

/**
 * Разбор положительного целого (паттерн lot-form parseWeightGrams, UP-1):
 * /^\d+$/ + Number.isSafeInteger + > 0. Пустая строка — ошибка вызывающей
 * стороны (опциональные поля проверяются до вызова).
 */
function parsePositiveInt(text: string, fieldName: string): { value?: number; error?: string } {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { error: `Поле «${fieldName}»: введите целое число (UP-1)` };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return { error: `Поле «${fieldName}»: значение должно быть положительным целым числом` };
  }
  return { value: parsed };
}

export default function BrewNewScreen() {
  // Рецепты: список ACTIVE из recipes-store (фильтр по умолчанию — ACTIVE);
  // при пустом сторе загружаем при фокусе экрана.
  const recipes = useRecipesStore((state) => state.recipes);
  const recipesLoading = useRecipesStore((state) => state.loading);
  const loadRecipes = useRecipesStore((state) => state.loadList);

  useFocusEffect(
    useCallback(() => {
      if (recipes.length === 0 && !recipesLoading) {
        void loadRecipes();
      }
    }, [recipes.length, recipesLoading, loadRecipes]),
  );

  // Оборудование (RB-EQ3): список ACTIVE из equipment-store; мульти-выбор.
  const equipment = useEquipmentStore((state) => state.equipment);
  const equipmentLoading = useEquipmentStore((state) => state.loading);
  const loadEquipment = useEquipmentStore((state) => state.loadList);

  useFocusEffect(
    useCallback(() => {
      if (equipment.length === 0 && !equipmentLoading) {
        void loadEquipment();
      }
    }, [equipment.length, equipmentLoading, loadEquipment]),
  );

  const createSession = useBrewSessionsStore((state) => state.createSession);
  const error = useBrewSessionsStore((state) => state.error);
  const clearError = useBrewSessionsStore((state) => state.clearError);

  const [recipeId, setRecipeId] = useState<string | null>(null);
  const [servingsText, setServingsText] = useState('1');
  const [doseMode, setDoseMode] = useState<DoseMode>('calculated');
  const [manualDoseText, setManualDoseText] = useState('');
  const [rating, setRating] = useState<number | null>(null);
  const [brewTimeText, setBrewTimeText] = useState('');
  const [yieldText, setYieldText] = useState('');
  const [notes, setNotes] = useState('');
  const [selectedEquipmentIds, setSelectedEquipmentIds] = useState<string[]>([]);
  const [localError, setLocalError] = useState<string | null>(null);

  /** Toggle единицы оборудования в мульти-выборе (RB-EQ3, EQ-3: 0..N). */
  function toggleEquipment(id: string): void {
    setSelectedEquipmentIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  const selectedRecipe: Recipe | null =
    recipes.find((recipe) => recipe.id === recipeId) ?? null;

  /** Рассчитанная масса (только отображение): dose × порции, целые г. */
  function calculatedDoseLabel(): string {
    if (selectedRecipe === null) {
      return 'Выберите рецепт, чтобы рассчитать массу';
    }
    const trimmed = servingsText.trim();
    if (!/^\d+$/.test(trimmed)) {
      return `${selectedRecipe.dose_per_serving_g} г × порции`;
    }
    const servings = Number(trimmed);
    if (!Number.isSafeInteger(servings) || servings <= 0) {
      return `${selectedRecipe.dose_per_serving_g} г × порции`;
    }
    return `${selectedRecipe.dose_per_serving_g} г × ${servings} порц. = ${selectedRecipe.dose_per_serving_g * servings} г`;
  }

  async function submit(): Promise<void> {
    setLocalError(null);
    clearError();

    if (selectedRecipe === null) {
      setLocalError('Выберите рецепт');
      return;
    }

    const servings = parsePositiveInt(servingsText, 'Количество порций');
    if (servings.error !== undefined) {
      setLocalError(servings.error);
      return;
    }

    let totalDoseOverride: number | undefined;
    if (doseMode === 'manual') {
      const manual = parsePositiveInt(manualDoseText, 'Суммарная масса кофе, г');
      if (manual.error !== undefined) {
        setLocalError(manual.error);
        return;
      }
      totalDoseOverride = manual.value;
    }

    let actualBrewTimeS: number | undefined;
    if (brewTimeText.trim() !== '') {
      const parsed = parsePositiveInt(brewTimeText, 'Фактическое время, сек');
      if (parsed.error !== undefined) {
        setLocalError(parsed.error);
        return;
      }
      actualBrewTimeS = parsed.value;
    }

    let actualYieldG: number | undefined;
    if (yieldText.trim() !== '') {
      const parsed = parsePositiveInt(yieldText, 'Фактический выход, г');
      if (parsed.error !== undefined) {
        setLocalError(parsed.error);
        return;
      }
      actualYieldG = parsed.value;
    }

    const draft: CreateSessionDraft = {
      recipeId: selectedRecipe.id,
      servingsCount: servings.value ?? 1,
      rating,
      actualBrewTimeS,
      actualYieldG,
      totalDoseOverride,
      notes,
      equipmentIds: selectedEquipmentIds,
    };

    const view = await createSession(draft);
    if (view !== null) {
      // Успех: переход в детали созданной сессии (план §4 /brew/new).
      router.replace(`/brew/${view.id}`);
    }
    // Неудача: безопасное сообщение стора — в error-баннере (§8).
  }

  return (
    <Screen style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={typography.title}>Новое приготовление</Text>

        {(localError !== null || error !== null) && (
          <ErrorBanner message={localError ?? error ?? ''} />
        )}

        <Text style={typography.label}>РЕЦЕПТ</Text>
        {recipes.length === 0 && !recipesLoading && (
          <EmptyState message="Активных рецептов нет. Создайте рецепт на экране «Рецепты»." />
        )}
        <View style={styles.chipRow}>
          {recipes.map((recipe) => (
            <Chip
              key={recipe.id}
              label={recipe.name}
              selected={recipe.id === recipeId}
              onPress={() => setRecipeId(recipe.id)}
            />
          ))}
        </View>

        <TextField
          label="Количество порций"
          value={servingsText}
          onChangeText={setServingsText}
          placeholder="Например: 2"
          keyboardType="numeric"
        />

        <Text style={typography.label}>СУММАРНАЯ МАССА КОФЕ (N-13)</Text>
        <View style={styles.chipRow}>
          <Chip
            label="Рассчитано"
            selected={doseMode === 'calculated'}
            onPress={() => setDoseMode('calculated')}
          />
          <Chip
            label="Вручную"
            selected={doseMode === 'manual'}
            onPress={() => setDoseMode('manual')}
          />
        </View>
        {doseMode === 'calculated' ? (
          <Text style={typography.caption}>{calculatedDoseLabel()}</Text>
        ) : (
          <TextField
            label="Суммарная масса, г (целое >= 1)"
            value={manualDoseText}
            onChangeText={setManualDoseText}
            placeholder="Например: 40"
            keyboardType="numeric"
          />
        )}

        <Text style={typography.label}>ОБОРУДОВАНИЕ (опционально)</Text>
        {equipment.length === 0 && !equipmentLoading && (
          <EmptyState message="Активного оборудования нет. Добавьте его на экране «Оборудование»." />
        )}
        <View style={styles.chipRow}>
          {equipment.map((item) => (
            <Chip
              key={item.id}
              label={item.name}
              selected={selectedEquipmentIds.includes(item.id)}
              onPress={() => toggleEquipment(item.id)}
            />
          ))}
        </View>
        <Text style={[typography.caption, styles.mb]}>
          Мульти-выбор активных единиц (0..N). Пустой выбор допустим — приготовление
          без оборудования (EQ-3). Снимок настроек equipment фиксируется при создании.
        </Text>

        <Text style={typography.label}>ОЦЕНКА</Text>
        <View style={styles.chipRow}>
          <Chip
            label="Без оценки"
            selected={rating === null}
            onPress={() => setRating(null)}
          />
          {RATING_OPTIONS.map((value) => (
            <Chip
              key={value}
              label={String(value)}
              selected={rating === value}
              onPress={() => setRating(value)}
            />
          ))}
        </View>

        <TextField
          label="Фактическое время, сек (опционально)"
          value={brewTimeText}
          onChangeText={setBrewTimeText}
          placeholder="Например: 180"
          keyboardType="numeric"
        />

        <TextField
          label="Фактический выход, г (опционально)"
          value={yieldText}
          onChangeText={setYieldText}
          placeholder="Например: 500"
          keyboardType="numeric"
        />

        <TextField
          label="Заметка (опционально)"
          value={notes}
          onChangeText={setNotes}
          placeholder="Например: зерно вышло на последнюю треть"
          multiline
        />

        <Text style={[typography.caption, styles.mb]}>
          Дата и время заваривания фиксируются автоматически при отправке (UTC,
          B-11; Q2=(a) — редактирование даты отложено).
        </Text>

        <Button
          label="Создать приготовление"
          onPress={() => void submit()}
          disabled={recipes.length === 0}
          style={styles.mb}
        />
        <Button label="Отмена" variant="secondary" onPress={() => router.back()} />
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  content: {
    paddingBottom: spacing.xl,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginBottom: spacing.md,
  },
  mb: {
    marginBottom: spacing.md,
  },
});