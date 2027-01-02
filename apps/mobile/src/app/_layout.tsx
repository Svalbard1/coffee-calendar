/**
 * Root layout (RB-UI1; Expo Router — TB-8 navigation, решение владельца
 * 2026-12-29).
 *
 * - инициализация БД запускается один раз при старте приложения
 *   (Stage 4.1 §6.7); fail-closed гейт живёт в маршруте index;
 * - Stack-навигация: список рецептов, форма создания, детали, правка,
 *   партии кофе, приготовления, оборудование, данные, состояние;
 * - SafeAreaProvider обязателен для react-native-safe-area-context.
 */
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { useDbStore } from '../state/app-stores';
import { colors } from '../ui/theme';

export default function RootLayout() {
  const initialize = useDbStore((state) => state.initialize);

  useEffect(() => {
    // Инициализация один раз на жизненный цикл приложения (§6.7);
    // повтор доступен через экран состояния и fail-closed гейт.
    void initialize();
  }, [initialize]);

  return (
    <SafeAreaProvider>
      <Stack
        screenOptions={{
          headerBackTitle: 'Назад',
          contentStyle: { backgroundColor: colors.background },
        }}
      >
        <Stack.Screen name="index" options={{ title: 'Рецепты' }} />
        <Stack.Screen name="recipe/new" options={{ title: 'Новый рецепт' }} />
        <Stack.Screen name="recipe/[id]" options={{ title: 'Рецепт' }} />
        <Stack.Screen name="recipe/edit/[id]" options={{ title: 'Правка рецепта' }} />
        <Stack.Screen name="inventory/index" options={{ title: 'Партии кофе' }} />
        <Stack.Screen name="inventory/new" options={{ title: 'Новая партия' }} />
        <Stack.Screen name="inventory/[id]" options={{ title: 'Партия кофе' }} />
        <Stack.Screen name="brew/index" options={{ title: 'Приготовления' }} />
        <Stack.Screen name="brew/new" options={{ title: 'Новое приготовление' }} />
        <Stack.Screen name="brew/analytics" options={{ title: 'Аналитика стоимости' }} />
        <Stack.Screen name="brew/[id]" options={{ title: 'Приготовление' }} />
        <Stack.Screen name="equipment/index" options={{ title: 'Оборудование' }} />
        <Stack.Screen name="equipment/new" options={{ title: 'Новое оборудование' }} />
        <Stack.Screen name="equipment/[id]" options={{ title: 'Оборудование' }} />
        <Stack.Screen name="equipment/edit/[id]" options={{ title: 'Правка оборудования' }} />
        <Stack.Screen name="maintenance/index" options={{ title: 'Обслуживание' }} />
        <Stack.Screen name="maintenance/new" options={{ title: 'Новое правило' }} />
        <Stack.Screen name="maintenance/[id]" options={{ title: 'История обслуживания' }} />
        <Stack.Screen name="data" options={{ title: 'Данные' }} />
        <Stack.Screen name="status" options={{ title: 'Состояние' }} />
      </Stack>
      <StatusBar style="auto" />
    </SafeAreaProvider>
  );
}