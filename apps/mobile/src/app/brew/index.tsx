/**
 * Экран «Приготовления» — журнал сессий заваривания (RB-UI4, план §4).
 *
 * Список показывает все сессии в порядке repository.list() (occurred_at
 * DESC, id DESC); отменённые помечаются бейджем «ОТМЕНЕНА» (Q5=(a):
 * история, не tombstone — тумблер не нужен). Тап по строке открывает
 * детали сессии (/brew/[id]); «+ Новое» — форму создания (/brew/new).
 *
 * Метод отображается через каталог (getBrewMethod → displayName, fallback
 * method_code). Дата-время — локальный формат устройства (UTC ISO-8601 в
 * хранилище, B-11).
 *
 * Fail-closed гейт — тот же паттерн, что и на экранах Inventory/Recipes
 * (§1.4 USER_FLOWS, Stage 4.1 §6.7): пока БД не открыта или guard
 * SQLCipher не пройден, работа с данными запрещена.
 */
import { useCallback } from 'react';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';

import type { BrewSessionView } from '../../domain/brew-session/types';
import { getBrewMethod } from '../../domain/recipe/method-catalog';
import { useDbStore, useBrewSessionsStore } from '../../state/app-stores';
import { Badge, Button, EmptyState, ErrorBanner, Screen } from '../../ui/primitives';
import { colors, radii, spacing, typography } from '../../ui/theme';

/**
 * Локальный формат даты-времени (без Intl: детерминированный разбор по
 * локальной зоне устройства). Хранилище — UTC ISO-8601 (B-11).
 */
function formatLocalDateTime(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

/** Отображаемое имя метода: каталог, fallback — method_code. */
function methodLabel(methodCode: string): string {
  return getBrewMethod(methodCode)?.displayName ?? methodCode;
}

export default function BrewScreen() {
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
  // работа с данными запрещена (§1.4, Stage 4.1 §6.7).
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

  return <BrewList />;
}

function BrewList() {
  const sessions = useBrewSessionsStore((state) => state.sessions);
  const loading = useBrewSessionsStore((state) => state.loading);
  const error = useBrewSessionsStore((state) => state.error);
  const loadList = useBrewSessionsStore((state) => state.loadList);

  // Перезагрузка при каждом возврате на экран (создание/отмена в других
  // маршрутах меняют данные; список остаётся смонтированным).
  useFocusEffect(
    useCallback(() => {
      void loadList();
    }, [loadList]),
  );

  return (
    <Screen>
      <View style={styles.headerRow}>
        <View>
          <Text style={typography.title}>Приготовления</Text>
          <Text style={typography.caption}>{loading ? 'Загрузка...' : `${sessions.length} шт.`}</Text>
        </View>
        <View style={styles.headerActions}>
          {/* RB-FIN2: вход в аналитику себестоимости (Q4=(a): read-only
              маршрут /brew/analytics). */}
          <Button
            label="Аналитика"
            variant="secondary"
            onPress={() => router.push('/brew/analytics')}
          />
          <Button label="+ Новое" onPress={() => router.push('/brew/new')} />
        </View>
      </View>

      {error !== null && <ErrorBanner message={error} />}

      {sessions.length === 0 && !loading && (
        <EmptyState message="Приготовлений нет. Создайте первое приготовление." />
      )}

      <FlatList
        data={sessions}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => <SessionRow session={item} />}
        contentContainerStyle={sessions.length === 0 ? styles.emptyList : undefined}
      />
    </Screen>
  );
}

/** Строка списка: дата-время, метод, порции/масса, оценка, бейдж отмены. */
function SessionRow({ session }: { session: BrewSessionView }) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => router.push(`/brew/${session.id}`)}
      style={({ pressed }) => [styles.row, pressed ? styles.rowPressed : null]}
    >
      <View style={styles.rowMain}>
        <Text style={typography.subtitle}>
          {formatLocalDateTime(session.occurred_at)} · {methodLabel(session.method_code)}
        </Text>
        <Text style={typography.caption}>
          {session.servings_count} порц. · {session.total_dose} г
          {session.rating !== null ? ` · оценка ${session.rating}/5` : ''}
        </Text>
      </View>
      {session.voided && <Badge label="ОТМЕНЕНА" archived />}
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
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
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