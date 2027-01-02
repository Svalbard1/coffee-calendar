/**
 * Экран «Аналитика стоимости» (RB-FIN2) — read-only агрегаты себестоимости
 * приготовлений за период (решения владельца 2027-01-02, Q1–Q4 = вариант (a)).
 *
 * - Пресеты периода (Q2=(a)): фиксированные чипы «30 дней / 90 дней /
 *   12 месяцев / Всё время» (каталог ANALYTICS_PRESETS), отсчёт от
 *   occurred_at; date-picker не вводится. Дефолт — 30 дней (store).
 * - Блоки по валютам (Q3=(a)): раздельные, конвертация не вводится;
 *   сессии без стоимости (calculated_cost NULL / валюта не определена) —
 *   отдельным счётчиком.
 * - Число чашек — Σ servings_count всех не отменённых сессий периода
 *   (включая сессии без стоимости).
 * - Состояния — по образцу brew/index.tsx: загрузка (ActivityIndicator) /
 *   ошибка (ErrorBanner + повтор) / пусто (EmptyState). Fail-closed гейт
 *   БД — тот же паттерн, что и на экране «Приготовления» (§1.4 USER_FLOWS,
 *   Stage 4.1 §6.7).
 * - Числа: конвенция formatMinorUnits (minor units → «12,34» + код валюты);
 *   defensive-ветки safe-integer (сумма/среднее вне диапазона) — «—».
 */
import { useCallback, useEffect, useRef } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect } from 'expo-router';

import { ANALYTICS_PRESETS } from '../../domain/brew-session/analytics';
import { formatMinorUnits } from '../../domain/brew-session/cost';
import { useBrewSessionsStore, useDbStore } from '../../state/app-stores';
import { Button, Chip, EmptyState, ErrorBanner, Screen } from '../../ui/primitives';
import { cardStyle, colors, spacing, typography } from '../../ui/theme';

export default function BrewAnalyticsScreen() {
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
  // работа с данными запрещена (тот же паттерн, что brew/index.tsx).
  if (status.state !== 'open' || status.sqlCipherVersion === null) {
    return (
      <Screen>
        <Text style={typography.title}>База данных недоступна</Text>
        {status.lastError !== null && (
          <ErrorBanner message={`${status.lastError.code}: ${status.lastError.message}`} />
        )}
        <Button label="Повторить инициализацию" onPress={() => void initialize()} />
      </Screen>
    );
  }

  return <AnalyticsContent />;
}

function AnalyticsContent() {
  const analytics = useBrewSessionsStore((state) => state.analytics);
  const preset = useBrewSessionsStore((state) => state.analyticsPreset);
  const loading = useBrewSessionsStore((state) => state.analyticsLoading);
  const error = useBrewSessionsStore((state) => state.analyticsError);
  const loadAnalytics = useBrewSessionsStore((state) => state.loadAnalytics);

  // Последний выбранный пресет для focus-эффекта: deps [loadAnalytics] —
  // повторный тап по чипу не дублирует запрос (чип вызывает loadAnalytics
  // напрямую), а возврат на экран грузит актуальный пресет без устаревшего
  // замыкания.
  const presetRef = useRef(preset);
  useEffect(() => {
    presetRef.current = preset;
  }, [preset]);

  // Перезагрузка при каждом возврате на экран: создание/отмена сессий в
  // других маршрутах меняют данные (паттерн BrewList).
  useFocusEffect(
    useCallback(() => {
      void loadAnalytics(presetRef.current);
    }, [loadAnalytics]),
  );

  const presetLabel =
    ANALYTICS_PRESETS.find((item) => item.id === preset)?.label ?? preset;

  return (
    <Screen>
      <View style={styles.headerRow}>
        <View>
          <Text style={typography.title}>Аналитика стоимости</Text>
          <Text style={typography.caption}>{loading ? 'Загрузка...' : presetLabel}</Text>
        </View>
      </View>

      {/* Пресеты периода (Q2=(a)): фиксированные чипы, date-picker не
          вводится; отсчёт от occurred_at. */}
      <View style={styles.chips}>
        {ANALYTICS_PRESETS.map((item) => (
          <Chip
            key={item.id}
            label={item.label}
            selected={preset === item.id}
            onPress={() => {
              void loadAnalytics(item.id);
            }}
          />
        ))}
      </View>

      {error !== null && (
        <>
          <ErrorBanner message={error} />
          <Button label="Повторить" onPress={() => void loadAnalytics(preset)} />
        </>
      )}

      {loading && (
        <View style={styles.center}>
          <ActivityIndicator size="large" color={colors.accent} />
          <Text style={typography.caption}>Загрузка аналитики...</Text>
        </View>
      )}

      {!loading && error === null && analytics !== null && analytics.sessionCount === 0 && (
        <EmptyState message="За выбранный период приготовлений нет." />
      )}

      {!loading && error === null && analytics !== null && analytics.sessionCount > 0 && (
        <ScrollView contentContainerStyle={styles.content}>
          {/* Сводка периода (Q1=(a)): сессии, чашки, счётчик без стоимости. */}
          <View style={styles.card}>
            <Text style={typography.subtitle}>Сводка периода</Text>
            <View style={styles.row}>
              <Text style={typography.body}>Сессий (без отменённых)</Text>
              <Text style={typography.subtitle}>{String(analytics.sessionCount)}</Text>
            </View>
            <View style={styles.row}>
              <Text style={typography.body}>Чашек</Text>
              <Text style={typography.subtitle}>{String(analytics.totalServings)}</Text>
            </View>
            <View style={styles.row}>
              <Text style={typography.body}>Сессий без стоимости</Text>
              <Text style={typography.subtitle}>{String(analytics.sessionsWithoutCost)}</Text>
            </View>
          </View>

          {/* Блоки по валютам (Q3=(a)): раздельные, конвертация не
              вводится; порядок — по коду валюты (доменный агрегат). */}
          {analytics.currencyBlocks.length === 0 ? (
            <EmptyState message="За выбранный период нет сессий со стоимостью." />
          ) : (
            analytics.currencyBlocks.map((block) => (
              <View key={block.currency} style={styles.card}>
                <Text style={typography.subtitle}>Стоимость — {block.currency}</Text>
                <View style={styles.row}>
                  <Text style={typography.body}>Суммарно</Text>
                  <Text style={typography.subtitle}>
                    {block.totalMinor === null
                      ? '—'
                      : `${formatMinorUnits(block.totalMinor)} ${block.currency}`}
                  </Text>
                </View>
                <View style={styles.row}>
                  <Text style={typography.body}>Сессий со стоимостью</Text>
                  <Text style={typography.subtitle}>{String(block.sessionCount)}</Text>
                </View>
                <View style={styles.row}>
                  <Text style={typography.body}>В среднем на сессию</Text>
                  <Text style={typography.subtitle}>
                    {block.averageMinor === null
                      ? '—'
                      : `${formatMinorUnits(block.averageMinor)} ${block.currency}`}
                  </Text>
                </View>
              </View>
            ))
          )}

          <Text style={[typography.caption, styles.footnote]}>
            Отменённые сессии исключены из всех показателей. Стоимость заморожена при
            создании сессии (RB-FIN1); блоки раздельны по валютам, конвертация не
            выполняется (Q3=(a)).
          </Text>
        </ScrollView>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.md },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: spacing.md,
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: spacing.md },
  content: { paddingBottom: spacing.lg },
  card: { ...cardStyle, marginBottom: spacing.md },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: spacing.sm,
  },
  footnote: { marginTop: spacing.sm },
});