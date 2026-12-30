/**
 * Экран «Данные» (RB-UI5, Q4=(a)): три действия над локальными данными —
 * резервная копия, восстановление из копии, экспорт — и тот же fail-closed
 * гейт, что на «Рецептах» (RB-UI1): пока guard SQLCipher не пройден,
 * работа с данными запрещена.
 *
 * Восстановление — двухшаговое подтверждение (Q5=(a)): шаг 1 — превью
 * манифеста выбранного архива + явное предупреждение о полной замене
 * данных, шаг 2 — кнопка «Восстановить» (danger). Кнопки блокируются на
 * время любой busy-операции стора (раздел 7 брифа, п.5).
 */
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';

import { useDataStore, useDbStore } from '../state/app-stores';
import { Button, ErrorBanner, Screen } from '../ui/primitives';
import { cardStyle, colors, radii, spacing, typography } from '../ui/theme';

/** ISO 8601 (UTC) → «ДД.ММ.ГГГГ ЧЧ:МИН» локального времени; сбой — как есть. */
function formatIsoDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** «table: N · table2: M» — компактная сводка restoredCounts. */
function formatCounts(counts: Readonly<Record<string, number>>): string {
  return Object.entries(counts)
    .map(([table, count]) => `${table}: ${count}`)
    .join(' · ');
}

export default function DataScreen() {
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
  // работа с данными запрещена (тот же гейт, что на «Рецептах», §1.4).
  if (status.state !== 'open' || status.sqlCipherVersion === null) {
    return (
      <Screen>
        <Text style={typography.title}>База данных недоступна</Text>
        {status.lastError !== null && (
          <ErrorBanner message={`${status.lastError.code}: ${status.lastError.message}`} />
        )}
        <Button label="Повторить инициализацию" onPress={() => void initialize()} />
        <Button label="К рецептам" variant="secondary" style={styles.mt} onPress={() => router.replace('/')} />
      </Screen>
    );
  }

  return <DataPanel />;
}

function DataPanel() {
  const busyOperation = useDataStore((state) => state.busyOperation);
  const error = useDataStore((state) => state.error);
  const backupResult = useDataStore((state) => state.backupResult);
  const restorePreview = useDataStore((state) => state.restorePreview);
  const restoreResult = useDataStore((state) => state.restoreResult);
  const exportResult = useDataStore((state) => state.exportResult);
  const createBackup = useDataStore((state) => state.createBackup);
  const pickRestoreFile = useDataStore((state) => state.pickRestoreFile);
  const confirmRestore = useDataStore((state) => state.confirmRestore);
  const cancelRestore = useDataStore((state) => state.cancelRestore);
  const runExport = useDataStore((state) => state.runExport);

  const busy = busyOperation !== null;

  return (
    <Screen>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <Text style={typography.title}>Данные</Text>
        <Text style={typography.caption}>
          Копия, восстановление и экспорт — только на этом устройстве.
        </Text>

        {error !== null && <ErrorBanner message={error} />}
        {busy && <ActivityIndicator style={styles.busy} color={colors.accent} />}

        <View style={styles.section}>
          <Text style={typography.subtitle}>Резервная копия</Text>
          <Text style={typography.body}>
            Полная копия всех данных: ZIP-архив с манифестом и CSV-сущностями.
            Файл будет передан через системное меню «Отправить».
          </Text>
          <Button
            label={busyOperation === 'backup' ? 'Создание копии...' : 'Резервная копия'}
            onPress={() => void createBackup()}
            disabled={busy}
          />
          {backupResult !== null && (
            <Text style={typography.caption}>
              {backupResult.fileName} · копия от {formatIsoDate(backupResult.createdAt)}
            </Text>
          )}
        </View>

        <View style={styles.section}>
          <Text style={typography.subtitle}>Восстановление из копии</Text>
          {restorePreview === null ? (
            <>
              <Text style={typography.body}>
                Выберите ZIP-архив резервной копии на этом устройстве.
              </Text>
              <Button
                label={busyOperation === 'restore-preview' ? 'Выбор файла...' : 'Выбрать архив'}
                onPress={() => void pickRestoreFile()}
                disabled={busy}
              />
            </>
          ) : (
            <>
              <View style={styles.previewCard}>
                <Text style={typography.label}>Архив: {restorePreview.fileName}</Text>
                <Text style={typography.caption}>
                  Копия от {formatIsoDate(restorePreview.manifest.created_at)} · версия
                  приложения {restorePreview.manifest.app_version}
                </Text>
                <Text style={typography.caption}>
                  Сущностей в архиве: {restorePreview.entityFileCount}
                </Text>
                <Text style={styles.warning}>
                  ВНИМАНИЕ: восстановление заменит ВСЕ текущие данные на этом устройстве.
                  Действие необратимо.
                </Text>
              </View>
              <View style={styles.rowActions}>
                <Button
                  label={busyOperation === 'restore-apply' ? 'Восстановление...' : 'Восстановить'}
                  variant="danger"
                  onPress={() => void confirmRestore()}
                  disabled={busy}
                />
                <Button label="Отмена" variant="secondary" onPress={cancelRestore} disabled={busy} />
              </View>
            </>
          )}
          {restoreResult !== null && (
            <Text style={typography.caption}>
              Восстановлено из копии от{' '}
              {formatIsoDate(restoreResult.manifest.created_at)} · {formatCounts(restoreResult.restoredCounts)}
            </Text>
          )}
        </View>

        <View style={styles.section}>
          <Text style={typography.subtitle}>Экспорт данных</Text>
          <Text style={typography.body}>
            Все данные для чтения человеком: CSV и JSON по каждой сущности в одном
            ZIP-контейнере. Файл будет передан через системное меню «Отправить».
          </Text>
          <Button
            label={busyOperation === 'export' ? 'Подготовка...' : 'Экспорт'}
            onPress={() => void runExport()}
            disabled={busy}
          />
          {exportResult !== null && (
            <Text style={typography.caption}>
              {exportResult.fileName} ·{' '}
              {exportResult.entitySummaries
                .map((summary) => `${summary.entityName}: ${summary.rowCount}`)
                .join(' · ')}
            </Text>
          )}
        </View>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: 'center', justifyContent: 'center', gap: spacing.md },
  // Вертикальный скролл трёх секций: на узком viewport (360 px) контент
  // остаётся доступным без горизонтальных переносов (прецедент brew/new).
  scrollContent: { flexGrow: 1 },
  mt: { marginTop: spacing.sm },
  section: {
    ...cardStyle,
    marginBottom: spacing.md,
    gap: spacing.sm,
  },
  previewCard: {
    backgroundColor: colors.background,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    gap: spacing.xs,
  },
  warning: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.danger,
    marginTop: spacing.xs,
  },
  rowActions: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap' },
  busy: { alignSelf: 'center', marginVertical: spacing.sm },
});