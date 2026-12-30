/**
 * Закрытый seed-каталог типов Equipment — данные, не код (Q2/EQ-1/EQ-2,
 * OWNER_DECISIONS Часть 5; requirements.md §2.4 — источник состава).
 *
 * Состав (Q2, утверждено владельцем 2026-12-30): 3 типа —
 * `coffee_machine` («Кофемашина»), `grinder` («Кофемолка»),
 * `other_equipment` («Прочее оборудование»); пользовательские типы
 * не поддерживаются (EQ-2); новый тип добавляется разработчиком как
 * запись каталога + дескриптор (данные), без изменения структуры кода
 * (аналогия Р-14 каталога методов).
 *
 * Иллюстрации (Q2/RD-2, §12.3 п.7): `illustration_asset_id = null`
 * у всех типов в MVP — привязка «тип → конкретный ассет»
 * семантически спорна и отложена вместе с проверкой asset-файлов;
 * asset-файлы и ссылки на них вне среза RB-EQ1 (EQ-11 п.7).
 *
 * Settings-дескрипторы (Q3, EQ-11 направление A; О-3): ключи, типы,
 * диапазоны и обязательность задаются записью каталога — это данные,
 * а не программная логика типов:
 * - `coffee_machine`: `steam_wand` (boolean, optional);
 * - `grinder`: `grind_steps` (integer >= 1, optional),
 *   `calibration_offset` (integer, optional);
 * - `other_equipment`: ключей нет — settings обязан быть пустым map.
 *
 * Неизменяемость: каталог заморожен глубоко — массив, каждая запись,
 * объект дескрипторов settings и каждый дескриптор; типы readonly.
 * `getEquipmentType`/`listEquipmentTypes` не отдают изменяемых ссылок
 * на внутреннее состояние каталога (защита от изменения поведения
 * валидации вызывающим кодом).
 */

import type {
  EquipmentSettingsDescriptor,
  EquipmentTypeCatalogEntry,
  EquipmentTypeCode,
} from './types';

/** Дескриптор `steam_wand` (Q3): boolean, optional. */
const STEAM_WAND_DESCRIPTOR: EquipmentSettingsDescriptor = Object.freeze({
  type: 'boolean',
  required: false,
  label: 'Паровая wand (насадочный капучинатор)',
});

/** Дескриптор `grind_steps` (Q3): integer >= 1, optional. */
const GRIND_STEPS_DESCRIPTOR: EquipmentSettingsDescriptor = Object.freeze({
  type: 'integer',
  required: false,
  min: 1,
  label: 'Число ступеней помола',
});

/** Дескриптор `calibration_offset` (Q3): integer, optional (без диапазона). */
const CALIBRATION_OFFSET_DESCRIPTOR: EquipmentSettingsDescriptor = Object.freeze({
  type: 'integer',
  required: false,
  label: 'Смещение калибровки (деление помола)',
});

/** Пустой дескриптор settings: тип не имеет settings-ключей (Q3). */
const NO_SETTINGS_DESCRIPTORS: Readonly<
  Partial<Record<string, EquipmentSettingsDescriptor>>
> = Object.freeze({});

const COFFEE_MACHINE_SETTINGS: Readonly<
  Partial<Record<string, EquipmentSettingsDescriptor>>
> = Object.freeze({
  steam_wand: STEAM_WAND_DESCRIPTOR,
});

const GRINDER_SETTINGS: Readonly<
  Partial<Record<string, EquipmentSettingsDescriptor>>
> = Object.freeze({
  grind_steps: GRIND_STEPS_DESCRIPTOR,
  calibration_offset: CALIBRATION_OFFSET_DESCRIPTOR,
});

/**
 * Seed-каталог типов оборудования (Q2): порядок — как в requirements.md
 * §2.4 (кофемашина, кофемолка, прочее). Массив заморожен: каталог
 * закрыт для пользовательского изменения (EQ-2); illustration_asset_id
 * = null у всех типов в MVP (RD-2, §12.3 п.7).
 */
export const EQUIPMENT_TYPE_CATALOG: readonly EquipmentTypeCatalogEntry[] = Object.freeze([
  Object.freeze({
    code: 'coffee_machine' as EquipmentTypeCode,
    display_name: 'Кофемашина',
    illustration_asset_id: null,
    settings: COFFEE_MACHINE_SETTINGS,
  }),
  Object.freeze({
    code: 'grinder' as EquipmentTypeCode,
    display_name: 'Кофемолка',
    illustration_asset_id: null,
    settings: GRINDER_SETTINGS,
  }),
  Object.freeze({
    code: 'other_equipment' as EquipmentTypeCode,
    display_name: 'Прочее оборудование',
    illustration_asset_id: null,
    settings: NO_SETTINGS_DESCRIPTORS,
  }),
]);

/** Коды типов каталога (для проверок и списков UI-подсказок будущих этапов). */
const CATALOG_CODES: readonly EquipmentTypeCode[] = Object.freeze(
  EQUIPMENT_TYPE_CATALOG.map((entry) => entry.code),
);

/**
 * Запись каталога по коду типа или undefined (образец getBrewMethod).
 * Возвращает замороженную запись — изменение вызывающим кодом
 * внутреннего состояния каталога невозможно (защита поведения
 * валидации от изменяющего кода).
 */
export function getEquipmentType(
  code: string,
): EquipmentTypeCatalogEntry | undefined {
  return EQUIPMENT_TYPE_CATALOG.find((entry) => entry.code === code);
}

/**
 * Проверка кода типа по каталогу (О-2): true только для кодов
 * встроенного seed-каталога (Q2). Пользовательские типы не
 * поддерживаются (EQ-2) — код вне каталога отклоняется валидацией.
 */
export function isEquipmentTypeCode(value: unknown): value is EquipmentTypeCode {
  return (
    typeof value === 'string' &&
    CATALOG_CODES.includes(value as EquipmentTypeCode)
  );
}

/**
 * Список типов каталога (для списков UI-подсказок будущих этапов).
 * Возвращает замороженный массив — изменение вызывающим кодом
 * внутреннее состояние каталога невозможно (защита поведения
 * валидации).
 */
export function listEquipmentTypes(): readonly EquipmentTypeCatalogEntry[] {
  return EQUIPMENT_TYPE_CATALOG;
}

/** Количество типов в каталоге (стабильная константа для тестов). */
export const EQUIPMENT_TYPE_COUNT = EQUIPMENT_TYPE_CATALOG.length;