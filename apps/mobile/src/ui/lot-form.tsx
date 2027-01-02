/**
 * Форма создания партии кофе (RB-UI3, план §3.1.1, Q2=(a)).
 *
 * Поля: название, вес покупки (целые граммы, UP-1), цена в мажорных
 * единицах + селектор валюты (RUB/USD/EUR/GBP), скидка, доставка, дата
 * покупки (UTC ISO 8601, по умолчанию «сейчас» — примечание Lead в §7).
 *
 * Деньги — точный строковый разбор (план §7 Q2=(a), И-13/UP-1): целая
 * часть × 100 + дробная часть до 2 знаков (дополняется нулями); float в
 * пути конвертации не используется. Пустые скидка/доставка → 0.
 *
 * Форма не обращается к репозиторию напрямую: onSubmit передаёт типизированный
 * черновик NewCoffeeLotInput в стор; ошибки отображаются через error-баннер
 * стора (безопасное сообщение describeError, §8 брифа).
 */
import { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import type { NewCoffeeLotInput } from '../domain/inventory/types';
import { Button, Chip, ErrorBanner, Screen, TextField } from './primitives';
import { spacing, typography } from './theme';

/** Доступные валюты (план §7 Q2=(a), решение владельца 2026-12-29). */
const CURRENCY_OPTIONS = ['RUB', 'USD', 'EUR', 'GBP'] as const;

/** Черновик формы — ровно структура NewCoffeeLotInput (§4 domain). */
export type LotFormDraft = NewCoffeeLotInput;

/** Начальное строковое состояние формы. */
export interface LotFormInitial {
  name: string;
  weightG: string;
  price: string;
  discount: string;
  shipping: string;
  currency: string;
  purchasedAt: string;
}

/** Пустое начальное состояние (создание партии): purchased_at = «сейчас». */
export function emptyLotFormInitial(): LotFormInitial {
  return {
    name: '',
    weightG: '',
    price: '',
    discount: '',
    shipping: '',
    currency: 'RUB',
    purchasedAt: new Date().toISOString(),
  };
}

/**
 * Точный разбор денег в minor units (И-13/UP-1, план §7 Q2=(a)):
 * «1250,50» / «1250.50» → 125050; целая часть × 100 + дробная часть
 * до 2 знаков, дополненная нулями («5» → 50). Float не используется.
 * Пустая строка → 0 (необязательное поле). Неверное значение — ошибка.
 */
function parseMoneyToMinorUnits(
  text: string,
  fieldName: string,
): { value?: number; error?: string } {
  const trimmed = text.trim();
  if (trimmed === '') {
    return { value: 0 };
  }
  const match = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(trimmed);
  if (match === null) {
    return {
      error: `Поле «${fieldName}»: введите сумму числом с максимум двумя знаками после разделителя (например 1250.50)`,
    };
  }
  const integerPart = Number(match[1]);
  const fraction = (match[2] ?? '').padEnd(2, '0');
  const minorUnits = integerPart * 100 + Number(fraction);
  if (!Number.isSafeInteger(minorUnits) || minorUnits < 0) {
    return { error: `Поле «${fieldName}»: сумма вне допустимого диапазона` };
  }
  return { value: minorUnits };
}

/** Разбор целых граммов (UP-1): положительное целое в диапазоне SafeInteger. */
function parseWeightGrams(text: string): { value?: number; error?: string } {
  const trimmed = text.trim();
  if (trimmed === '') {
    return { error: 'Укажите вес покупки (целые граммы)' };
  }
  if (!/^\d+$/.test(trimmed)) {
    return { error: 'Вес покупки — целое число граммов (UP-1)' };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return { error: 'Вес покупки — положительное целое число граммов' };
  }
  return { value: parsed };
}

/**
 * Форма создания партии: локальная валидация полей, затем передача
 * черновика в стор. Ошибки домена/repository приходят через `error`
 * (безопасное сообщение стора) и показываются тем же баннером.
 */
export function LotForm({
  title,
  submitLabel,
  initial,
  error,
  clearError,
  onSubmit,
  onCancel,
}: {
  title: string;
  submitLabel: string;
  initial: LotFormInitial;
  error: string | null;
  clearError(): void;
  onSubmit(draft: LotFormDraft): Promise<boolean>;
  onCancel(): void;
}) {
  const [name, setName] = useState(initial.name);
  const [weightG, setWeightG] = useState(initial.weightG);
  const [price, setPrice] = useState(initial.price);
  const [discount, setDiscount] = useState(initial.discount);
  const [shipping, setShipping] = useState(initial.shipping);
  const [currency, setCurrency] = useState(initial.currency);
  const [purchasedAt, setPurchasedAt] = useState(initial.purchasedAt);
  const [localError, setLocalError] = useState<string | null>(null);

  async function submit(): Promise<void> {
    setLocalError(null);
    clearError();

    if (name.trim() === '') {
      setLocalError('Укажите название партии');
      return;
    }

    const weight = parseWeightGrams(weightG);
    if (weight.error !== undefined) {
      setLocalError(weight.error);
      return;
    }
    if (weight.value === undefined || weight.value <= 0) {
      setLocalError('Вес покупки — положительное целое число граммов');
      return;
    }

    const priceParsed = parseMoneyToMinorUnits(price, 'Цена покупки');
    if (priceParsed.error !== undefined) {
      setLocalError(priceParsed.error);
      return;
    }
    if (priceParsed.value === undefined || priceParsed.value <= 0) {
      setLocalError('Цена покупки должна быть больше нуля');
      return;
    }

    const discountParsed = parseMoneyToMinorUnits(discount, 'Скидка');
    if (discountParsed.error !== undefined) {
      setLocalError(discountParsed.error);
      return;
    }
    const shippingParsed = parseMoneyToMinorUnits(shipping, 'Доставка');
    if (shippingParsed.error !== undefined) {
      setLocalError(shippingParsed.error);
      return;
    }

    if (purchasedAt.trim() === '') {
      setLocalError('Укажите дату покупки (UTC, формат ISO 8601)');
      return;
    }

    const draft: LotFormDraft = {
      name: name.trim(),
      purchase_weight_g: weight.value,
      purchase_price: priceParsed.value,
      discount: discountParsed.value ?? 0,
      shipping: shippingParsed.value ?? 0,
      currency,
      purchased_at: purchasedAt.trim(),
    };

    const ok = await onSubmit(draft);
    if (!ok) {
      // Ошибка уже отражена в безопасном сообщении стора (error-баннер).
      return;
    }
  }

  return (
    <Screen style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={typography.title}>{title}</Text>

        {(localError !== null || error !== null) && (
          <ErrorBanner message={localError ?? error ?? ''} />
        )}

        <TextField
          label="Название"
          value={name}
          onChangeText={(text) => {
            setName(text);
            setLocalError(null);
          }}
          placeholder="Например: Эфиопия Иргачефф"
        />

        <TextField
          label="Вес покупки, г"
          value={weightG}
          onChangeText={(text) => {
            setWeightG(text);
            setLocalError(null);
          }}
          placeholder="Например: 1000"
          keyboardType="numeric"
        />

        <TextField
          label={`Цена покупки (${currency})`}
          value={price}
          onChangeText={(text) => {
            setPrice(text);
            setLocalError(null);
          }}
          placeholder="Например: 1250.50"
          keyboardType="numeric"
        />

        <Text style={typography.label}>ВАЛЮТА</Text>
        <View style={styles.chipRow}>
          {CURRENCY_OPTIONS.map((code) => (
            <Chip
              key={code}
              label={code}
              selected={code === currency}
              onPress={() => {
                setCurrency(code);
                setLocalError(null);
              }}
            />
          ))}
        </View>

        <TextField
          label="Скидка (пусто — 0)"
          value={discount}
          onChangeText={(text) => {
            setDiscount(text);
            setLocalError(null);
          }}
          placeholder="Например: 50"
          keyboardType="numeric"
        />

        <TextField
          label="Доставка (пусто — 0)"
          value={shipping}
          onChangeText={(text) => {
            setShipping(text);
            setLocalError(null);
          }}
          placeholder="Например: 300"
          keyboardType="numeric"
        />

        <TextField
          label="Дата покупки (UTC, ISO 8601)"
          value={purchasedAt}
          onChangeText={(text) => {
            setPurchasedAt(text);
            setLocalError(null);
          }}
          placeholder="2026-12-30T10:00:00.000Z"
        />

        <Button label={submitLabel} onPress={() => void submit()} style={styles.mb} />
        <Button label="Отмена" variant="secondary" onPress={onCancel} />
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  content: {
    paddingBottom: spacing.xl,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginBottom: spacing.md,
  },
  mb: {
    marginBottom: spacing.md,
  },
});