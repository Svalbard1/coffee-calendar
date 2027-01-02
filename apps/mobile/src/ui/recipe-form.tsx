/**
 * Общая форма рецепта (RB-UI2): создание и правка.
 *
 * Единый UI-компонент формы (поля, чипы методов/помолов, IngredientDraft,
 * живая Σ-проверка кофейных долей — Р-3: ровно 10000 bps). Предзаполнение
 * передаётся пропсом `initial` (правка рецепта); создание использует
 * пустое начальное состояние и не меняется по поведению (RB-UI1).
 *
 * Форма не содержит бизнес-логики записи: разбор полей и построение
 * черновика — здесь, валидация и запись — доменный слой/repository
 * через колбэк `onSubmit` (прямых SQL-запросов нет).
 * UI-валидация только локальная: пустые обязательные поля и разбор
 * целых чисел из текста; доменные ошибки показывает вызывающая сторона.
 */
import { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { getBrewMethod, listBrewMethods } from '../domain/recipe/method-catalog';
import type { MethodParamDescriptor } from '../domain/recipe/method-catalog';
import type { GrindSize, IngredientType, IngredientUnit, Recipe, RecipeIngredient } from '../domain/recipe/types';
import { Button, Chip, ErrorBanner, Screen, TextField } from './primitives';
import { colors, spacing, typography } from './theme';

const GRIND_LABELS: ReadonlyArray<{ code: GrindSize; label: string }> = [
  { code: 'FINE', label: 'Тонкий' },
  { code: 'MEDIUM_FINE', label: 'Средне-тонкий' },
  { code: 'MEDIUM', label: 'Средний' },
  { code: 'MEDIUM_COARSE', label: 'Средне-крупный' },
  { code: 'COARSE', label: 'Крупный' },
];

const INGREDIENT_TYPE_LABELS: ReadonlyArray<{ code: IngredientType; label: string }> = [
  { code: 'COFFEE', label: 'Кофе' },
  { code: 'MILK', label: 'Молоко' },
  { code: 'OTHER', label: 'Другое' },
];

interface IngredientDraft {
  type: IngredientType;
  shareBps: string;
  quantity: string;
  unit: IngredientUnit;
  /** Метка ингредиента (§2.4, необязательная): в UI не редактируется;
   *  при правке сохраняется как есть, при создании отсутствует. */
  label?: string;
}

/** Начальное состояние формы (предзаполнение правки; пусто — создание). */
export interface RecipeFormInitial {
  name: string;
  methodCode: string;
  doseG: string;
  description: string;
  notes: string;
  defaultServings: string;
  waterMl: string;
  brewTimeS: string;
  waterTempC: string;
  grindSize: GrindSize | null;
  methodParams: Record<string, string>;
  ingredients: IngredientDraft[];
}

/** Результат разбора формы: ровно структура NewRecipeInput (§2.6). */
export interface RecipeFormDraft {
  name: string;
  method_code: string;
  dose_per_serving_g: number;
  description?: string;
  notes?: string;
  default_servings?: number;
  water_ml?: number;
  brew_time_s?: number;
  water_temp_c?: number;
  grind_size?: GrindSize;
  method_params?: Record<string, number>;
  ingredients: RecipeIngredient[];
}

/** Разбор необязательного целого поля: пусто — undefined; не число — ошибка. */
function parseOptionalInt(text: string, fieldName: string): { value?: number; error?: string } {
  const trimmed = text.trim();
  if (trimmed === '') return { value: undefined };
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed)) {
    return { error: `Поле «${fieldName}»: ожидается целое число` };
  }
  return { value: parsed };
}

/** Пустое начальное состояние формы (создание рецепта). */
export function emptyRecipeFormInitial(): RecipeFormInitial {
  const methods = listBrewMethods();
  return {
    name: '',
    methodCode: methods[0].code,
    doseG: '',
    description: '',
    notes: '',
    defaultServings: '',
    waterMl: '',
    brewTimeS: '',
    waterTempC: '',
    grindSize: null,
    methodParams: {},
    ingredients: [{ type: 'COFFEE', shareBps: '', quantity: '', unit: 'G' }],
  };
}

/**
 * Предзаполнение формы правки из рецепта (§2.6, RB-UI2): числа → строки
 * полей ввода, необязательные атрибуты → '' (пусто), метки ингредиентов
 * сохраняются как есть (в UI не редактируются, §2.4).
 */
export function recipeFormInitialFromRecipe(recipe: Recipe): RecipeFormInitial {
  const methodParams: Record<string, string> = {};
  if (recipe.method_params !== undefined) {
    for (const [key, value] of Object.entries(recipe.method_params)) {
      if (value !== undefined) methodParams[key] = String(value);
    }
  }
  return {
    name: recipe.name,
    methodCode: recipe.method_code,
    doseG: String(recipe.dose_per_serving_g),
    description: recipe.description ?? '',
    notes: recipe.notes ?? '',
    defaultServings: recipe.default_servings !== undefined ? String(recipe.default_servings) : '',
    waterMl: recipe.water_ml !== undefined ? String(recipe.water_ml) : '',
    brewTimeS: recipe.brew_time_s !== undefined ? String(recipe.brew_time_s) : '',
    waterTempC: recipe.water_temp_c !== undefined ? String(recipe.water_temp_c) : '',
    grindSize: recipe.grind_size ?? null,
    methodParams,
    ingredients: recipe.ingredients.map(
      (ingredient): IngredientDraft =>
        ingredient.ingredient_type === 'COFFEE'
          ? {
              type: 'COFFEE',
              shareBps: ingredient.share_bps !== undefined ? String(ingredient.share_bps) : '',
              quantity: '',
              unit: 'G',
              ...(ingredient.label !== undefined ? { label: ingredient.label } : {}),
            }
          : {
              type: ingredient.ingredient_type,
              shareBps: '',
              quantity: ingredient.quantity !== undefined ? String(ingredient.quantity) : '',
              unit: ingredient.unit ?? 'G',
              ...(ingredient.label !== undefined ? { label: ingredient.label } : {}),
            },
    ),
  };
}

/**
 * Форма рецепта. `onSubmit` получает разобранный черновик (структура
 * NewRecipeInput); возврат промиса boolean — успех записи (навигацию
 * делает вызывающая сторона). `error`/`clearError` — безопасные
 * сообщения стора (локальные ошибки разбора — отдельный баннер).
 */
export function RecipeForm({
  title,
  submitLabel,
  initial,
  error,
  clearError,
  onSubmit,
  onCancel,
}: {
  title: string;
  submitLabel: string;
  initial: RecipeFormInitial;
  error: string | null;
  clearError(): void;
  onSubmit(draft: RecipeFormDraft): Promise<boolean>;
  onCancel(): void;
}) {
  const methods = useMemo(() => listBrewMethods(), []);
  const [name, setName] = useState(initial.name);
  const [methodCode, setMethodCode] = useState(initial.methodCode);
  const [doseG, setDoseG] = useState(initial.doseG);
  const [description, setDescription] = useState(initial.description);
  const [notes, setNotes] = useState(initial.notes);
  const [defaultServings, setDefaultServings] = useState(initial.defaultServings);
  const [waterMl, setWaterMl] = useState(initial.waterMl);
  const [brewTimeS, setBrewTimeS] = useState(initial.brewTimeS);
  const [waterTempC, setWaterTempC] = useState(initial.waterTempC);
  const [grindSize, setGrindSize] = useState<GrindSize | null>(initial.grindSize);
  const [methodParams, setMethodParams] = useState<Record<string, string>>(initial.methodParams);
  const [ingredients, setIngredients] = useState<IngredientDraft[]>(initial.ingredients);
  const [localError, setLocalError] = useState<string | null>(null);

  const method = getBrewMethod(methodCode);
  const paramDescriptors: ReadonlyArray<[string, MethodParamDescriptor]> =
    method !== undefined
      ? Object.entries(method.params).filter(
          (entry): entry is [string, MethodParamDescriptor] => entry[1] !== undefined,
        )
      : [];

  // Живая сумма кофейных долей: доменный инвариант Р-3 — ровно 10000 bps.
  const coffeeShareSum = useMemo(() => {
    let sum = 0;
    for (const item of ingredients) {
      if (item.type !== 'COFFEE') continue;
      const parsed = Number(item.shareBps.trim());
      if (item.shareBps.trim() !== '' && Number.isInteger(parsed)) sum += parsed;
    }
    return sum;
  }, [ingredients]);
  const coffeeCount = ingredients.filter((item) => item.type === 'COFFEE').length;

  function updateIngredient(index: number, patch: Partial<IngredientDraft>) {
    setIngredients((current) =>
      current.map((item, i) => (i === index ? { ...item, ...patch } : item)),
    );
    // RB-FIX1: любое изменение входных данных сбрасывает локальную ошибку.
    setLocalError(null);
  }

  function addIngredient() {
    setIngredients((current) => [...current, { type: 'MILK', shareBps: '', quantity: '', unit: 'ML' }]);
    setLocalError(null);
  }

  function removeIngredient(index: number) {
    setIngredients((current) => current.filter((_, i) => i !== index));
    setLocalError(null);
  }

  async function submit() {
    setLocalError(null);
    clearError();

    if (name.trim() === '') {
      setLocalError('Укажите название рецепта');
      return;
    }
    const dose = parseOptionalInt(doseG, 'Доза, г');
    if (dose.error !== undefined) {
      setLocalError(dose.error);
      return;
    }
    if (dose.value === undefined || dose.value < 1) {
      setLocalError('Доза на порцию обязательна (целое ≥ 1 г)');
      return;
    }

    const optionalFields: Array<[string, string, string]> = [
      ['default_servings', defaultServings, 'Порций по умолчанию'],
      ['water_ml', waterMl, 'Вода, мл'],
      ['brew_time_s', brewTimeS, 'Время, с'],
      ['water_temp_c', waterTempC, 'Температура, °C'],
    ];
    const optionals: Record<string, number> = {};
    for (const [key, text, label] of optionalFields) {
      const parsed = parseOptionalInt(text, label);
      if (parsed.error !== undefined) {
        setLocalError(parsed.error);
        return;
      }
      if (parsed.value !== undefined) optionals[key] = parsed.value;
    }

    const params: Record<string, number> = {};
    for (const [key] of paramDescriptors) {
      const descriptor = method !== undefined ? method.params[key] : undefined;
      const text = methodParams[key] ?? '';
      const parsed = parseOptionalInt(text, descriptor?.label ?? key);
      if (parsed.error !== undefined) {
        setLocalError(parsed.error);
        return;
      }
      if (parsed.value !== undefined) params[key] = parsed.value;
    }

    const builtIngredients: RecipeIngredient[] = [];
    for (const [index, item] of ingredients.entries()) {
      // position: целое ≥ 1, 1-based (§2.4, validation.ts).
      const position = index + 1;
      if (item.type === 'COFFEE') {
        const parsed = parseOptionalInt(item.shareBps, 'Доля кофе, bps');
        if (parsed.error !== undefined) {
          setLocalError(parsed.error);
          return;
        }
        builtIngredients.push({
          ingredient_type: 'COFFEE',
          position,
          share_bps: parsed.value ?? 0,
          ...(item.label !== undefined && item.label !== '' ? { label: item.label } : {}),
        });
      } else {
        const parsed = parseOptionalInt(item.quantity, 'Количество');
        if (parsed.error !== undefined) {
          setLocalError(parsed.error);
          return;
        }
        builtIngredients.push({
          ingredient_type: item.type,
          position,
          quantity: parsed.value ?? 0,
          unit: item.unit,
          ...(item.label !== undefined && item.label !== '' ? { label: item.label } : {}),
        });
      }
    }

    const draft: RecipeFormDraft = {
      name: name.trim(),
      method_code: methodCode,
      dose_per_serving_g: dose.value,
      ingredients: builtIngredients,
      ...(description.trim() !== '' ? { description: description.trim() } : {}),
      ...(notes.trim() !== '' ? { notes: notes.trim() } : {}),
      ...(grindSize !== null ? { grind_size: grindSize } : {}),
      ...(Object.keys(params).length > 0 ? { method_params: params } : {}),
      ...(optionals.default_servings !== undefined ? { default_servings: optionals.default_servings } : {}),
      ...(optionals.water_ml !== undefined ? { water_ml: optionals.water_ml } : {}),
      ...(optionals.brew_time_s !== undefined ? { brew_time_s: optionals.brew_time_s } : {}),
      ...(optionals.water_temp_c !== undefined ? { water_temp_c: optionals.water_temp_c } : {}),
    };

    const ok = await onSubmit(draft);
    if (!ok) {
      // Ошибка уже отражена в safe-сообщении стора (error-баннер).
      return;
    }
  }

  return (
    <Screen style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={typography.title}>{title}</Text>

        {(localError !== null || error !== null) && (
          <ErrorBanner message={localError ?? error ?? ''} />
        )}

        <TextField label="Название" value={name} onChangeText={(text) => { setName(text); setLocalError(null); }} placeholder="Например: утренняя воронка" />

        <Text style={typography.label}>МЕТОД</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
          {methods.map((item) => (
            <Chip
              key={item.code}
              label={item.displayName}
              selected={item.code === methodCode}
              onPress={() => {
                setMethodCode(item.code);
                setLocalError(null);
              }}
            />
          ))}
        </ScrollView>

        <TextField
          label="Доза на порцию, г"
          value={doseG}
          onChangeText={(text) => {
            setDoseG(text);
            setLocalError(null);
          }}
          placeholder="Например: 18"
          keyboardType="numeric"
        />

        <Text style={typography.label}>СОСТАВ</Text>
        {ingredients.map((item, index) => (
          <View key={index} style={styles.ingredientCard}>
            <View style={styles.ingredientHeader}>
              <View style={styles.chipRow}>
                {INGREDIENT_TYPE_LABELS.map((type) => (
                  <Chip
                    key={type.code}
                    label={type.label}
                    selected={item.type === type.code}
                    onPress={() => updateIngredient(index, { type: type.code })}
                  />
                ))}
              </View>
              {ingredients.length > 1 && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Удалить ингредиент"
                  style={styles.removeButton}
                  onPress={() => removeIngredient(index)}
                >
                  <Text style={styles.removeButtonText}>×</Text>
                </Pressable>
              )}
            </View>
            {item.type === 'COFFEE' ? (
              <TextField
                label={`Доля кофе, bps (100 bps = 1%) — ${Number(item.shareBps.trim() || 0) / 100}%`}
                value={item.shareBps}
                onChangeText={(text) => updateIngredient(index, { shareBps: text })}
                placeholder="Например: 7000 = 70%"
                keyboardType="numeric"
              />
            ) : (
              <View style={styles.ingredientFields}>
                <TextField
                  label="Количество"
                  value={item.quantity}
                  onChangeText={(text) => updateIngredient(index, { quantity: text })}
                  placeholder="Например: 100"
                  keyboardType="numeric"
                  style={styles.flexField}
                />
                <View style={styles.unitRow}>
                  {(['G', 'ML'] as const).map((unit) => (
                    <Chip
                      key={unit}
                      label={unit === 'G' ? 'г' : 'мл'}
                      selected={item.unit === unit}
                      onPress={() => updateIngredient(index, { unit })}
                    />
                  ))}
                </View>
              </View>
            )}
          </View>
        ))}
        <Button label="+ Ингредиент" variant="secondary" onPress={addIngredient} style={styles.mb} />
        {coffeeCount > 0 && (
          <Text style={[typography.caption, coffeeShareSum === 10000 ? styles.okCaption : styles.warnCaption]}>
            Σ кофейных долей: {coffeeShareSum / 100}% — требуется ровно 100% (Р-3)
          </Text>
        )}

        <Text style={typography.label}>ПОДРОБНО (необязательно)</Text>
        <TextField label="Описание" value={description} onChangeText={(text) => { setDescription(text); setLocalError(null); }} multiline placeholder="Краткое описание рецепта" />
        <TextField label="Заметки" value={notes} onChangeText={(text) => { setNotes(text); setLocalError(null); }} multiline placeholder="Личные заметки" />

        <View style={styles.chipRow}>
          {GRIND_LABELS.map((item) => (
            <Chip
              key={item.code}
              label={item.label}
              selected={grindSize === item.code}
              onPress={() => {
                setGrindSize(grindSize === item.code ? null : item.code);
                setLocalError(null);
              }}
            />
          ))}
        </View>

        <View style={styles.gridRow}>
          <TextField label="Порций по умолчанию" value={defaultServings} onChangeText={(text) => { setDefaultServings(text); setLocalError(null); }} placeholder="—" keyboardType="numeric" style={styles.gridField} />
          <TextField label="Вода, мл" value={waterMl} onChangeText={(text) => { setWaterMl(text); setLocalError(null); }} placeholder="—" keyboardType="numeric" style={styles.gridField} />
        </View>
        <View style={styles.gridRow}>
          <TextField label="Время, с" value={brewTimeS} onChangeText={(text) => { setBrewTimeS(text); setLocalError(null); }} placeholder="—" keyboardType="numeric" style={styles.gridField} />
          <TextField label="Температура, °C" value={waterTempC} onChangeText={(text) => { setWaterTempC(text); setLocalError(null); }} placeholder="—" keyboardType="numeric" style={styles.gridField} />
        </View>

        {paramDescriptors.map(([key, descriptor]) => (
          <TextField
            key={key}
            label={`${descriptor.label} (${descriptor.unit}; ${descriptor.min}..${descriptor.max})`}
            value={methodParams[key] ?? ''}
            onChangeText={(text) => {
              setMethodParams((current) => ({ ...current, [key]: text }));
              setLocalError(null);
            }}
            placeholder={`${descriptor.min}..${descriptor.max}`}
            keyboardType="numeric"
          />
        ))}

        <Button label={submitLabel} onPress={() => void submit()} style={styles.mb} />
        <Button label="Отмена" variant="secondary" onPress={onCancel} />
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  screen: { padding: 0 },
  content: { padding: spacing.lg, paddingBottom: spacing.xl },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: spacing.sm },
  ingredientCard: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    padding: spacing.md,
    marginBottom: spacing.sm,
    backgroundColor: colors.surface,
  },
  ingredientHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  removeButton: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.errorBackground,
  },
  removeButtonText: { fontSize: 16, color: colors.danger, fontWeight: '700' },
  ingredientFields: { flexDirection: 'row', alignItems: 'flex-end', gap: spacing.sm },
  flexField: { flex: 1 },
  unitRow: { flexDirection: 'row', paddingBottom: 4 },
  gridRow: { flexDirection: 'row', gap: spacing.sm },
  gridField: { flex: 1 },
  mb: { marginBottom: spacing.sm, marginTop: spacing.sm },
  okCaption: { color: colors.success, marginBottom: spacing.sm },
  warnCaption: { color: colors.danger, marginBottom: spacing.sm },
});