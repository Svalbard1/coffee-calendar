/**
 * Экран создания единицы оборудования (RB-EQ2).
 *
 * Форма — общий модуль ui/equipment-form: тип (чипы каталога),
 * название (обязательное), производитель/модель, дата покупки
 * (строгий YYYY-MM-DD, Q4/UP-3), заметки и settings по дескрипторам
 * типа (О-3/EQ-7: boolean — чипы «Да/Нет», integer — поле с
 * проверкой [min, max] дескриптора; пустое integer-поле — ключ
 * отсутствует, optional Q3).
 *
 * Прямых SQL-запросов из UI нет; доменные ошибки показываются
 * баннером стора (безопасное сообщение, Stage 4.1 §8).
 */
import { useMemo } from 'react';
import { router } from 'expo-router';

import { useEquipmentStore } from '../../state/app-stores';
import { emptyEquipmentFormInitial, EquipmentForm } from '../../ui/equipment-form';

export default function NewEquipmentScreen() {
  const create = useEquipmentStore((state) => state.create);
  const error = useEquipmentStore((state) => state.error);
  const clearError = useEquipmentStore((state) => state.clearError);

  const initial = useMemo(() => emptyEquipmentFormInitial(), []);

  return (
    <EquipmentForm
      title="Новое оборудование"
      submitLabel="Создать"
      initial={initial}
      error={error}
      clearError={clearError}
      onSubmit={async (draft) => {
        const ok = await create(draft);
        if (ok) {
          router.back();
        }
        return ok;
      }}
      onCancel={() => router.back()}
    />
  );
}