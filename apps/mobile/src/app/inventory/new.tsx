/**
 * Экран создания партии кофе (RB-UI3, план §3.1.1, Q1=(a)).
 *
 * Форма — общий модуль ui/lot-form: название, вес покупки (целые
 * граммы, UP-1), цена в мажорных единицах + селектор валюты
 * (RUB/USD/EUR/GBP), скидка, доставка, дата покупки (UTC ISO 8601,
 * по умолчанию «сейчас»). Деньги разбираются точным строковым парсингом
 * (план §7 Q2=(a); float в пути конвертации не используется).
 *
 * Создание партии и автоматического MOVEMENT_PURCHASE — одна
 * транзакция (композитный метод InventoryRepository.createLotWithPurchase;
 * при сбое не остаётся ни партии, ни движения — И-2). Прямых SQL-запросов
 * из UI нет; доменные ошибки показываются баннером стора.
 */
import { useMemo } from 'react';
import { router } from 'expo-router';

import { useInventoryStore } from '../../state/app-stores';
import { emptyLotFormInitial, LotForm } from '../../ui/lot-form';

export default function NewLotScreen() {
  const create = useInventoryStore((state) => state.create);
  const error = useInventoryStore((state) => state.error);
  const clearError = useInventoryStore((state) => state.clearError);

  const initial = useMemo(() => emptyLotFormInitial(), []);

  return (
    <LotForm
      title="Новая партия"
      submitLabel="Создать партию"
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