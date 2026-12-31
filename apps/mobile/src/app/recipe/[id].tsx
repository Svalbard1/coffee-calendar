/**
 * Экран деталей рецепта (RB-UI1).
 *
 * Чтение — RecipeRepository.getById через стор (tombstone исключён:
 * удалённый рецепт → «не найден»). Действия: архивирование/восстановление,
 * копирование, удаление (tombstone, с подтверждением). Правка атрибутов
 * и состава добавлена в RB-UI2 (кнопка «Править», только ACTIVE — Q1-a
 * решения владельца 2026-12-29): переход на экран /recipe/edit/:id.
 * Секция «Оборудование» добавлена в RB-EQ2: список активных связей
 * (EQ-15), inline-добавление только активного оборудования, снятие
 * связи; tombstone-оборудование помечается бейджем «УДАЛЕНО».
 * Ошибки link/unlink отображаются через ErrorBanner в секции «Оборудование».
 */
import { useCallback, useEffect, useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';

import { getEquipmentType } from '../../domain/equipment/type-catalog';
import { getBrewMethod } from '../../domain/recipe/method-catalog';
import type { Recipe, RecipeIngredient } from '../../domain/recipe/types';
import { useEquipmentStore, useRecipesStore } from '../../state/app-stores';
import { Badge, Button, Chip, ErrorBanner, Screen } from '../../ui/primitives';
import { colors, radii, spacing, typography } from '../../ui/theme';

const GRIND_LABELS: Record<string, string> = {
  FINE: 'Тонкий',
  MEDIUM_FINE: 'Средне-тонкий',
  MEDIUM: 'Средний',
  MEDIUM_COARSE: 'Средне-крупный',
  COARSE: 'Крупный',
};

function ingredientLine(ingredient: RecipeIngredient, doseG: number): string {
  if (ingredient.ingredient_type === 'COFFEE') {
    const share = ingredient.share_bps ?? 0;
    const grams = Math.round((doseG * share) / 100) / 100;
    return `Кофе — ${share / 100}% (${grams} г на порцию)`;
  }
  const label = ingredient.ingredient_type === 'MILK' ? 'Молоко' : 'Другое';
  const unit = ingredient.unit === 'ML' ? 'мл' : 'г';
  return `${label} — ${ingredient.quantity ?? 0} ${unit}`;
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.row}>
      <Text style={typography.label}>{label}</Text>
      <Text style={typography.body}>{value}</Text>
    </View>
  );
}

export default function RecipeDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const detail = useRecipesStore((state) => state.detail);
  const error = useRecipesStore((state) => state.error);
  const loadDetail = useRecipesStore((state) => state.loadDetail);
  const archive = useRecipesStore((state) => state.archive);
  const restore = useRecipesStore((state) => state.restore);
  const copy = useRecipesStore((state) => state.copy);
  const remove = useRecipesStore((state) => state.remove);
  // RB-EQ2: секция «Оборудование» — связи рецепта (EQ-15) + активное
  // оборудование для inline-добавления.
  const equipmentLinks = useEquipmentStore((state) => state.recipeLinks);
  const loadRecipeLinks = useEquipmentStore((state) => state.loadRecipeLinks);
  const linkEquipment = useEquipmentStore((state) => state.link);
  const unlinkEquipment = useEquipmentStore((state) => state.unlink);
  const equipmentList = useEquipmentStore((state) => state.equipment);
  const loadEquipmentList = useEquipmentStore((state) => state.loadList);
  const equipmentError = useEquipmentStore((state) => state.error);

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

  // RB-EQ2: загрузка связей (EQ-15) и списка оборудования при входе.
  useEffect(() => {
    void loadRecipeLinks(id);
    void loadEquipmentList();
  }, [id, loadRecipeLinks, loadEquipmentList]);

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

  const method = getBrewMethod(detail.method_code);
  const methodLabel = method !== undefined ? method.displayName : detail.method_code;
  const archived = detail.status === 'ARCHIVED';
  // id фиксируется в теле компонента после null-гейта: в замыканиях
  // сужение TypeScript не сохраняет.
  const detailId = detail.id;
  // Inline-добавление: только активное оборудование, ещё не связанное
  // (EQ-13: уникальная активная пара recipe+equipment).
  const linkedIds = new Set(
    (equipmentLinks ?? []).map((view) => view.link.equipment_id),
  );
  const availableEquipment = equipmentList.filter(
    (item) => item.deleted_at === null && !linkedIds.has(item.id),
  );

  async function runAction(action: () => Promise<boolean>) {
    const ok = await action();
    if (ok) router.back();
  }

  function confirmDelete() {
    Alert.alert(
      'Удалить рецепт?',
      'Запись будет помечена удалённой (tombstone, §2.2) и скрыта из списка. Физическое удаление не выполняется.',
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Удалить',
          style: 'destructive',
          onPress: () => void runAction(() => remove(detailId)),
        },
      ],
    );
  }

  return (
    <Screen style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.headerRow}>
          <Text style={[typography.title, styles.flexTitle]}>{detail.name}</Text>
          <Badge label={archived ? 'АРХИВ' : 'АКТИВЕН'} archived={archived} />
        </View>

        {error !== null && <ErrorBanner message={error} />}

        <DetailRow label="Метод" value={methodLabel} />
        <DetailRow label="Доза" value={`${detail.dose_per_serving_g} г на порцию`} />
        {detail.description !== undefined && <DetailRow label="Описание" value={detail.description} />}
        {detail.default_servings !== undefined && <DetailRow label="Порций по умолчанию" value={String(detail.default_servings)} />}
        {detail.water_ml !== undefined && <DetailRow label="Вода" value={`${detail.water_ml} мл`} />}
        {detail.brew_time_s !== undefined && <DetailRow label="Время" value={`${detail.brew_time_s} с`} />}
        {detail.water_temp_c !== undefined && <DetailRow label="Температура" value={`${detail.water_temp_c} °C`} />}
        {detail.grind_size !== undefined && (
          <DetailRow label="Помол" value={GRIND_LABELS[detail.grind_size] ?? detail.grind_size} />
        )}
        {detail.method_params !== undefined &&
          Object.entries(detail.method_params).map(([key, value]) => (
            <DetailRow
              key={key}
              label={method?.params[key]?.label ?? key}
              value={`${value} ${method?.params[key]?.unit ?? ''}`.trim()}
            />
          ))}
        {detail.notes !== undefined && <DetailRow label="Заметки" value={detail.notes} />}

        <Text style={[typography.label, styles.section]}>СОСТАВ</Text>
        {detail.ingredients.map((ingredient) => (
          <Text key={ingredient.position} style={typography.body}>
            {ingredientLine(ingredient, detail.dose_per_serving_g)}
          </Text>
        ))}

        <Text style={[typography.label, styles.section]}>ОБОРУДОВАНИЕ</Text>
        {equipmentError !== null && <ErrorBanner message={equipmentError} />}
        {equipmentLinks === null && (
          <Text style={typography.caption}>Загрузка...</Text>
        )}
        {equipmentLinks !== null && equipmentLinks.length === 0 && (
          <Text style={typography.caption}>Оборудование не привязано.</Text>
        )}
        {equipmentLinks?.map((view) => (
          <View key={view.link.id} style={styles.linkRow}>
            <View style={styles.linkMain}>
              <Text style={typography.body}>{view.equipment.name}</Text>
              <Text style={typography.caption}>
                {getEquipmentType(view.equipment.type_code)?.display_name ??
                  view.equipment.type_code}
              </Text>
            </View>
            {view.equipmentDeleted && <Badge label="УДАЛЕНО" archived />}
            <Button
              label="Снять"
              variant="secondary"
              onPress={() => void unlinkEquipment(view.link.id)}
            />
          </View>
        ))}
        {!archived && availableEquipment.length > 0 && (
          <View style={styles.filterRow}>
            {availableEquipment.map((item) => (
              <Chip
                key={item.id}
                label={`+ ${item.name}`}
                selected={false}
                onPress={() => void linkEquipment(detailId, item.id)}
              />
            ))}
          </View>
        )}

        <Text style={[typography.caption, styles.section]}>
          Версия {detail.version} · создан {detail.created_at} · обновлён {detail.updated_at}
        </Text>

        <View style={styles.actions}>
          {!archived && (
            <Button
              label="Править"
              variant="secondary"
              onPress={() => router.push(`/recipe/edit/${detailId}`)}
            />
          )}
          {archived ? (
            <Button label="Восстановить" onPress={() => void runAction(() => restore(detail.id))} />
          ) : (
            <Button label="В архив" variant="secondary" onPress={() => void runAction(() => archive(detail.id))} />
          )}
          <Button label="Создать копию" variant="secondary" onPress={() => void runAction(() => copy(detail.id))} />
          <Button label="Удалить" variant="danger" onPress={confirmDelete} />
        </View>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  screen: { padding: 0 },
  content: { padding: spacing.lg, paddingBottom: spacing.xl },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: spacing.md },
  flexTitle: { flex: 1, marginRight: spacing.sm },
  section: { marginTop: spacing.lg, marginBottom: spacing.sm },
  row: { marginBottom: spacing.sm },
  actions: { marginTop: spacing.xl, gap: spacing.sm },
  mt: { marginTop: spacing.md },
  filterRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginTop: spacing.sm },
  linkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    marginBottom: spacing.sm,
  },
  linkMain: { flex: 1, marginRight: spacing.md },
});