/**
 * Экран «Партии кофе» (RB-UI3, план §3.1.1, Q3=(a)).
 *
 * Список партий: активные + тумблер «показать удалённые» (tombstone
 * read-only, И-7 — журнал переживает удаление). Остаток каждой партии
 * (И-1) берётся из стора (вычислен репозиторием как SUM журнала
 * движений) и никогда не хранится отдельно.
 *
 * Fail-closed гейт — тот же паттерн, что и на экране рецептов
 * (§1.4 USER_FLOWS, Stage 4.1 §6.7): пока БД не открыта или guard
 * SQLCipher не пройден, работа с данными запрещена.
 */
import { useCallback } from 'react';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';

import type { CoffeeLot } from '../../domain/inventory/types';
import { useDbStore, useInventoryStore } from '../../state/app-stores';
import { Badge, Button, Chip, EmptyState, ErrorBanner, Screen } from '../../ui/primitives';
import { colors, radii, spacing, typography } from '../../ui/theme';

/**
 * Отображение minor units в мажорные единицы: целочисленная арифметика
 * (И-13 — деньги хранятся и конвертируются без float; форматирование
 * только для экрана).
 */
function formatMoney(minorUnits: number): string {
  const sign = minorUnits < 0 ? '-' : '';
  const abs = Math.abs(minorUnits);
  const major = Math.trunc(abs / 100);
  const fraction = String(abs % 100).padStart(2, '0');
  return `${sign}${major},${fraction}`;
}

export default function InventoryScreen() {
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

  return <InventoryList />;
}

function InventoryList() {
  const lots = useInventoryStore((state) => state.lots);
  const deletedLots = useInventoryStore((state) => state.deletedLots);
  const showDeleted = useInventoryStore((state) => state.showDeleted);
  const balances = useInventoryStore((state) => state.balances);
  const loading = useInventoryStore((state) => state.loading);
  const error = useInventoryStore((state) => state.error);
  const loadList = useInventoryStore((state) => state.loadList);
  const setShowDeleted = useInventoryStore((state) => state.setShowDeleted);

  // Перезагрузка при каждом возврате на экран (создание/правка в
  // других маршрутах меняют данные; список остаётся смонтированным).
  useFocusEffect(
    useCallback(() => {
      void loadList();
    }, [loadList]),
  );

  const rows = showDeleted ? [...lots, ...deletedLots] : lots;

  return (
    <Screen>
      <View style={styles.headerRow}>
        <View>
          <Text style={typography.title}>Партии кофе</Text>
          <Text style={typography.caption}>{loading ? 'Загрузка...' : `${lots.length} шт.`}</Text>
        </View>
        <View style={styles.headerActions}>
          <Button label="+ Новая" onPress={() => router.push('/inventory/new')} />
        </View>
      </View>

      <View style={styles.filterRow}>
        <Chip
          label="Показать удалённые"
          selected={showDeleted}
          onPress={() => void setShowDeleted(!showDeleted)}
        />
      </View>

      {error !== null && <ErrorBanner message={error} />}

      {rows.length === 0 && !loading && (
        <EmptyState
          message={
            showDeleted
              ? 'Партий нет. Создайте первую партию.'
              : 'Удалённых партий нет.'
          }
        />
      )}

      <FlatList
        data={rows}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => (
          <LotRow lot={item} balance={balances[item.id]} showDeleted={showDeleted} />
        )}
        contentContainerStyle={rows.length === 0 ? styles.emptyList : undefined}
      />
    </Screen>
  );
}

function LotRow({
  lot,
  balance,
  showDeleted,
}: {
  lot: CoffeeLot;
  balance: number | undefined;
  showDeleted: boolean;
}) {
  const isTombstone = lot.deleted_at !== null;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => router.push(`/inventory/${lot.id}`)}
      style={({ pressed }) => [styles.row, pressed ? styles.rowPressed : null]}
    >
      <View style={styles.rowMain}>
        <Text style={typography.subtitle}>{lot.name}</Text>
        <Text style={typography.caption}>
          {lot.purchase_weight_g} г · {formatMoney(lot.purchase_price)} {lot.currency}
          {balance !== undefined ? ` · остаток ${balance} г` : ''}
        </Text>
      </View>
      {isTombstone && <Badge label="УДАЛЕНА" archived />}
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