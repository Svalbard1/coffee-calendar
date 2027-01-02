/**
 * История обслуживания правила (RB-MNT1, бриф §7 — отдельный маршрут
 * `app/maintenance/[id].tsx`, finding F-4).
 *
 * События выполнения (append-only, Q2=(a)): новые первыми, отменённые
 * помечаются бейджем «Отменено» (зеркало maintenance_void — запись
 * события остаётся в истории, Б-8: не более одной отмены). Действие
 * «Отменить» — диалог подтверждения (прецедент RD-B4/equipment/[id]);
 * device_id резолвится стором через DeviceIdSource (B-11, finding F-1).
 * После отмены next_due пересчитывается от предыдущего не-отменённого
 * события (или «не выполнялось»).
 */
import { useCallback } from 'react';
import { Alert, FlatList, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';

import type { MaintenanceEventView } from '../../domain/maintenance/types';
import { useDbStore, useMaintenanceStore } from '../../state/app-stores';
import { Badge, Button, EmptyState, ErrorBanner, Screen } from '../../ui/primitives';
import { colors, radii, spacing, typography } from '../../ui/theme';

/** ISO 8601 (UTC) → «ДД.ММ.ГГГГ ЧЧ:МИН» локального времени (прецедент data.tsx). */
function formatIsoDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export default function MaintenanceHistoryScreen() {
  const params = useLocalSearchParams<{ id: string }>();
  const ruleId = params.id ?? '';

  const status = useDbStore((state) => state.status);
  const initializing = useDbStore((state) => state.initializing);

  if (status === null || initializing) {
    return (
      <Screen style={styles.center}>
        <Text style={typography.caption}>Инициализация базы данных...</Text>
      </Screen>
    );
  }

  return <MaintenanceHistory ruleId={ruleId} />;
}

function MaintenanceHistory({ ruleId }: { ruleId: string }) {
  const events = useMaintenanceStore((state) => state.events);
  const eventsError = useMaintenanceStore((state) => state.eventsError);
  const rules = useMaintenanceStore((state) => state.rules);
  const loadRuleEvents = useMaintenanceStore((state) => state.loadRuleEvents);
  const loadRules = useMaintenanceStore((state) => state.loadRules);

  useFocusEffect(
    useCallback(() => {
      void loadRuleEvents(ruleId);
      // Список правил перезагружается для актуальной шапки правила.
      void loadRules();
    }, [ruleId, loadRuleEvents, loadRules]),
  );

  const ruleView = rules.find((item) => item.rule.id === ruleId);
  const voidEvent = useMaintenanceStore((state) => state.voidEvent);

  function confirmVoid(eventId: string) {
    Alert.alert(
      'Отменить выполнение?',
      'Событие будет помечено отменой (append-only: запись события остаётся в истории, Q2=(a)). Следующий срок пересчитается от предыдущего не-отменённого события.',
      [
        { text: 'Отмена', style: 'cancel' },
        { text: 'Отменить', style: 'destructive', onPress: () => void voidEvent(eventId) },
      ],
    );
  }

  const headerCaption =
    ruleView !== undefined
      ? `${ruleView.equipment_name} · интервал ${ruleView.rule.interval_days} дн.`
      : `Правило: ${ruleId}`;

  return (
    <Screen style={styles.screen}>
      <View style={styles.header}>
        <Text style={typography.title}>История обслуживания</Text>
        <Text style={typography.caption}>{headerCaption}</Text>
      </View>

      {eventsError !== null && <ErrorBanner message={eventsError} />}

      {events.length === 0 && (
        <EmptyState message="Событий нет. Правило ни разу не выполнялось." />
      )}

      <FlatList
        data={events}
        keyExtractor={(item) => item.event.id}
        renderItem={({ item }) => (
          <EventRow item={item} onVoid={() => confirmVoid(item.event.id)} />
        )}
        contentContainerStyle={events.length === 0 ? styles.emptyList : undefined}
      />

      <Button label="Назад" variant="secondary" style={styles.back} onPress={() => router.back()} />
    </Screen>
  );
}

function EventRow({ item, onVoid }: { item: MaintenanceEventView; onVoid: () => void }) {
  return (
    <View style={styles.row}>
      <View style={styles.rowMain}>
        <View style={styles.rowHeader}>
          <Text style={typography.subtitle}>{formatIsoDate(item.event.performed_at)}</Text>
          {item.voided && <Badge label="Отменено" archived />}
        </View>
        {item.event.notes !== null && item.event.notes !== '' && (
          <Text style={typography.caption}>{item.event.notes}</Text>
        )}
      </View>
      {!item.voided && <Button label="Отменить" variant="danger" onPress={onVoid} />}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  center: { alignItems: 'center', justifyContent: 'center', gap: spacing.md },
  header: { marginBottom: spacing.md },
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
    gap: spacing.sm,
  },
  rowMain: { flex: 1, marginRight: spacing.md },
  rowHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexWrap: 'wrap',
  },
  emptyList: { flexGrow: 1 },
  back: { marginTop: spacing.md },
});