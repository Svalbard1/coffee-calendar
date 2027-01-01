/**
 * Экран деталей приготовления (RB-UI4, план §4 /brew/[id]).
 *
 * Блоки:
 * - сессия: дата-время (локальный формат), метод, порции, суммарная масса,
 *   оценка, фактическое время/выход, заметки;
 * - снимок рецепта (RD-B3, read-only): неизменяемая копия атрибутов и
 *   состава на момент приготовления (D1) — название и версия рецепта,
 *   метод, доза, вода, время, температура, помол, состав, описание, заметки;
 * - отмена (B-8): если сессия не отменена — inline-форма «Причина отмены»
 *   (TextInput, опционально; пусто → null) + подтверждение через Alert
 *   (паттерн inventory/[id].tsx); если отменена — «Отменено <дата>».
 *   Повторная отмена невозможна: ALREADY_VOIDED отображается баннером.
 *
 * Физическое удаление сессии отсутствует (B-4/B-10) — в UI нет такой
 * операции. Причина отмены в этом срезе не отображается (Q6=(b): она
 * записывается в brew_void.reason и видна в User Export, RB-UE1).
 *
 * Б-12: op_id отмены генерируется один раз на отправку формы (pending-слот
 * стора); повторная отправка использует тот же op_id.
 */
import { useCallback, useEffect, useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';

import type { RecipeSnapshotIngredient } from '../../domain/brew-session/types';
import { formatMinorUnits, perServingCostMinor } from '../../domain/brew-session/cost';
import { getEquipmentType } from '../../domain/equipment/type-catalog';
import type { BrewSessionEquipmentLinkView } from '../../domain/equipment/types';
import { getBrewMethod } from '../../domain/recipe/method-catalog';
import { useBrewSessionsStore, useEquipmentStore } from '../../state/app-stores';
import { Badge, Button, ErrorBanner, Screen, TextField } from '../../ui/primitives';
import { colors, radii, spacing, typography } from '../../ui/theme';

/** Метки помолов (та же карта, что и на экране рецепта). */
const GRIND_LABELS: Record<string, string> = {
  FINE: 'Тонкий',
  MEDIUM_FINE: 'Средне-тонкий',
  MEDIUM: 'Средний',
  MEDIUM_COARSE: 'Средне-крупный',
  COARSE: 'Крупный',
};

/**
 * Локальный формат даты-времени (без Intl: детерминированный разбор по
 * локальной зоне устройства). Хранилище — UTC ISO-8601 (B-11).
 */
function formatLocalDateTime(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

/** Отображаемое имя метода: каталог, fallback — method_code. */
function methodLabel(methodCode: string): string {
  return getBrewMethod(methodCode)?.displayName ?? methodCode;
}

/**
 * Строка связи приготовления с equipment (RB-EQ3): display-имя типа по
 * type_code (каталог, fallback — type_code) + name. Атрибуты
 * manufacturer/model добавляются при наличии (EQ-8: UI показывает
 * текущие атрибуты equipment, не settings_snapshot).
 */
function equipmentLinkLabel(link: BrewSessionEquipmentLinkView): string {
  const typeLabel = getEquipmentType(link.type_code)?.display_name ?? link.type_code;
  const attrs = [link.manufacturer, link.model].filter(
    (value): value is string => value !== null && value.trim() !== '',
  );
  const attrSuffix = attrs.length > 0 ? ` · ${attrs.join(' ')}` : '';
  return `${typeLabel} · ${link.name}${attrSuffix}`;
}

/** Строка состава снимка: доли для кофе, количество для молока/другого. */
function snapshotIngredientLine(ingredient: RecipeSnapshotIngredient): string {
  if (ingredient.ingredient_type === 'COFFEE') {
    const share = ingredient.share_bps ?? 0;
    return `Кофе — ${share / 100}%`;
  }
  const label = ingredient.ingredient_type === 'MILK' ? 'Молоко' : 'Другое';
  const unit = ingredient.unit === 'ML' ? 'мл' : 'г';
  return `${label} — ${ingredient.quantity ?? 0} ${unit}`;
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.row}>
      <Text style={typography.label}>{label}</Text>
      <Text style={typography.body}>{value}</Text>
    </View>
  );
}

export default function BrewDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const detail = useBrewSessionsStore((state) => state.detail);
  const snapshot = useBrewSessionsStore((state) => state.snapshot);
  const error = useBrewSessionsStore((state) => state.error);
  const loadDetail = useBrewSessionsStore((state) => state.loadDetail);
  const voidSession = useBrewSessionsStore((state) => state.voidSession);

  // Оборудование (RB-EQ3): связи сессии читаются из equipment-store
  // (L2-правило: секция оборудования показывает ТОЛЬКО equipment-store.error,
  // не смешивая с error сессии).
  const brewSessionLinks = useEquipmentStore((state) => state.brewSessionLinks);
  const equipmentError = useEquipmentStore((state) => state.error);
  const loadBrewSessionLinks = useEquipmentStore((state) => state.loadBrewSessionLinks);

  // RB-CONS1: строки расхода кофе сессии (tombstone-партии видимы с
  // бейджем «УДАЛЕНО» — прецедент RB-EQ3 EQ-9). Секция скрыта, если
  // списаний нет (сессии, созданные до RB-CONS1).
  const consumptionLinks = useBrewSessionsStore((state) => state.consumptionLinks[id]);
  const loadConsumptionLinks = useBrewSessionsStore((state) => state.loadConsumptionLinks);

  // RB-FIN1 (Q2): производная валюта открытой сессии — из валют партий
  // строк расхода; ключуется по sessionId (гонка загрузок не подставит
  // валюту чужой сессии). Замороженная calculated_cost — в detail.
  const detailCost = useBrewSessionsStore((state) => state.detailCost);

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

  // RB-EQ3: загрузка связей equipment при открытии экрана; перезагрузка
  // при возврате на экран (useFocusEffect ниже). Состояние связей живёт
  // в equipment-store, локальный state не требуется.
  useEffect(() => {
    void loadBrewSessionLinks(id);
  }, [id, loadBrewSessionLinks]);

  useFocusEffect(
    useCallback(() => {
      void loadBrewSessionLinks(id);
    }, [id, loadBrewSessionLinks]),
  );

  // RB-CONS1: загрузка расхода кофе при открытии экрана; перезагрузка при
  // возврате (данные могли измениться в других маршрутах).
  useEffect(() => {
    void loadConsumptionLinks(id);
  }, [id, loadConsumptionLinks]);

  useFocusEffect(
    useCallback(() => {
      void loadConsumptionLinks(id);
    }, [id, loadConsumptionLinks]),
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
        <Text style={typography.title}>Приготовление не найдено</Text>
        <Text style={typography.caption}>Сессия не существует или не была загружена.</Text>
        <Button label="Назад к списку" style={styles.mt} onPress={() => router.back()} />
      </Screen>
    );
  }

  // id фиксируется в теле компонента после null-гейта: в замыканиях
  // сужение TypeScript не сохраняет.
  const sessionId = detail.id;

  // RB-FIN1: данные стоимости (RD-B2). calculated_cost заморожен при
  // создании (detail); валюта производна от партий строк расхода
  // (detailCost). undefined — валюта ещё не загружена (или принадлежит
  // другой сессии) → «Загрузка стоимости...»; calculated_cost = NULL
  // (сессия до RB-FIN1, смешанные валюты, нет строк расхода) → «—».
  const costCurrency =
    detailCost !== null && detailCost.sessionId === sessionId
      ? detailCost.currency
      : undefined;
  const costTotalMinor = detail.calculated_cost;
  const costPerServingMinor =
    costTotalMinor === null ? null : perServingCostMinor(costTotalMinor, detail.servings_count);

  function confirmVoid(reason: string): void {
    Alert.alert(
      'Отменить приготовление?',
      'Сессия будет помечена отменённой (BREW_VOID, B-8) и останется в истории. ' +
        'Физическое удаление не выполняется (B-4/B-10).',
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Отменить',
          style: 'destructive',
          onPress: () => void voidSession(sessionId, reason),
        },
      ],
    );
  }

  return (
    <Screen style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.headerRow}>
          <Text style={[typography.title, styles.flexTitle]}>
            {formatLocalDateTime(detail.occurred_at)} · {methodLabel(detail.method_code)}
          </Text>
          {detail.voided && <Badge label="ОТМЕНЕНА" archived />}
        </View>

        {error !== null && <ErrorBanner message={error} />}

        {detail.voided && detail.void_occurred_at !== null && (
          <Text style={[typography.caption, styles.section]}>
            Отменено {formatLocalDateTime(detail.void_occurred_at)} (BREW_VOID, B-8).
            Повторная отмена невозможна; сессия остаётся в истории.
          </Text>
        )}

        <Text style={[typography.label, styles.section]}>ФАКТЫ ПРИГОТОВЛЕНИЯ</Text>
        <DetailRow label="Дата-время (локально)" value={formatLocalDateTime(detail.occurred_at)} />
        <DetailRow label="Метод" value={methodLabel(detail.method_code)} />
        <DetailRow label="Порции" value={String(detail.servings_count)} />
        <DetailRow label="Суммарная масса" value={`${detail.total_dose} г`} />
        <DetailRow
          label="Оценка"
          value={detail.rating !== null ? `${detail.rating}/5` : 'без оценки'}
        />
        <DetailRow
          label="Фактическое время"
          value={detail.actual_brew_time_s !== null ? `${detail.actual_brew_time_s} сек` : '—'}
        />
        <DetailRow
          label="Фактический выход"
          value={detail.actual_yield_g !== null ? `${detail.actual_yield_g} г` : '—'}
        />
        <DetailRow label="Заметки" value={detail.notes ?? '—'} />

        <Text style={[typography.label, styles.section]}>СНИМОК РЕЦЕПТА (RD-B3)</Text>
        <Text style={[typography.caption, styles.mb]}>
          Снимок неизменяем: отражает рецепт на момент приготовления (D1).
        </Text>
        {snapshot === null ? (
          <Text style={typography.caption}>Снимок рецепта отсутствует.</Text>
        ) : (
          <>
            <DetailRow
              label="Рецепт"
              value={`${snapshot.name} · версия ${snapshot.recipe_version}`}
            />
            <DetailRow label="Метод" value={snapshot.method_display_name} />
            <DetailRow label="Доза на порцию" value={`${snapshot.dose_per_serving_g} г`} />
            <DetailRow
              label="Вода"
              value={snapshot.water_ml !== null ? `${snapshot.water_ml} мл` : '—'}
            />
            <DetailRow
              label="Время заваривания"
              value={snapshot.brew_time_s !== null ? `${snapshot.brew_time_s} сек` : '—'}
            />
            <DetailRow
              label="Температура"
              value={snapshot.water_temp_c !== null ? `${snapshot.water_temp_c} °C` : '—'}
            />
            <DetailRow
              label="Помол"
              value={
                snapshot.grind_size !== null
                  ? GRIND_LABELS[snapshot.grind_size] ?? snapshot.grind_size
                  : '—'
              }
            />
            <Text style={typography.label}>СОСТАВ</Text>
            {snapshot.ingredients.map((ingredient) => (
              <Text key={ingredient.position} style={typography.body}>
                {snapshotIngredientLine(ingredient)}
              </Text>
            ))}
            <DetailRow label="Описание" value={snapshot.description ?? '—'} />
            <DetailRow label="Заметки снимка" value={snapshot.notes ?? '—'} />
          </>
        )}

        <Text style={[typography.label, styles.section]}>ОБОРУДОВАНИЕ</Text>
        {equipmentError !== null && <ErrorBanner message={equipmentError} />}
        {brewSessionLinks === null ? (
          <Text style={typography.caption}>Загрузка оборудования...</Text>
        ) : brewSessionLinks.length === 0 ? (
          <Text style={typography.caption}>Оборудование не указано</Text>
        ) : (
          brewSessionLinks.map((link) => (
            <View key={link.equipment_id} style={styles.equipmentRow}>
              <Text style={[typography.body, styles.equipmentName]}>
                {equipmentLinkLabel(link)}
              </Text>
              {link.deleted_at !== null && <Badge label="УДАЛЕНО" archived />}
            </View>
          ))
        )}

        {consumptionLinks !== undefined && consumptionLinks.length > 0 && (
          <>
            <Text style={[typography.label, styles.section]}>РАСХОД КОФЕ</Text>
            {consumptionLinks.map((link) => (
              <View key={link.lot_id} style={styles.equipmentRow}>
                <Text style={[typography.body, styles.equipmentName]}>
                  {link.lot_name} — {link.grams} г ({link.share_bps / 100} %)
                </Text>
                {link.lot_deleted && <Badge label="УДАЛЕНО" archived />}
              </View>
            ))}
          </>
        )}

        {/* RB-FIN1 (RD-B2): стоимость — общая + на порцию (half-up minor
            units, конвенция formatMinorUnits); валюта производна от
            партий. Секция не скрывается: NULL → «—» (единая конвенция
            плейсхолдера DetailRow). Отмена стоимость не меняет. */}
        <Text style={[typography.label, styles.section]}>СТОИМОСТЬ</Text>
        {costCurrency === undefined ? (
          <Text style={typography.caption}>Загрузка стоимости...</Text>
        ) : costTotalMinor === null || costCurrency === null || costPerServingMinor === null ? (
          <Text style={typography.body}>—</Text>
        ) : (
          <>
            <DetailRow
              label="Общая стоимость"
              value={`${formatMinorUnits(costTotalMinor)} ${costCurrency}`}
            />
            <DetailRow
              label="На порцию"
              value={`${formatMinorUnits(costPerServingMinor)} ${costCurrency}`}
            />
          </>
        )}

        {!detail.voided && (
          <VoidForm onSubmit={confirmVoid} />
        )}

        <Text style={[typography.caption, styles.section]}>
          Создано {formatLocalDateTime(detail.created_at)}
        </Text>
      </ScrollView>
    </Screen>
  );
}

/**
 * Inline-форма отмены (B-8): причина опциональна (пусто → null),
 * подтверждение через Alert (паттерн inventory/[id].tsx; Alert без поля
 * ввода не годится для опциональной причины — план §4).
 */
function VoidForm({ onSubmit }: { onSubmit(reason: string): void }) {
  const [reason, setReason] = useState('');

  return (
    <View style={styles.formBlock}>
      <Text style={[typography.label, styles.section]}>ОТМЕНА ПРИГОТОВЛЕНИЯ</Text>
      <TextField
        label="Причина отмены (опционально)"
        value={reason}
        onChangeText={setReason}
        placeholder="Например: ошибка в рецепте, пролитая порция"
        multiline
      />
      <Button
        label="Отменить приготовление"
        variant="danger"
        onPress={() => onSubmit(reason)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { padding: 0 },
  content: { padding: spacing.lg, paddingBottom: spacing.xl },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.md,
  },
  flexTitle: { flex: 1, marginRight: spacing.sm },
  section: { marginTop: spacing.lg, marginBottom: spacing.sm },
  mb: { marginBottom: spacing.sm },
  row: { marginBottom: spacing.sm },
  equipmentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.sm,
  },
  equipmentName: { flex: 1, marginRight: spacing.sm },
  formBlock: { marginTop: spacing.lg },
  mt: { marginTop: spacing.md },
});