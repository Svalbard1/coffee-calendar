/**
 * Экран создания правила обслуживания (RB-MNT1, бриф §7).
 *
 * Форма минимального среза Q1=(a): оборудование (чипы активного
 * списка), тип правила — фиксированный каталог `interval_days`
 * (расширение другими типами триггеров = новая миграция, P-7/N-14),
 * интервал в календарных днях (целое > 0). Прямых SQL из UI нет;
 * доменные ошибки показывает баннер стора (безопасное сообщение,
 * Stage 4.1 §8).
 */
import { useCallback, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';

import { useMaintenanceStore } from '../../state/app-stores';
import { Button, Chip, ErrorBanner, Screen, TextField } from '../../ui/primitives';
import { colors, radii, spacing, typography } from '../../ui/theme';

export default function NewMaintenanceRuleScreen() {
  const equipment = useMaintenanceStore((state) => state.equipment);
  const loadEquipment = useMaintenanceStore((state) => state.loadEquipment);
  const createRule = useMaintenanceStore((state) => state.createRule);
  const error = useMaintenanceStore((state) => state.error);

  const [selectedEquipmentId, setSelectedEquipmentId] = useState<string | null>(null);
  const [intervalText, setIntervalText] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  useFocusEffect(
    useCallback(() => {
      void loadEquipment();
    }, [loadEquipment]),
  );

  async function submit() {
    setFormError(null);
    if (selectedEquipmentId === null) {
      setFormError('Выберите оборудование.');
      return;
    }
    const intervalDays = Number.parseInt(intervalText.trim(), 10);
    if (!Number.isSafeInteger(intervalDays) || intervalDays <= 0) {
      setFormError('Интервал: целое число дней > 0 (Q1=(a)).');
      return;
    }
    const rule = await createRule({
      equipment_id: selectedEquipmentId,
      rule_type: 'interval_days',
      interval_days: intervalDays,
    });
    if (rule !== null) {
      router.back();
    }
  }

  return (
    <Screen style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={typography.title}>Новое правило</Text>
        <Text style={typography.caption}>
          Тип: интервал (N дней) — единственный тип триггера в срезе Q1=(a).
        </Text>

        <Text style={typography.label}>Оборудование</Text>
        <View style={styles.chipRow}>
          {equipment.length === 0 && (
            <Text style={typography.caption}>Активного оборудования нет.</Text>
          )}
          {equipment.map((item) => (
            <Chip
              key={item.id}
              label={item.name}
              selected={selectedEquipmentId === item.id}
              onPress={() => {
                setSelectedEquipmentId(item.id);
                // RB-FIX1: любое изменение входных данных сбрасывает
                // локальную ошибку валидации.
                setFormError(null);
              }}
            />
          ))}
        </View>

        <TextField
          label="Интервал, дней"
          value={intervalText}
          onChangeText={(text) => {
            setIntervalText(text);
            setFormError(null);
          }}
          placeholder="Например, 30"
          keyboardType="numeric"
        />

        {formError !== null && <ErrorBanner message={formError} />}
        {error !== null && <ErrorBanner message={error} />}

        <View style={styles.actions}>
          <Button label="Создать правило" onPress={() => void submit()} />
          <Button label="Отмена" variant="secondary" onPress={() => router.back()} />
        </View>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingBottom: spacing.xl, gap: spacing.sm },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginBottom: spacing.md,
  },
  actions: { gap: spacing.sm, marginTop: spacing.md },
});