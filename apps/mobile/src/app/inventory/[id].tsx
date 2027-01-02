/**
 * Экран деталей партии кофе (RB-UI3, план §3.1.1).
 *
 * Чтение — InventoryRepository.getLot/listMovements/getBalance через
 * стор. Tombstone (И-7) доступен read-only: партия скрыта из активного
 * списка, журнал движений переживает удаление.
 *
 * Действия (только для активной партии):
 * - переименование: меняется только name; version + 1 — зона домена (N-12);
 * - корректировка: MOVEMENT_ADJUSTMENT ± целые граммы (UP-1), заметка
 *   обязательна (§1.4.3);
 * - компенсация: MOVEMENT_VOID — новое движение с correction_of
 *   (И-4/И-6); исходное движение не изменяется; подтверждение через Alert;
 * - удаление: tombstone (И-7), подтверждение через Alert.
 *
 * Б-12: op_id движения генерируется один раз на отправку формы (pending-
 * слот стора); повторная отправка использует тот же op_id, конфликт с
 * другими данными (MOVEMENT_OP_ID_CONFLICT) отображается баннером.
 */
import { useCallback, useEffect, useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';

import type { CoffeeLot, InventoryMovement } from '../../domain/inventory/types';
import { useInventoryStore } from '../../state/app-stores';
import { Badge, Button, ErrorBanner, Screen, TextField } from '../../ui/primitives';
import { colors, radii, spacing, typography } from '../../ui/theme';

/** Метки типов движений (журнал И-4/И-6). */
const MOVEMENT_LABELS: Record<string, string> = {
  MOVEMENT_PURCHASE: 'ПОКУПКА',
  MOVEMENT_ADJUSTMENT: 'КОРРЕКТИРОВКА',
  MOVEMENT_VOID: 'КОМПЕНСАЦИЯ',
  // RB-CONS1: списание при создании приготовления (отрицательные граммы).
  MOVEMENT_CONSUMPTION: 'СПИСАНИЕ',
};

/**
 * Отображение minor units в мажорные единицы: целочисленная арифметика
 * (И-13; только для экрана, хранение и конвертация — без float).
 */
function formatMoney(minorUnits: number): string {
  const sign = minorUnits < 0 ? '-' : '';
  const abs = Math.abs(minorUnits);
  const major = Math.trunc(abs / 100);
  const fraction = String(abs % 100).padStart(2, '0');
  return `${sign}${major},${fraction}`;
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.row}>
      <Text style={typography.label}>{label}</Text>
      <Text style={typography.body}>{value}</Text>
    </View>
  );
}

function quantityLabel(quantityGrams: number): string {
  const sign = quantityGrams > 0 ? '+' : '';
  return `${sign}${quantityGrams} г`;
}

export default function LotDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const detail = useInventoryStore((state) => state.detail);
  const movements = useInventoryStore((state) => state.movements);
  const detailBalance = useInventoryStore((state) => state.detailBalance);
  const error = useInventoryStore((state) => state.error);
  const loadDetail = useInventoryStore((state) => state.loadDetail);
  const rename = useInventoryStore((state) => state.rename);
  const recordAdjustment = useInventoryStore((state) => state.recordAdjustment);
  const voidMovement = useInventoryStore((state) => state.voidMovement);
  const remove = useInventoryStore((state) => state.remove);

  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let active = true;
    void loadDetail(id).then(() => {
      if (active) setLoaded(true);
    });
    return () => {
      active = false;
    };
  }, [id, loadDetail]);

  // Перезагрузка при возврате на экран (данные могли измениться в
  // других маршрутах).
  useFocusEffect(
    useCallback(() => {
      void loadDetail(id);
    }, [id, loadDetail]),
  );

  if (!loaded) {
    return (
      <Screen>
        <Text style={typography.caption}>Загрузка...</Text>
      </Screen>
    );
  }

  if (detail === null) {
    return (
      <Screen>
        <Text style={typography.title}>Партия не найдена</Text>
        <Text style={typography.caption}>Партия не существует или не была загружена.</Text>
        <Button label="Назад к списку" style={styles.mt} onPress={() => router.back()} />
      </Screen>
    );
  }

  // id фиксируется в теле компонента после null-гейта: в замыканиях
  // сужение TypeScript не сохраняет.
  const lotId = detail.id;
  const isTombstone = detail.deleted_at !== null;

  // op_id движений, уже компенсированных (correction_of какой-либо
  // записи журнала); компенсировать можно только исходные движения.
  const voidedOpIds = new Set<string>();
  for (const movement of movements) {
    if (movement.correction_of !== null) {
      voidedOpIds.add(movement.correction_of);
    }
  }

  function confirmDelete() {
    Alert.alert(
      'Удалить партию?',
      'Партия будет помечена удалённой (tombstone, И-7) и скрыта из активного списка. Журнал движений сохраняется. Физическое удаление не выполняется.',
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Удалить',
          style: 'destructive',
          onPress: async () => {
            const ok = await remove(lotId);
            if (ok) router.back();
          },
        },
      ],
    );
  }

  function confirmVoid(movement: InventoryMovement) {
    const inverted = -movement.quantity_grams;
    Alert.alert(
      'Компенсировать движение?',
      `Будет создано новое движение MOVEMENT_VOID на ${quantityLabel(inverted)} с ссылкой на исходное (И-4/И-6). Исходное движение не изменяется.`,
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Компенсировать',
          onPress: () =>
            void voidMovement({
              sourceOpId: movement.op_id,
              quantityGrams: inverted,
            }),
        },
      ],
    );
  }

  return (
    <Screen style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.headerRow}>
          <Text style={[typography.title, styles.flexTitle]}>{detail.name}</Text>
          {isTombstone && <Badge label="УДАЛЕНА" archived />}
        </View>

        {error !== null && <ErrorBanner message={error} />}

        {isTombstone && (
          <Text style={[typography.caption, styles.section]}>
            Партия удалена (tombstone, И-7): активные действия недоступны, журнал
            движений сохранён read-only.
          </Text>
        )}

        <Text style={[typography.label, styles.section]}>ФАКТЫ ПОКУПКИ</Text>
        <DetailRow label="Вес покупки" value={`${detail.purchase_weight_g} г`} />
        <DetailRow
          label="Цена покупки"
          value={`${formatMoney(detail.purchase_price)} ${detail.currency}`}
        />
        <DetailRow label="Скидка" value={formatMoney(detail.discount ?? 0)} />
        <DetailRow label="Доставка" value={formatMoney(detail.shipping ?? 0)} />
        <DetailRow label="Дата покупки" value={detail.purchased_at} />
        <DetailRow
          label="Остаток (И-1)"
          value={`${detailBalance ?? 0} г — сумма журнала движений`}
        />

        <Text style={[typography.label, styles.section]}>ЖУРНАЛ ДВИЖЕНИЙ</Text>
        {movements.length === 0 && (
          <Text style={typography.caption}>Движений нет.</Text>
        )}
        {movements.map((movement) => (
          <MovementRow
            key={movement.op_id}
            movement={movement}
            voidable={!isTombstone && movement.correction_of === null && !voidedOpIds.has(movement.op_id)}
            onVoid={() => confirmVoid(movement)}
          />
        ))}

        {!isTombstone && (
          <>
            <RenameForm lot={detail} onRename={rename} />
            <AdjustmentForm
              lotId={lotId}
              onSubmit={recordAdjustment}
            />
            <View style={styles.actions}>
              <Button label="Удалить партию" variant="danger" onPress={confirmDelete} />
            </View>
          </>
        )}

        <Text style={[typography.caption, styles.section]}>
          Версия {detail.version} · обновлён {detail.updated_at}
        </Text>
      </ScrollView>
    </Screen>
  );
}

/** Строка журнала: тип, количество, дата, заметка, компенсация. */
function MovementRow({
  movement,
  voidable,
  onVoid,
}: {
  movement: InventoryMovement;
  voidable: boolean;
  onVoid(): void;
}) {
  const label = MOVEMENT_LABELS[movement.type] ?? movement.type;
  return (
    <View style={styles.movementRow}>
      <View style={styles.movementMain}>
        <Text style={typography.body}>
          {quantityLabel(movement.quantity_grams)} · {label} · {movement.occurred_at}
        </Text>
        {movement.note !== null && (
          <Text style={typography.caption}>Заметка: {movement.note}</Text>
        )}
        {movement.correction_of !== null && (
          <Text style={typography.caption}>Компенсация движения {movement.correction_of}</Text>
        )}
      </View>
      {voidable && (
        <Button label="Компенсировать" variant="secondary" onPress={onVoid} />
      )}
    </View>
  );
}

/**
 * Переименование (N-12): меняется только name; purchase-факты immutable;
 * version + 1 и updated_at выставляют домен и репозиторий.
 */
function RenameForm({
  lot,
  onRename,
}: {
  lot: CoffeeLot;
  onRename(lot: CoffeeLot, name: string): Promise<boolean>;
}) {
  const [name, setName] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  async function submit(): Promise<void> {
    const trimmed = name.trim();
    if (trimmed === '') {
      setLocalError('Укажите новое название');
      return;
    }
    if (trimmed === lot.name) {
      setLocalError('Новое название совпадает с текущим');
      return;
    }
    setLocalError(null);
    const ok = await onRename(lot, trimmed);
    if (ok) {
      setName('');
    }
  }

  return (
    <View style={styles.formBlock}>
      <Text style={[typography.label, styles.section]}>ПЕРЕИМЕНОВАНИЕ</Text>
      {localError !== null && <ErrorBanner message={localError} />}
      <TextField
        label="Новое название"
        value={name}
        onChangeText={(text) => {
          setName(text);
          setLocalError(null);
        }}
        placeholder={lot.name}
      />
      <Button
        label="Переименовать"
        variant="secondary"
        disabled={name.trim() === ''}
        onPress={() => void submit()}
      />
    </View>
  );
}

/**
 * Корректировка остатка (И-1): MOVEMENT_ADJUSTMENT ± целые граммы (UP-1);
 * заметка обязательна (§1.4.3) — валидируется локально и доменом.
 */
function AdjustmentForm({
  lotId,
  onSubmit,
}: {
  lotId: string;
  onSubmit(draft: { lotId: string; quantityGrams: number; note: string }): Promise<boolean>;
}) {
  const [quantity, setQuantity] = useState('');
  const [note, setNote] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  async function submit(): Promise<void> {
    const trimmedQuantity = quantity.trim();
    if (!/^-?\d+$/.test(trimmedQuantity)) {
      setLocalError('Количество — целые граммы (UP-1), например -25 или 500');
      return;
    }
    const parsed = Number(trimmedQuantity);
    if (!Number.isSafeInteger(parsed) || parsed === 0) {
      setLocalError('Количество — целые граммы, отличные от нуля');
      return;
    }
    if (note.trim() === '') {
      setLocalError('Заметка обязательна для корректировки (§1.4.3)');
      return;
    }
    setLocalError(null);
    const ok = await onSubmit({
      lotId,
      quantityGrams: parsed,
      note: note.trim(),
    });
    if (ok) {
      setQuantity('');
      setNote('');
    }
  }

  return (
    <View style={styles.formBlock}>
      <Text style={[typography.label, styles.section]}>КОРРЕКТИРОВКА ОСТАТКА</Text>
      {localError !== null && <ErrorBanner message={localError} />}
      <TextField
        label="Количество, г (±)"
        value={quantity}
        onChangeText={(text) => {
          setQuantity(text);
          setLocalError(null);
        }}
        placeholder="Например: -25"
        keyboardType="numeric"
      />
      <TextField
        label="Заметка (обязательно)"
        value={note}
        onChangeText={(text) => {
          setNote(text);
          setLocalError(null);
        }}
        placeholder="Причина корректировки"
        multiline
      />
      <Button label="Скорректировать" variant="secondary" onPress={() => void submit()} />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { padding: 0 },
  content: { padding: spacing.lg, paddingBottom: spacing.xl },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: spacing.md },
  flexTitle: { flex: 1, marginRight: spacing.sm },
  section: { marginTop: spacing.lg, marginBottom: spacing.sm },
  row: { marginBottom: spacing.sm },
  movementRow: {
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
  movementMain: { flex: 1, marginRight: spacing.md },
  formBlock: { marginTop: spacing.lg },
  actions: { marginTop: spacing.xl, gap: spacing.sm },
  mt: { marginTop: spacing.md },
});