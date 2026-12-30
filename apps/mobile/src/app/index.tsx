/**
 * Экран «Рецепты» — список и fail-closed гейт (RB-UI1).
 *
 * Гейт (§1.4 USER_FLOWS, Stage 4.1): пока БД не открыта или guard
 * SQLCipher не пройден, работа с данными запрещена — показывается
 * состояние инициализации/ошибка с повтором. Маршрут /status
 * доступен всегда (диагностика).
 *
 * Список: фильтр ACTIVE/ARCHIVED, tombstone-записи исключены
 * repository-слоем; переход в детали — по нажатию строки.
 */
import { useCallback } from 'react';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';

import { getBrewMethod } from '../domain/recipe/method-catalog';
import type { Recipe } from '../domain/recipe/types';
import { useDbStore, useRecipesStore } from '../state/app-stores';
import { Badge, Button, Chip, EmptyState, ErrorBanner, Screen } from '../ui/primitives';
import { colors, radii, spacing, typography } from '../ui/theme';

export default function RecipesScreen() {
  const status = useDbStore((state) => state.status);
  const initializing = useDbStore((state) => state.initializing);
  const initialize = useDbStore((state) => state.initialize);

  if (status === null || initializing) {
    return (
      <Screen style={styles.center}>
        <ActivityIndicator size="large" color={colors.accent} />
        <Text style={typography.caption}>Инициализация базы данных...</Text>
      </Screen>
    );
  }

  // Fail-closed: guard SQLCipher не пройден или состояние failed —
  // работа с данными запрещена (§1.4, Stage 4.1 §6.7). Если guard не
  // пройден, initialize() завершается ошибкой: state='failed', а код
  // (напр. SQLCIPHER_UNAVAILABLE) приходит в lastError ниже.
  if (status.state !== 'open' || status.sqlCipherVersion === null) {
    return (
      <Screen>
        <Text style={typography.title}>База данных недоступна</Text>
        {status.lastError !== null && (
          <ErrorBanner message={`${status.lastError.code}: ${status.lastError.message}`} />
        )}
        <Button label="Повторить инициализацию" onPress={() => void initialize()} />
        <Button label="Экран состояния" variant="secondary" style={styles.mt} onPress={() => router.push('/status')} />
      </Screen>
    );
  }

  return <RecipesList />;
}

function RecipesList() {
  const recipes = useRecipesStore((state) => state.recipes);
  const filter = useRecipesStore((state) => state.filter);
  const loading = useRecipesStore((state) => state.loading);
  const error = useRecipesStore((state) => state.error);
  const loadList = useRecipesStore((state) => state.loadList);
  const setFilter = useRecipesStore((state) => state.setFilter);

  // Перезагрузка при каждом возврате на экран (создание/правка в
  // других маршрутах меняют данные; список остаётся смонтированным).
  useFocusEffect(
    useCallback(() => {
      void loadList();
    }, [loadList]),
  );

  return (
    <Screen>
      <View style={styles.headerRow}>
        <View>
          <Text style={typography.title}>Рецепты</Text>
          <Text style={typography.caption}>{loading ? 'Загрузка...' : `${recipes.length} шт.`}</Text>
        </View>
        <View style={styles.headerActions}>
          <Button label="Партии кофе" variant="secondary" onPress={() => router.push('/inventory')} />
          <Button label="Приготовления" variant="secondary" onPress={() => router.push('/brew')} />
          <Button label="Данные" variant="secondary" onPress={() => router.push('/data')} />
          <Button label="Оборудование" variant="secondary" onPress={() => router.push('/equipment')} />
          <Button label="+ Новый" onPress={() => router.push('/recipe/new')} />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Состояние приложения"
            style={styles.infoButton}
            onPress={() => router.push('/status')}
          >
            <Text style={styles.infoButtonText}>i</Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.filterRow}>
        <Chip label="Активные" selected={filter === 'ACTIVE'} onPress={() => void setFilter('ACTIVE')} />
        <Chip label="В архиве" selected={filter === 'ARCHIVED'} onPress={() => void setFilter('ARCHIVED')} />
      </View>

      {error !== null && <ErrorBanner message={error} />}

      {recipes.length === 0 && !loading && (
        <EmptyState
          message={
            filter === 'ACTIVE'
              ? 'Активных рецептов нет. Создайте первый рецепт.'
              : 'Архив пуст.'
          }
        />
      )}

      <FlatList
        data={recipes}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => <RecipeRow recipe={item} />}
        contentContainerStyle={recipes.length === 0 ? styles.emptyList : undefined}
      />
    </Screen>
  );
}

function RecipeRow({ recipe }: { recipe: Recipe }) {
  const method = getBrewMethod(recipe.method_code);
  const methodLabel = method !== undefined ? method.displayName : recipe.method_code;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => router.push(`/recipe/${recipe.id}`)}
      style={({ pressed }) => [styles.row, pressed ? styles.rowPressed : null]}
    >
      <View style={styles.rowMain}>
        <Text style={typography.subtitle}>{recipe.name}</Text>
        <Text style={typography.caption}>
          {methodLabel} · {recipe.dose_per_serving_g} г/порц.
        </Text>
      </View>
      <Badge label={recipe.status === 'ACTIVE' ? 'АКТИВЕН' : 'АРХИВ'} archived={recipe.status === 'ARCHIVED'} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: 'center', justifyContent: 'center', gap: spacing.md },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: spacing.md,
  },
  // Перенос строк разрешён: на узком viewport (360 px) все контролы
  // («Партии кофе», «Приготовления», «Данные», «Оборудование»,
  // «+ Новый», «i») остаются доступными (F-1); порядок контролов
  // сохраняется, justifyContent: 'flex-end' выравнивает перенесённые
  // строки по правому краю.
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    flexShrink: 1,
  },
  infoButton: {
    width: 36,
    height: 36,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  infoButtonText: { fontSize: 16, fontWeight: '700', color: colors.textMuted },
  filterRow: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: spacing.md },
  row: {
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    marginBottom: spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  rowPressed: { opacity: 0.85 },
  rowMain: { flex: 1, marginRight: spacing.md },
  emptyList: { flexGrow: 1 },
  mt: { marginTop: spacing.sm },
});