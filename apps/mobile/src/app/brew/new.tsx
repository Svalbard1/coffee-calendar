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
import { useCallback, useMemo, useState } from 'react';
import { Modal, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';

import type { Recipe } from '../../domain/recipe/types';
import { allocateDose, mergeByLot } from '../../domain/brew-session/allocation';
import { calculateSessionCost, formatMinorUnits, perServingCostMinor } from '../../domain/brew-session/cost';
import type { CostConsumptionRow } from '../../domain/brew-session/cost';
import { useBrewSessionsStore, useEquipmentStore, useInventoryStore, useRecipesStore } from '../../state/app-stores';
import type { CreateSessionDraft } from '../../state/brew-session-store';
import { Button, Chip, EmptyState, ErrorBanner, Screen, TextField } from '../../ui/primitives';
import { colors, spacing, typography } from '../../ui/theme';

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

  // Склад (RB-CONS1): ACTIVE-партии и их остатки для выбора партий.
  const lots = useInventoryStore((state) => state.lots);
  const balances = useInventoryStore((state) => state.balances);
  const inventoryLoading = useInventoryStore((state) => state.loading);
  const loadLots = useInventoryStore((state) => state.loadList);

  useFocusEffect(
    useCallback(() => {
      if (lots.length === 0 && !inventoryLoading) {
        void loadLots();
      }
    }, [lots.length, inventoryLoading, loadLots]),
  );

  // RD-B4: диалог подтверждения дефицита (pendingShortage из стора).
  const pendingShortage = useBrewSessionsStore((state) => state.pendingShortage);
  const confirmShortage = useBrewSessionsStore((state) => state.confirmShortage);
  const cancelShortage = useBrewSessionsStore((state) => state.cancelShortage);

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
  /** RB-CONS1: выбор партии на COFFEE-компонент (position → lot_id). */
  const [lotSelection, setLotSelection] = useState<Record<number, string>>({});

  /** Toggle единицы оборудования в мульти-выборе (RB-EQ3, EQ-3: 0..N). */
  function toggleEquipment(id: string): void {
    setSelectedEquipmentIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
    // RB-FIX1: изменение входных данных сбрасывает локальную ошибку.
    setLocalError(null);
  }

  const selectedRecipe: Recipe | null =
    recipes.find((recipe) => recipe.id === recipeId) ?? null;

  /** RB-CONS1: ACTIVE-партии (tombstone не предлагаются — И-7). */
  const activeLots = useMemo(() => lots.filter((lot) => lot.deleted_at === null), [lots]);

  /** RB-CONS1: COFFEE-компоненты выбранного рецепта (аллокация обязательна). */
  const coffeeComponents = useMemo(() => {
    if (selectedRecipe === null) {
      return [];
    }
    return selectedRecipe.ingredients.filter(
      (ingredient) => ingredient.ingredient_type === 'COFFEE',
    );
  }, [selectedRecipe]);

  /**
   * RB-FIN1: превью стоимости (Q1/Q2) — кандидатные строки расхода текущей
   * аллокации × purchase-факты выбранных партий; тот же доменный модуль,
   * что и заморозка при создании (allocateDose → mergeByLot →
   * calculateSessionCost, целочисленная арифметика И-13/UP-1).
   * null — превью недоступно (рецепт не выбран, аллокация не завершена,
   * ввод некорректен); отображается как «—». Блокировку сохранения НЕ
   * вводим (Q2).
   */
  const costPreview = useMemo(() => {
    if (selectedRecipe === null) {
      return null;
    }
    const servingsParsed = parsePositiveInt(servingsText, 'Количество порций');
    if (servingsParsed.error !== undefined || servingsParsed.value === undefined) {
      return null;
    }
    let totalDose: number;
    if (doseMode === 'manual') {
      const manual = parsePositiveInt(manualDoseText, 'Суммарная масса кофе, г');
      if (manual.error !== undefined || manual.value === undefined) {
        return null;
      }
      totalDose = manual.value;
    } else {
      totalDose = selectedRecipe.dose_per_serving_g * servingsParsed.value;
    }
    if (!Number.isSafeInteger(totalDose)) {
      return null;
    }
    if (coffeeComponents.length === 0) {
      return null;
    }
    for (const ingredient of coffeeComponents) {
      if (lotSelection[ingredient.position] === undefined) {
        return null;
      }
    }
    // Зеркало repository.create(): те же распределение и слияние по
    // партиям, иначе превью разойдётся с замороженным значением.
    const components = coffeeComponents
      .slice()
      .sort((a, b) => a.position - b.position)
      .map((ingredient) => ({
        position: ingredient.position,
        share_bps: ingredient.share_bps ?? 0,
      }));
    const allocated = allocateDose(totalDose, components);
    const gramsByPosition = new Map<number, number>(
      allocated.map((item) => [item.position, item.grams]),
    );
    const rowsWithLots = components.map((component) => ({
      position: component.position,
      lot_id: lotSelection[component.position],
      share_bps: component.share_bps,
      grams: gramsByPosition.get(component.position) ?? 0,
    }));
    const consumptionRows = mergeByLot(rowsWithLots);
    const lotById = new Map(activeLots.map((lot) => [lot.id, lot]));
    const costRows: CostConsumptionRow[] = [];
    for (const row of consumptionRows) {
      const lot = lotById.get(row.lot_id);
      if (lot === undefined) {
        // Партия удалена между выбором и превью — расчёт недоступен.
        return null;
      }
      costRows.push({ grams: row.grams, lot });
    }
    return { result: calculateSessionCost(costRows), servings: servingsParsed.value };
  }, [selectedRecipe, servingsText, doseMode, manualDoseText, coffeeComponents, lotSelection, activeLots]);

  /** RB-FIN1: строка превью «Стоимость»: считаемая → общая + на порцию; иначе «—». */
  const costPreviewLabel = (() => {
    if (costPreview === null) {
      return '—';
    }
    const { result, servings } = costPreview;
    if (result.calculatedCostMinor === null || result.currency === null) {
      return '—';
    }
    const perServing = perServingCostMinor(result.calculatedCostMinor, servings);
    if (perServing === null) {
      return '—';
    }
    return (
      `Общая: ${formatMinorUnits(result.calculatedCostMinor)} ${result.currency}`
      + ` · на порцию: ${formatMinorUnits(perServing)} ${result.currency}`
    );
  })();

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

    // RB-CONS1: каждый COFFEE-компонент рецепта обязан иметь выбранную
    // партию (§1.4.2: запись чашки без выбранной партии невозможна).
    for (const ingredient of coffeeComponents) {
      if (lotSelection[ingredient.position] === undefined) {
        const label = ingredient.label ?? `компонент ${ingredient.position}`;
        setLocalError(`Выберите партию для компонента «${label}»`);
        return;
      }
    }
    const lotAllocations = coffeeComponents.map((ingredient) => ({
      ingredient_position: ingredient.position,
      lot_id: lotSelection[ingredient.position],
    }));

    const draft: CreateSessionDraft = {
      recipeId: selectedRecipe.id,
      servingsCount: servings.value ?? 1,
      rating,
      actualBrewTimeS,
      actualYieldG,
      totalDoseOverride,
      notes,
      equipmentIds: selectedEquipmentIds,
      lotAllocations,
    };

    const view = await createSession(draft);
    if (view !== null) {
      // Успех: переход в детали созданной сессии (план §4 /brew/new).
      router.replace(`/brew/${view.id}`);
    }
    // Неудача: безопасное сообщение стора — в error-баннере (§8);
    // дефицит без подтверждения — RD-B4-диалог (pendingShortage).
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
              onPress={() => {
                setRecipeId(recipe.id);
                // Смена рецепта сбрасывает выбор партий (позиции компонентов
                // нового рецепта не обязаны совпадать со старым выбором).
                setLotSelection({});
                // RB-FIX1: изменение входных данных сбрасывает локальную ошибку.
                setLocalError(null);
              }}
            />
          ))}
        </View>

        <TextField
          label="Количество порций"
          value={servingsText}
          onChangeText={(text) => {
            setServingsText(text);
            setLocalError(null);
          }}
          placeholder="Например: 2"
          keyboardType="numeric"
        />

        <Text style={typography.label}>СУММАРНАЯ МАССА КОФЕ (N-13)</Text>
        <View style={styles.chipRow}>
          <Chip
            label="Рассчитано"
            selected={doseMode === 'calculated'}
            onPress={() => {
              setDoseMode('calculated');
              setLocalError(null);
            }}
          />
          <Chip
            label="Вручную"
            selected={doseMode === 'manual'}
            onPress={() => {
              setDoseMode('manual');
              setLocalError(null);
            }}
          />
        </View>
        {doseMode === 'calculated' ? (
          <Text style={typography.caption}>{calculatedDoseLabel()}</Text>
        ) : (
          <TextField
            label="Суммарная масса, г (целое >= 1)"
            value={manualDoseText}
            onChangeText={(text) => {
              setManualDoseText(text);
              setLocalError(null);
            }}
            placeholder="Например: 40"
            keyboardType="numeric"
          />
        )}

        {selectedRecipe !== null && (
          <>
            <Text style={typography.label}>КОФЕ И ПАРТИИ (RB-CONS1)</Text>
            {activeLots.length === 0 && !inventoryLoading && (
              <EmptyState message="Активных партий нет. Создайте партию и зафиксируйте покупку на экране «Склад»." />
            )}
            {coffeeComponents.map((ingredient) => (
              <View key={ingredient.position} style={styles.lotBlock}>
                <Text style={typography.caption}>
                  {ingredient.label ?? `Компонент ${ingredient.position}`}
                  {ingredient.share_bps !== undefined
                    ? ` — ${ingredient.share_bps / 100} %`
                    : ''}
                </Text>
                <View style={styles.chipRow}>
                  {activeLots.map((lot) => (
                    <Chip
                      key={lot.id}
                      label={`${lot.name} — остаток ${balances[lot.id] ?? 0} г`}
                      selected={lotSelection[ingredient.position] === lot.id}
                      onPress={() => {
                        setLotSelection((prev) => ({
                          ...prev,
                          [ingredient.position]: lot.id,
                        }));
                        // RB-FIX1: изменение входных данных сбрасывает локальную ошибку.
                        setLocalError(null);
                      }}
                    />
                  ))}
                </View>
              </View>
            ))}
            <Text style={[typography.caption, styles.mb]}>
              Одна партия на компонент; несколько компонентов могут выбрать одну
              партию — repository объединит их в одну строку расхода с суммой долей
              (Q3). Дефицит партии подтверждается отдельно (RD-B4).
            </Text>

            {/* RB-FIN1: превью стоимости (RD-B2) — из текущей аллокации;
                не считаемая → «—». Блокировку сохранения не вводим (Q2). */}
            <Text style={typography.label}>СТОИМОСТЬ (превью)</Text>
            <Text style={typography.body}>{costPreviewLabel}</Text>
          </>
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
            onPress={() => {
              setRating(null);
              setLocalError(null);
            }}
          />
          {RATING_OPTIONS.map((value) => (
            <Chip
              key={value}
              label={String(value)}
              selected={rating === value}
              onPress={() => {
                setRating(value);
                setLocalError(null);
              }}
            />
          ))}
        </View>

        <TextField
          label="Фактическое время, сек (опционально)"
          value={brewTimeText}
          onChangeText={(text) => {
            setBrewTimeText(text);
            setLocalError(null);
          }}
          placeholder="Например: 180"
          keyboardType="numeric"
        />

        <TextField
          label="Фактический выход, г (опционально)"
          value={yieldText}
          onChangeText={(text) => {
            setYieldText(text);
            setLocalError(null);
          }}
          placeholder="Например: 500"
          keyboardType="numeric"
        />

        <TextField
          label="Заметка (опционально)"
          value={notes}
          onChangeText={(text) => {
            setNotes(text);
            setLocalError(null);
          }}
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

        {pendingShortage !== null && (
          <Modal transparent animationType="fade" visible>
            <View style={styles.dialogOverlay}>
              <View style={styles.dialogCard}>
                <Text style={typography.title}>Недостаточно кофе (RD-B4)</Text>
                <Text style={typography.caption}>Партия: {pendingShortage.lotName}</Text>
                <Text style={typography.caption}>
                  Текущий остаток: {pendingShortage.balanceGrams} г
                </Text>
                <Text style={typography.caption}>
                  Требуется: {pendingShortage.requiredGrams} г
                </Text>
                <Text style={typography.caption}>
                  Ожидаемый остаток: {pendingShortage.resultingBalanceGrams} г
                </Text>
                <Text style={[typography.caption, styles.mb]}>
                  Подтверждение разрешит перерасход одной сессии (Q1=(a)): итоговый
                  остаток партии может стать отрицательным; новые списания на партию
                  будут заблокированы, пока остаток не станет ≥ 0 (И-9).
                </Text>
                <View style={styles.dialogButtons}>
                  <Button label="Отмена" variant="secondary" onPress={cancelShortage} />
                  <Button
                    label="Подтвердить расход"
                    onPress={() => void confirmShortage()}
                  />
                </View>
              </View>
            </View>
          </Modal>
        )}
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
  lotBlock: {
    marginBottom: spacing.sm,
  },
  mb: {
    marginBottom: spacing.md,
  },
  dialogOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.lg,
  },
  dialogCard: {
    backgroundColor: colors.surface,
    borderRadius: 12,
    padding: spacing.lg,
    width: '100%',
  },
  dialogButtons: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
});