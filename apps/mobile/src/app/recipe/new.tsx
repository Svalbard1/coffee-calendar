/**
 * Экран создания рецепта (RB-UI1).
 *
 * Форма строит NewRecipeInput и передаёт его в RecipeRepository через
 * стор (прямых SQL-запросов нет; вся валидация — доменный слой:
 * §2.4 состав, §2.5 method_params, инварианты dose/name).
 * UI-валидация только локальная: пустые обязательные поля и разбор
 * целых чисел из текста; доменные ошибки показываются баннером стора.
 */
import { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';

import { getBrewMethod, listBrewMethods } from '../../domain/recipe/method-catalog';
import type { MethodParamDescriptor } from '../../domain/recipe/method-catalog';
import type { GrindSize, IngredientType, IngredientUnit, NewRecipeInput, RecipeIngredient } from '../../domain/recipe/types';
import { useRecipesStore } from '../../state/app-stores';
import { Button, Chip, ErrorBanner, Screen, TextField } from '../../ui/primitives';
import { colors, spacing, typography } from '../../ui/theme';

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

export default function NewRecipeScreen() {
  const create = useRecipesStore((state) => state.create);
  const error = useRecipesStore((state) => state.error);
  const clearError = useRecipesStore((state) => state.clearError);

  const methods = useMemo(() => listBrewMethods(), []);
  const [name, setName] = useState('');
  const [methodCode, setMethodCode] = useState(methods[0].code);
  const [doseG, setDoseG] = useState('');
  const [description, setDescription] = useState('');
  const [notes, setNotes] = useState('');
  const [defaultServings, setDefaultServings] = useState('');
  const [waterMl, setWaterMl] = useState('');
  const [brewTimeS, setBrewTimeS] = useState('');
  const [waterTempC, setWaterTempC] = useState('');
  const [grindSize, setGrindSize] = useState<GrindSize | null>(null);
  const [methodParams, setMethodParams] = useState<Record<string, string>>({});
  const [ingredients, setIngredients] = useState<IngredientDraft[]>([
    { type: 'COFFEE', shareBps: '', quantity: '', unit: 'G' },
  ]);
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
  }

  function addIngredient() {
    setIngredients((current) => [...current, { type: 'MILK', shareBps: '', quantity: '', unit: 'ML' }]);
  }

  function removeIngredient(index: number) {
    setIngredients((current) => current.filter((_, i) => i !== index));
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
        });
      }
    }

    const input: NewRecipeInput = {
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

    const ok = await create(input);
    if (ok) {
      router.back();
    }
  }

  return (
    <Screen style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={typography.title}>Новый рецепт</Text>

        {(localError !== null || error !== null) && (
          <ErrorBanner message={localError ?? error ?? ''} />
        )}

        <TextField label="Название" value={name} onChangeText={setName} placeholder="Например: утренняя воронка" />

        <Text style={typography.label}>МЕТОД</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
          {methods.map((item) => (
            <Chip
              key={item.code}
              label={item.displayName}
              selected={item.code === methodCode}
              onPress={() => setMethodCode(item.code)}
            />
          ))}
        </ScrollView>

        <TextField
          label="Доза на порцию, г"
          value={doseG}
          onChangeText={setDoseG}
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
        <TextField label="Описание" value={description} onChangeText={setDescription} multiline placeholder="Краткое описание рецепта" />
        <TextField label="Заметки" value={notes} onChangeText={setNotes} multiline placeholder="Личные заметки" />

        <View style={styles.chipRow}>
          {GRIND_LABELS.map((item) => (
            <Chip
              key={item.code}
              label={item.label}
              selected={grindSize === item.code}
              onPress={() => setGrindSize(grindSize === item.code ? null : item.code)}
            />
          ))}
        </View>

        <View style={styles.gridRow}>
          <TextField label="Порций по умолчанию" value={defaultServings} onChangeText={setDefaultServings} placeholder="—" keyboardType="numeric" style={styles.gridField} />
          <TextField label="Вода, мл" value={waterMl} onChangeText={setWaterMl} placeholder="—" keyboardType="numeric" style={styles.gridField} />
        </View>
        <View style={styles.gridRow}>
          <TextField label="Время, с" value={brewTimeS} onChangeText={setBrewTimeS} placeholder="—" keyboardType="numeric" style={styles.gridField} />
          <TextField label="Температура, °C" value={waterTempC} onChangeText={setWaterTempC} placeholder="—" keyboardType="numeric" style={styles.gridField} />
        </View>

        {paramDescriptors.map(([key, descriptor]) => (
          <TextField
            key={key}
            label={`${descriptor.label} (${descriptor.unit}; ${descriptor.min}..${descriptor.max})`}
            value={methodParams[key] ?? ''}
            onChangeText={(text) => setMethodParams((current) => ({ ...current, [key]: text }))}
            placeholder={`${descriptor.min}..${descriptor.max}`}
            keyboardType="numeric"
          />
        ))}

        <Button label="Создать рецепт" onPress={() => void submit()} style={styles.mb} />
        <Button label="Отмена" variant="secondary" onPress={() => router.back()} />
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