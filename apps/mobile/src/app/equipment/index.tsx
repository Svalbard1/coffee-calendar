/**
 * Экран «Оборудование» (RB-EQ2).
 *
 * Список единиц оборудования: активные + тумблер «показать удалённые»
 * (tombstone read-only, О-1/EQ-10 — журнал переживает удаление, И-7
 * зеркало inventory/index). Tombstone-записи помечаются бейджем
 * «УДАЛЕНО» и открываются карточкой в read-only режиме.
 *
 * Fail-closed гейт — тот же паттерн, что и на экранах рецептов и партий
 * (§1.4 USER_FLOWS, Stage 4.1 §6.7): пока БД не открыта или guard
 * SQLCipher не пройден, работа с данными запрещена.
 */
import { useCallback } from 'react';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';

import type { Equipment } from '../../domain/equipment/types';
import { getEquipmentType } from '../../domain/equipment/type-catalog';
import { useDbStore, useEquipmentStore } from '../../state/app-stores';
import { Badge, Button, Chip, EmptyState, ErrorBanner, Screen } from '../../ui/primitives';
import { colors, radii, spacing, typography } from '../../ui/theme';

export default function EquipmentScreen() {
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

  return <EquipmentList />;
}

function EquipmentList() {
  const equipment = useEquipmentStore((state) => state.equipment);
  const deletedEquipment = useEquipmentStore((state) => state.deletedEquipment);
  const showDeleted = useEquipmentStore((state) => state.showDeleted);
  const loading = useEquipmentStore((state) => state.loading);
  const error = useEquipmentStore((state) => state.error);
  const loadList = useEquipmentStore((state) => state.loadList);
  const setShowDeleted = useEquipmentStore((state) => state.setShowDeleted);

  // Перезагрузка при каждом возврате на экран (создание/правка в
  // других маршрутах меняют данные; список остаётся смонтированным).
  useFocusEffect(
    useCallback(() => {
      void loadList();
    }, [loadList]),
  );

  const rows = showDeleted ? [...equipment, ...deletedEquipment] : equipment;

  return (
    <Screen>
      <View style={styles.headerRow}>
        <View>
          <Text style={typography.title}>Оборудование</Text>
          <Text style={typography.caption}>{loading ? 'Загрузка...' : `${equipment.length} шт.`}</Text>
        </View>
        <View style={styles.headerActions}>
          {/* RB-MNT1: вход в экран «Обслуживание» (прецедент кнопки
              «Аналитика» на brew/index). */}
          <Button
            label="Обслуживание"
            variant="secondary"
            onPress={() => router.push('/maintenance')}
          />
          <Button label="+ Новое" onPress={() => router.push('/equipment/new')} />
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
              ? 'Удалённого оборудования нет.'
              : 'Оборудования нет. Создайте первую единицу.'
          }
        />
      )}

      <FlatList
        data={rows}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => <EquipmentRow item={item} />}
        contentContainerStyle={rows.length === 0 ? styles.emptyList : undefined}
      />
    </Screen>
  );
}

function EquipmentRow({ item }: { item: Equipment }) {
  const type = getEquipmentType(item.type_code);
  const typeLabel = type !== undefined ? type.display_name : item.type_code;
  const isTombstone = item.deleted_at !== null;
  const details = [item.manufacturer, item.model].filter((part) => part !== null && part !== '');
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => router.push(`/equipment/${item.id}`)}
      style={({ pressed }) => [styles.row, pressed ? styles.rowPressed : null]}
    >
      <View style={styles.rowMain}>
        <Text style={typography.subtitle}>{item.name}</Text>
        <Text style={typography.caption}>
          {typeLabel}
          {details.length > 0 ? ` · ${details.join(' ')}` : ''}
        </Text>
      </View>
      {isTombstone && <Badge label="УДАЛЕНО" archived />}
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