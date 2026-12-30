/**
 * Экран правки единицы оборудования (RB-EQ2).
 *
 * Тип НЕ редактируется (О-14: type_code неизменяем — правка только
 * полей карточки; тип показывается read-only в headerSlot).
 * Отправка — только изменённые поля: buildEquipmentUpdateChanges
 * (сравнение с исходной записью; null — нечего сохранять, уход без
 * записи). Tombstone-записи правке не подлежат (О-1/EQ-10).
 *
 * Чтение — через getAppContainer() (решение Lead'а, прогон 1):
 * equipmentRepo.getEquipmentByIdIncludingTombstone. Fail-closed
 * гейт БД не ставится (только list-экраны; прецедент recipe/edit).
 */
import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';

import type { Equipment } from '../../../domain/equipment/types';
import { getEquipmentType } from '../../../domain/equipment/type-catalog';
import { getAppContainer, useEquipmentStore } from '../../../state/app-stores';
import { Button, Screen } from '../../../ui/primitives';
import {
  buildEquipmentUpdateChanges,
  equipmentFormInitialFromEquipment,
  EquipmentForm,
} from '../../../ui/equipment-form';
import { spacing, typography } from '../../../ui/theme';

export default function EditEquipmentScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const update = useEquipmentStore((state) => state.update);
  const error = useEquipmentStore((state) => state.error);
  const clearError = useEquipmentStore((state) => state.clearError);

  const [loaded, setLoaded] = useState(false);
  const [equipment, setEquipment] = useState<Equipment | null>(null);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const container = getAppContainer();
        const item = await container.equipmentRepo.getEquipmentByIdIncludingTombstone(id);
        if (!active) return;
        setEquipment(item);
      } catch {
        if (!active) return;
        setEquipment(null);
      } finally {
        if (active) setLoaded(true);
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [id]);

  if (!loaded) {
    return (
      <Screen style={styles.center}>
        <Text style={typography.caption}>Загрузка...</Text>
      </Screen>
    );
  }

  if (equipment === null) {
    return (
      <Screen style={styles.center}>
        <Text style={typography.title}>Оборудование не найдено</Text>
        <Button label="Назад" variant="secondary" onPress={() => router.back()} />
      </Screen>
    );
  }

  if (equipment.deleted_at !== null) {
    return (
      <Screen style={styles.center}>
        <Text style={typography.title}>Правка недоступна</Text>
        <Text style={typography.caption}>
          Запись помечена удалённой (tombstone, О-1/EQ-10): правка невозможна.
        </Text>
        <Button label="Назад" variant="secondary" onPress={() => router.back()} />
      </Screen>
    );
  }

  const equipmentId = equipment.id;
  const type = getEquipmentType(equipment.type_code);
  const typeLabel = type !== undefined ? type.display_name : equipment.type_code;
  const initial = equipmentFormInitialFromEquipment(equipment);

  return (
    <EquipmentForm
      title="Правка оборудования"
      submitLabel="Сохранить"
      initial={initial}
      error={error}
      clearError={clearError}
      typeSelectable={false}
      headerSlot={
        <View style={styles.typeSlot}>
          <Text style={typography.label}>Тип</Text>
          <Text style={typography.body}>{typeLabel}</Text>
        </View>
      }
      onSubmit={async (draft) => {
        const changes = buildEquipmentUpdateChanges(equipment, draft);
        if (changes === null) {
          // Нечего сохранять — уход без записи в БД.
          router.back();
          return true;
        }
        const ok = await update(equipmentId, changes);
        if (ok) {
          router.back();
        }
        return ok;
      }}
      onCancel={() => router.back()}
    />
  );
}

const styles = StyleSheet.create({
  center: { alignItems: 'center', justifyContent: 'center', gap: spacing.md },
  typeSlot: { marginBottom: spacing.md },
});