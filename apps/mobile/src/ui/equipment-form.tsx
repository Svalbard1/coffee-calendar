// ui/equipment-form.tsx — RB-EQ2: общая форма оборудования (создание + правка).
//
// Прецедент — ui/lot-form.tsx (RB-UI3/4): локальная валидация полей,
// черновик типизированной структуры в стор, ошибки — баннером (безопасное
// сообщение стора), без обращений к репозиторию из формы.
//
// Ключевые решения RB-EQ2:
// - Q4 (OWNER_DECISIONS UP-1/UP-3): purchased_at — календарная дата
//   YYYY-MM-DD со строгой проверкой Y/M/D round-trip (Date.parse по UTC);
//   нормализация («2026-3-5») НЕ выполняется — невалидный ввод отклоняется;
// - settings (О-3/EQ-7, дескрипторы каталога): boolean — чипы «Да/Нет»,
//   integer — текстовое поле с проверкой [min, max] дескриптора; пустое
//   integer-поле — ключ отсутствует (optional, Q3); невалидный ввод не
//   уходит в репозиторий;
// - О-14/EQ-12: type_code неизменяем — селектор типа только при создании,
//   при правке тип показывается read-only;
// - правка: в EquipmentUpdateInput включаются только изменённые поля
//   (buildEquipmentUpdateChanges); нет изменений — отправка не выполняется.
import { ReactNode, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import type {
  Equipment,
  EquipmentSettingsDescriptor,
  EquipmentSettingsInput,
  EquipmentTypeCode,
  EquipmentUpdateInput,
} from '../domain/equipment/types';
import {
  getEquipmentType,
  listEquipmentTypes,
} from '../domain/equipment/type-catalog';

import { Button, Chip, ErrorBanner, Screen, TextField } from './primitives';
import { spacing, typography } from './theme';

// ---------------------------------------------------------------------------
// Начальное состояние формы (строковое, для controlled-инпутов)
// ---------------------------------------------------------------------------

export interface EquipmentFormInitial {
  typeCode: EquipmentTypeCode;
  name: string;
  manufacturer: string;
  model: string;
  /** '' — поле не заполнено; иначе строгий YYYY-MM-DD (Q4). */
  purchasedAt: string;
  notes: string;
  /** Ключ дескриптора → значение чипа (boolean) или строка integer-поля. */
  settings: Record<string, boolean | string>;
}

/** Пустое начальное состояние (создание): тип — первый каталожный. */
export function emptyEquipmentFormInitial(): EquipmentFormInitial {
  return {
    typeCode: listEquipmentTypes()[0].code,
    name: '',
    manufacturer: '',
    model: '',
    purchasedAt: '',
    notes: '',
    settings: {},
  };
}

/** Начальное состояние из сущности (правка): null-поля → ''. */
export function equipmentFormInitialFromEquipment(
  equipment: Equipment
): EquipmentFormInitial {
  const settings: Record<string, boolean | string> = {};
  for (const [key, value] of Object.entries(equipment.settings ?? {})) {
    if (value === undefined) {
      continue;
    }
    settings[key] = typeof value === 'boolean' ? value : String(value);
  }
  return {
    typeCode: equipment.type_code,
    name: equipment.name,
    manufacturer: equipment.manufacturer ?? '',
    model: equipment.model ?? '',
    purchasedAt: equipment.purchased_at ?? '',
    notes: equipment.notes ?? '',
    settings,
  };
}

// ---------------------------------------------------------------------------
// Черновик формы — ровно структура входа создания (NewEquipmentInput)
// ---------------------------------------------------------------------------

export interface EquipmentFormDraft {
  type_code: EquipmentTypeCode;
  name: string;
  manufacturer: string | null;
  model: string | null;
  purchased_at: string | null;
  notes: string | null;
  settings: EquipmentSettingsInput | null;
}

// ---------------------------------------------------------------------------
// Чистые функции парсинга (Q4) — модульное тестирование без UI
// ---------------------------------------------------------------------------

const PURCHASED_AT_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Строгий разбор purchased_at (Q4/UP-3): '' → null (поле необязательно);
 * иначе ровно YYYY-MM-DD с round-trip-проверкой Y/M/D через Date.parse (UTC).
 * «2026-02-30», «2026-13-01», «2026-3-5» — ошибка; нормализации нет.
 */
export function parsePurchasedAt(
  text: string
): { value?: string | null; error?: string } {
  const trimmed = text.trim();
  if (trimmed === '') {
    return { value: null };
  }
  const match = PURCHASED_AT_RE.exec(trimmed);
  if (match === null) {
    return {
      error: 'Дата покупки: формат ГГГГ-ММ-ДД (например 2026-12-30)',
    };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) {
    return { error: 'Дата покупки: месяц вне диапазона 1–12' };
  }
  const parsed = Date.parse(`${trimmed}T00:00:00Z`);
  if (Number.isNaN(parsed)) {
    return { error: 'Дата покупки: некорректная дата' };
  }
  const date = new Date(parsed);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day
  ) {
    return {
      error: 'Дата покупки: день не существует в этом месяце (проверка Y/M/D)',
    };
  }
  return { value: trimmed };
}

/**
 * Целая настройка (О-3/EQ-7, дескриптор integer): '' → null (ключ
 * отсутствует — optional, Q3); иначе целое в диапазоне [min, max]
 * включительно. Невалидный ввод — ошибка (в репозиторий не уходит).
 */
export function parseIntegerSetting(
  descriptor: EquipmentSettingsDescriptor,
  text: string
): { value?: number | null; error?: string } {
  const trimmed = text.trim();
  if (trimmed === '') {
    return { value: null };
  }
  if (!/^-?\d+$/.test(trimmed)) {
    return { error: `Настройка «${descriptor.label}»: требуется целое число` };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    return { error: `Настройка «${descriptor.label}»: значение вне диапазона` };
  }
  if (descriptor.min !== undefined && value < descriptor.min) {
    return {
      error: `Настройка «${descriptor.label}»: значение >= ${descriptor.min}`,
    };
  }
  if (descriptor.max !== undefined && value > descriptor.max) {
    return {
      error: `Настройка «${descriptor.label}»: значение <= ${descriptor.max}`,
    };
  }
  return { value };
}

/**
 * Сборка settings из строкового состояния формы по дескрипторам типа.
 * boolean-ключи: чип «Да» → true, «Нет» → false, не выбран → ключ
 * отсутствует (optional); integer: пустая строка → ключ отсутствует.
 * Ошибка парсинга — первой найденной.
 */
export function buildSettingsInput(
  typeCode: EquipmentTypeCode,
  values: Record<string, boolean | string>,
  descriptors: Readonly<Partial<Record<string, EquipmentSettingsDescriptor>>>
): { settings?: EquipmentSettingsInput | null; error?: string } {
  const result: Record<string, boolean | number> = {};
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (!descriptor) {
      continue;
    }
    const raw = values[key];
    if (descriptor.type === 'boolean') {
      if (raw === true) {
        result[key] = true;
      } else if (raw === false) {
        result[key] = false;
      }
      // Не выбран — ключ отсутствует (все дескрипторы MVP optional, Q3).
      continue;
    }
    const parsed = parseIntegerSetting(descriptor, typeof raw === 'string' ? raw : '');
    if (parsed.error !== undefined) {
      return { error: parsed.error };
    }
    if (parsed.value !== null && parsed.value !== undefined) {
      result[key] = parsed.value;
    }
  }
  return { settings: result };
}

/**
 * Изменения для правки (О-14: type_code НЕ включается — неизменяем).
 * Включаются только реально изменённые поля; пустой результат → null
 * (нечего отправлять — экран закрывается без мутации).
 */
export function buildEquipmentUpdateChanges(
  equipment: Equipment,
  draft: EquipmentFormDraft
): EquipmentUpdateInput | null {
  // Мутируемая форма: поля EquipmentUpdateInput readonly; итоговый
  // объект всё равно присваиваемому типу совместим (readonly не
  // наследуется обратно).
  const changes: {
    name?: string;
    manufacturer?: string | null;
    model?: string | null;
    purchased_at?: string | null;
    notes?: string | null;
    settings?: Record<string, boolean | number> | null;
  } = {};

  const name = draft.name.trim();
  if (name !== equipment.name) {
    changes.name = name;
  }

  const manufacturer = draft.manufacturer;
  if ((manufacturer ?? '') !== (equipment.manufacturer ?? '')) {
    changes.manufacturer = manufacturer;
  }

  const model = draft.model;
  if ((model ?? '') !== (equipment.model ?? '')) {
    changes.model = model;
  }

  const purchasedAt = draft.purchased_at;
  if ((purchasedAt ?? '') !== (equipment.purchased_at ?? '')) {
    changes.purchased_at = purchasedAt;
  }

  const notes = draft.notes;
  if ((notes ?? '') !== (equipment.notes ?? '')) {
    changes.notes = notes;
  }

  // Settings: сравниваем по дескрипторам типа (ключи absent ↔ undefined).
  const type = getEquipmentType(equipment.type_code);
  const descriptors = type?.settings ?? {};
  let settingsChanged = false;
  const nextSettings: Record<string, boolean | number> = {};
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (!descriptor) {
      continue;
    }
    const nextValue = draft.settings?.[key];
    const prevValue = equipment.settings?.[key];
    if (nextValue !== prevValue) {
      settingsChanged = true;
    }
    if (nextValue !== undefined && nextValue !== null) {
      nextSettings[key] = nextValue;
    }
  }
  if (settingsChanged) {
    changes.settings = nextSettings;
  }

  return Object.keys(changes).length > 0 ? changes : null;
}

// ---------------------------------------------------------------------------
// Компонент формы
// ---------------------------------------------------------------------------

export interface EquipmentFormProps {
  title: string;
  submitLabel: string;
  /** Начальное состояние (создание — emptyEquipmentFormInitial, правка — из сущности). */
  initial: EquipmentFormInitial;
  /** Безопасное сообщение ошибки стора (null — ошибок нет). */
  error: string | null;
  /** Сброс ошибки перед новой отправкой (паритет lot-form). */
  clearError(): void;
  /** Отправка черновика; true — успех (экран закрывается), false — ошибка в сторе. */
  onSubmit(draft: EquipmentFormDraft): Promise<boolean>;
  onCancel(): void;
  /**
   * Селектор типа доступен только при создании; при правке тип —
   * read-only (О-14/EQ-12: type_code неизменяем).
   */
  typeSelectable?: boolean;
  /** Read-only блок над полями (например, тип при правке). */
  headerSlot?: ReactNode;
}

export function EquipmentForm({
  title,
  submitLabel,
  initial,
  error,
  clearError,
  onSubmit,
  onCancel,
  typeSelectable = true,
  headerSlot,
}: EquipmentFormProps) {
  const [typeCode, setTypeCode] = useState<EquipmentTypeCode>(initial.typeCode);
  const [name, setName] = useState(initial.name);
  const [manufacturer, setManufacturer] = useState(initial.manufacturer);
  const [model, setModel] = useState(initial.model);
  const [purchasedAt, setPurchasedAt] = useState(initial.purchasedAt);
  const [notes, setNotes] = useState(initial.notes);
  const [settings, setSettings] = useState<Record<string, boolean | string>>(
    initial.settings
  );
  const [localError, setLocalError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const type = useMemo(() => getEquipmentType(typeCode), [typeCode]);
  const descriptors = type?.settings ?? {};

  const setSetting = (key: string, value: boolean | string): void => {
    setSettings((previous) => ({ ...previous, [key]: value }));
    setLocalError(null);
  };

  const submit = async (): Promise<void> => {
    if (submitting) {
      return;
    }
    clearError();
    setLocalError(null);

    // Валидация до отправки (Q4/О-3): имя, дата, integer-настройки.
    const trimmedName = name.trim();
    if (trimmedName === '') {
      setLocalError('Введите название оборудования');
      return;
    }
    const parsedDate = parsePurchasedAt(purchasedAt);
    if (parsedDate.error !== undefined) {
      setLocalError(parsedDate.error);
      return;
    }
    const parsedSettings = buildSettingsInput(typeCode, settings, descriptors);
    if (parsedSettings.error !== undefined) {
      setLocalError(parsedSettings.error);
      return;
    }

    const draft: EquipmentFormDraft = {
      type_code: typeCode,
      name: trimmedName,
      manufacturer: manufacturer.trim() === '' ? null : manufacturer.trim(),
      model: model.trim() === '' ? null : model.trim(),
      purchased_at: parsedDate.value ?? null,
      notes: notes.trim() === '' ? null : notes.trim(),
      settings: parsedSettings.settings ?? null,
    };

    setSubmitting(true);
    try {
      await onSubmit(draft);
      // При false ошибка уже в сторе (error-баннер) — форма остаётся открытой.
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Screen style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={typography.title}>{title}</Text>
        {headerSlot}

        {(localError !== null || error !== null) && (
          <ErrorBanner message={localError ?? error ?? ''} />
        )}

        {typeSelectable ? (
          <>
            <Text style={typography.label}>ТИП ОБОРУДОВАНИЯ</Text>
            <View style={styles.chipRow}>
              {listEquipmentTypes().map((entry) => (
                <Chip
                  key={entry.code}
                  label={entry.display_name}
                  selected={entry.code === typeCode}
                  onPress={() => {
                    setTypeCode(entry.code);
                    setLocalError(null);
                  }}
                />
              ))}
            </View>
          </>
        ) : null}

        <TextField
          label="Название"
          value={name}
          onChangeText={(text) => {
            setName(text);
            setLocalError(null);
          }}
          placeholder="Например: помольник Eureka"
        />
        <TextField
          label="Производитель (необязательно)"
          value={manufacturer}
          onChangeText={(text) => {
            setManufacturer(text);
            setLocalError(null);
          }}
          placeholder="Например: Eureka"
        />
        <TextField
          label="Модель (необязательно)"
          value={model}
          onChangeText={(text) => {
            setModel(text);
            setLocalError(null);
          }}
          placeholder="Например: M2"
        />
        <TextField
          label="Дата покупки, ГГГГ-ММ-ДД (необязательно)"
          value={purchasedAt}
          onChangeText={(text) => {
            setPurchasedAt(text);
            setLocalError(null);
          }}
          placeholder="2026-12-30"
        />
        <TextField
          label="Заметки (необязательно)"
          value={notes}
          onChangeText={(text) => {
            setNotes(text);
            setLocalError(null);
          }}
          placeholder="Например: поверена сервисом"
          multiline
        />

        {Object.entries(descriptors).map(([key, descriptor]) => {
          if (!descriptor) {
            return null;
          }
          if (descriptor.type === 'boolean') {
            return (
              <View key={key} style={styles.settingBlock}>
                <Text style={typography.label}>{descriptor.label.toUpperCase()}</Text>
                <View style={styles.chipRow}>
                  <Chip
                    label="Да"
                    selected={settings[key] === true}
                    onPress={() => setSetting(key, true)}
                  />
                  <Chip
                    label="Нет"
                    selected={settings[key] === false}
                    onPress={() => setSetting(key, false)}
                  />
                </View>
              </View>
            );
          }
          const rangeHint =
            descriptor.min !== undefined || descriptor.max !== undefined
              ? ` (от ${descriptor.min ?? '—'} до ${descriptor.max ?? '—'})`
              : '';
          return (
            <TextField
              key={key}
              label={`${descriptor.label}${rangeHint} (необязательно)`}
              value={typeof settings[key] === 'string' ? (settings[key] as string) : ''}
              onChangeText={(text) => setSetting(key, text)}
              placeholder="Пусто — не задано"
              keyboardType="numeric"
            />
          );
        })}

        <Button
          label={submitLabel}
          onPress={() => void submit()}
          disabled={submitting}
          style={styles.mb}
        />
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
  settingBlock: {
    marginBottom: spacing.sm,
  },
  mb: {
    marginBottom: spacing.md,
  },
});