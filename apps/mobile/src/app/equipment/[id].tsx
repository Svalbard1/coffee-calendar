/**
 * Карточка единицы оборудования (RB-EQ2).
 *
 * Все поля + активные связи с рецептами (имена резолвятся через
 * recipes-store; side effect loadDetail для рецептов вне списка —
 * в findings отчёта). Tombstone read-only: бейдж «УДАЛЕНО», правка
 * и удаление недоступны (О-1/EQ-10: физическое удаление запрещено,
 * tombstone — финальное состояние; кнопка «Удалить» только у
 * активных, через Alert «Отмена»/«Удалить», успех → router.back()).
 *
 * Чтение — через getAppContainer() (решение Lead'а, прогон 1):
 * equipmentRepo.getEquipmentByIdIncludingTombstone +
 * recipeEquipmentRepo.listActiveByEquipment. Fail-closed гейт БД
 * здесь не ставится (только list-экраны; прецедент recipe/[id]).
 */
import { useCallback, useEffect, useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';

import type {
  Equipment,
  EquipmentSettingsDescriptor,
} from '../../domain/equipment/types';
import { getEquipmentType } from '../../domain/equipment/type-catalog';
import { getAppContainer, useEquipmentStore, useRecipesStore } from '../../state/app-stores';
import { Badge, Button, ErrorBanner, Screen } from '../../ui/primitives';
import { colors, radii, spacing, typography } from '../../ui/theme';

export default function EquipmentDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const error = useEquipmentStore((state) => state.error);
  const tombstone = useEquipmentStore((state) => state.tombstone);
  const clearError = useEquipmentStore((state) => state.clearError);
  const recipes = useRecipesStore((state) => state.recipes);
  const loadRecipeDetail = useRecipesStore((state) => state.loadDetail);

  const [loaded, setLoaded] = useState(false);
  const [equipment, setEquipment] = useState<Equipment | null>(null);
  const [links, setLinks] = useState<{ id: string; recipe_id: string }[]>([]);
  const [recipeNames, setRecipeNames] = useState<Record<string, string>>({});

  // Перезагрузка при фокусе (прецедент inventory/[id].tsx): после
  // возврата с экрана правки карточка показывает актуальную версию.
  useFocusEffect(
    useCallback(() => {
      let active = true;
      async function load() {
        try {
          const container = getAppContainer();
          const item = await container.equipmentRepo.getEquipmentByIdIncludingTombstone(id);
          const recipeLinks = await container.recipeEquipmentRepo.listActiveByEquipment(id);
          if (!active) return;
          setEquipment(item);
          setLinks(recipeLinks.map((link) => ({ id: link.id, recipe_id: link.recipe_id })));
          setLoaded(true);
        } catch {
          if (!active) return;
          setEquipment(null);
          setLinks([]);
          setLoaded(true);
        }
      }
      void load();
      return () => {
        active = false;
      };
    }, [id]),
  );

  // Имена рецептов для связей: из загруженного списка recipes; для
  // отсутствующих — loadDetail (side effect в recipes-store — в
  // findings). Fallback — id связи.
  useEffect(() => {
    let active = true;
    async function resolveNames() {
      const next: Record<string, string> = {};
      const ids = [...new Set(links.map((link) => link.recipe_id))];
      for (const recipeId of ids) {
        const known = recipes.find((recipe) => recipe.id === recipeId);
        if (known !== undefined) {
          next[recipeId] = known.name;
          continue;
        }
        await loadRecipeDetail(recipeId);
        if (!active) return;
        const detail = useRecipesStore.getState().detail;
        if (detail !== null && detail.id === recipeId) {
          next[recipeId] = detail.name;
        }
      }
      if (active) setRecipeNames(next);
    }
    void resolveNames();
    return () => {
      active = false;
    };
  }, [links, recipes, loadRecipeDetail]);

  if (!loaded) {
    return (
      <Screen style={styles.center}>
        <Text style={typography.caption}>Загрузка...</Text>
      </Screen>
    );
  }

  if (equipment === null) {
    return (
      <Screen style={styles.center}>
        <Text style={typography.title}>Оборудование не найдено</Text>
        <Button label="Назад" variant="secondary" onPress={() => router.back()} />
      </Screen>
    );
  }

  const equipmentId = equipment.id;
  const type = getEquipmentType(equipment.type_code);
  const typeLabel = type !== undefined ? type.display_name : equipment.type_code;
  const isTombstone = equipment.deleted_at !== null;
  const descriptors = type?.settings ?? {};

  async function runTombstone() {
    clearError();
    const ok = await tombstone(equipmentId);
    if (ok) {
      router.back();
    }
  }

  function confirmDelete() {
    Alert.alert(
      'Удалить оборудование?',
      'Запись будет помечена удалённой (tombstone, О-1/EQ-10) и скрыта из списка. Восстановление не поддерживается, физическое удаление запрещено.',
      [
        { text: 'Отмена', style: 'cancel' },
        { text: 'Удалить', style: 'destructive', onPress: () => void runTombstone() },
      ],
    );
  }

  return (
    <Screen style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.headerRow}>
          <Text style={[typography.title, styles.flexTitle]}>{equipment.name}</Text>
          <Badge label={isTombstone ? 'УДАЛЕНО' : 'АКТИВНО'} archived={isTombstone} />
        </View>

        {error !== null && <ErrorBanner message={error} />}

        <DetailRow label="Тип" value={typeLabel} />
        {equipment.manufacturer !== null && (
          <DetailRow label="Производитель" value={equipment.manufacturer} />
        )}
        {equipment.model !== null && <DetailRow label="Модель" value={equipment.model} />}
        {equipment.purchased_at !== null && (
          <DetailRow label="Дата покупки" value={equipment.purchased_at} />
        )}
        {Object.entries(equipment.settings ?? {}).map(([key, value]) => {
          const descriptor = descriptors[key];
          if (descriptor === undefined || value === undefined) return null;
          return (
            <DetailRow
              key={key}
              label={descriptor.label}
              value={formatSettingValue(descriptor, value)}
            />
          );
        })}
        {equipment.notes !== null && <DetailRow label="Заметки" value={equipment.notes} />}

        <Text style={[typography.label, styles.section]}>СВЯЗИ С РЕЦЕПТАМИ</Text>
        {links.length === 0 && <Text style={typography.caption}>Рецепты не привязаны.</Text>}
        {links.map((link) => (
          <Text key={link.id} style={typography.body}>
            {recipeNames[link.recipe_id] ?? link.recipe_id}
          </Text>
        ))}

        <Text style={[typography.caption, styles.section]}>
          Версия {equipment.version} · создан {equipment.created_at} · обновлён{' '}
          {equipment.updated_at}
        </Text>

        {!isTombstone && (
          <View style={styles.actions}>
            <Button
              label="Править"
              variant="secondary"
              onPress={() => router.push(`/equipment/edit/${equipmentId}`)}
            />
            <Button label="Удалить" variant="danger" onPress={confirmDelete} />
          </View>
        )}
      </ScrollView>
    </Screen>
  );
}

function formatSettingValue(
  descriptor: EquipmentSettingsDescriptor,
  value: boolean | number,
): string {
  if (descriptor.type === 'boolean') {
    return value ? 'Да' : 'Нет';
  }
  return String(value);
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.row}>
      <Text style={typography.label}>{label}</Text>
      <Text style={typography.body}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingBottom: spacing.xl },
  center: { alignItems: 'center', justifyContent: 'center', gap: spacing.md },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: spacing.md,
  },
  flexTitle: { flex: 1, marginRight: spacing.sm },
  row: {
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    marginBottom: spacing.sm,
  },
  section: { marginTop: spacing.lg, marginBottom: spacing.sm },
  actions: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.lg },
});