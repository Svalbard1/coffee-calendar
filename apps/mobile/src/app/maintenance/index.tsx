/**
 * Экран «Обслуживание» (RB-MNT1, бриф §7): список активных правил
 * обслуживания с расчётным состоянием.
 *
 * Строка правила: устройство (tombstone equipment помечается бейджем
 * «УДАЛЕНО», EQ-15 — связь сохраняется), интервал, статус-бейдж
 * (ok / скоро / просрочено / не выполнялось), next_due. Действия:
 * «Отметить выполненным» (диалог подтверждения — прецедент RD-B4),
 * «Архивировать правило» (tombstone, О-1/EQ-10), «История» — переход
 * в маршрут [id].
 *
 * Fail-closed гейт — тот же паттерн, что и на экранах оборудования/
 * партий (§1.4 USER_FLOWS, Stage 4.1 §6.7).
 */
import { useCallback } from 'react';
import { ActivityIndicator, Alert, FlatList, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';

import type { MaintenanceRuleStatus, MaintenanceRuleView } from '../../domain/maintenance/types';
import { useDbStore, useMaintenanceStore } from '../../state/app-stores';
import { Badge, Button, EmptyState, ErrorBanner, Screen } from '../../ui/primitives';
import { colors, radii, spacing, typography } from '../../ui/theme';

/** Бейджи статусов правила (бриф §5; 'never' — срочно к выполнению). */
const STATUS_LABELS: Record<MaintenanceRuleStatus, string> = {
  never: 'Не выполнялось',
  ok: 'В норме',
  due_soon: 'Скоро срок',
  overdue: 'Просрочено',
};

/** ISO 8601 (UTC) → «ДД.ММ.ГГГГ ЧЧ:МИН» локального времени (прецедент data.tsx). */
function formatIsoDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export default function MaintenanceScreen() {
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

  // Fail-closed: guard SQLCipher не пройден или состояние failed.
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

  return <MaintenanceList />;
}

function MaintenanceList() {
  const rules = useMaintenanceStore((state) => state.rules);
  const loading = useMaintenanceStore((state) => state.loading);
  const error = useMaintenanceStore((state) => state.error);
  const loadRules = useMaintenanceStore((state) => state.loadRules);

  // Перезагрузка при каждом возврате на экран (создание/отмена в других
  // маршрутах меняют данные; список остаётся смонтированным).
  useFocusEffect(
    useCallback(() => {
      void loadRules();
    }, [loadRules]),
  );

  return (
    <Screen>
      <View style={styles.headerRow}>
        <View>
          <Text style={typography.title}>Обслуживание</Text>
          <Text style={typography.caption}>{loading ? 'Загрузка...' : `${rules.length} правил(а)`}</Text>
        </View>
        <View style={styles.headerActions}>
          <Button label="+ Новое правило" onPress={() => router.push('/maintenance/new')} />
        </View>
      </View>

      {error !== null && <ErrorBanner message={error} />}

      {rules.length === 0 && !loading && (
        <EmptyState message="Правил обслуживания нет. Создайте первое правило." />
      )}

      <FlatList
        data={rules}
        keyExtractor={(item) => item.rule.id}
        renderItem={({ item }) => <MaintenanceRow item={item} />}
        contentContainerStyle={rules.length === 0 ? styles.emptyList : undefined}
      />
    </Screen>
  );
}

function MaintenanceRow({ item }: { item: MaintenanceRuleView }) {
  const markPerformed = useMaintenanceStore((state) => state.markPerformed);
  const archiveRule = useMaintenanceStore((state) => state.archiveRule);

  const ruleId = item.rule.id;

  function confirmMark() {
    Alert.alert(
      'Отметить выполненным?',
      'Будет зафиксировано событие выполнения с текущим временем (append-only, Q2=(a)). Следующий срок пересчитается от этого события.',
      [
        { text: 'Отмена', style: 'cancel' },
        { text: 'Отметить', onPress: () => void markPerformed(ruleId) },
      ],
    );
  }

  function confirmArchive() {
    Alert.alert(
      'Архивировать правило?',
      'Правило будет помечено архивным (tombstone, О-1/EQ-10) и скрыто из списка. История событий сохранится; физическое удаление запрещено.',
      [
        { text: 'Отмена', style: 'cancel' },
        { text: 'Архивировать', style: 'destructive', onPress: () => void archiveRule(ruleId) },
      ],
    );
  }

  const scheduleCaption =
    item.last_performed_at === null
      ? 'Не выполнялось — срочно к выполнению'
      : `Интервал: ${item.rule.interval_days} дн. · Последнее: ${formatIsoDate(item.last_performed_at)} · Следующее: ${
          item.next_due_at !== null ? formatIsoDate(item.next_due_at) : '—'
        }`;

  return (
    <View style={styles.row}>
      <View style={styles.rowMain}>
        <View style={styles.rowHeader}>
          <Text style={typography.subtitle}>{item.equipment_name}</Text>
          {item.equipment_deleted && <Badge label="УДАЛЕНО" archived />}
          <Badge label={STATUS_LABELS[item.status]} />
        </View>
        <Text style={typography.caption}>{scheduleCaption}</Text>
      </View>
      <View style={styles.rowActions}>
        <Button label="Отметить выполненным" onPress={confirmMark} />
        <Button label="Архивировать правило" variant="danger" onPress={confirmArchive} />
        <Button
          label="История"
          variant="secondary"
          onPress={() => router.push(`/maintenance/${ruleId}`)}
        />
      </View>
    </View>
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
  },
  rowMain: { marginBottom: spacing.sm },
  rowHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginBottom: spacing.xs,
    flexWrap: 'wrap',
  },
  rowActions: { gap: spacing.sm },
  emptyList: { flexGrow: 1 },
  mt: { marginTop: spacing.sm },
});