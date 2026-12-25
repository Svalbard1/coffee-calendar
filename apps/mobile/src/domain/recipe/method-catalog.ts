/**
 * Закрытый каталог методов приготовления — данные, не код (RD-1,
 * OWNER_DECISIONS Часть 4, 2026-12-20; DOMAIN_MODEL §2.5).
 *
 * Состав: 13 методов из `design/illustration-library/coffee_calendar_catalog.json`
 * (категория `brewing_methods`; `code` = `asset_id` записи, `displayName` =
 * поле `name`, `illustrationAsset` = поле `filename` записи каталога)
 * + `brew_method_espresso` (машинный эспрессо, добавлен решением
 * владельца RD-2, 2026-12-20) — всего 14 методов.
 *
 * Правила каталога (§2.5, Р-14):
 * - новый метод добавляется разработчиком как запись каталога + дескриптор
 *   (данные), без изменения структуры кода и существующих рецептов;
 * - пользовательские методы в MVP не поддерживаются (RD-1);
 * - машинный эспрессо (`brew_method_espresso`) не смешивается с рычажным
 *   (`brew_method_manual-lever-espresso`) — это разные записи;
 * - ассет иллюстрации для `brew_method_espresso` ОТСУТСТВУЕТ (RD-2):
 *   `illustrationAsset` = null; подменять его изображением рычажной
 *   кофемашины запрещено. Запись в иллюстрационном каталоге отсутствует,
 *   поэтому displayName — реализационная метка ('Машинный эспрессо'),
 *   а не данные каталога.
 *
 * Дескрипторы `method_params` (§2.5): ключи, типы, единицы, диапазоны и
 * обязательность задаются записью каталога. В MVP дескриптор `yield_g`
 * имеют только эспрессо-подобные методы; у остальных 12 — пустой набор
 * (хватает общих параметров Recipe: вода, время, температура, помол).
 * Мягкие legacy-диапазоны не блокируют сохранение (§2.5) — в каталоге их нет.
 *
 * Неизменяемость: каталог заморожен глубоко — массив, каждая запись,
 * объект `params` и каждый дескриптор параметра; типы readonly.
 * `getBrewMethod`/`listBrewMethods` не отдают изменяемых ссылок на
 * внутреннее состояние каталога (защита от изменения поведения валидации).
 */

/** Описание одного параметра `method_params` в дескрипторе метода. */
export interface MethodParamDescriptor {
  /** Целый диапазон значений [min, max] включительно. */
  readonly min: number;
  readonly max: number;
  /** Обязательность: в MVP все дескрипторы опциональны (legacy-принцип). */
  readonly required: boolean;
  /** Единица измерения (целые): г, мл, с, °C, bps. */
  readonly unit: 'g' | 'ml' | 's' | 'c' | 'bps';
  /** Русское описание параметра (для UI-подсказок будущих этапов). */
  readonly label: string;
}

/** Запись каталога методов. */
export interface BrewMethodDescriptor {
  /** Стабильный код метода = asset_id записи иллюстрационного каталога. */
  readonly code: string;
  /** Отображаемое имя (поле `name` иллюстрационного каталога; для espresso — реализационная метка RD-2). */
  readonly displayName: string;
  /** Путь к ассету иллюстрации (поле `filename` каталога) или null, если ассет отсутствует (RD-2). */
  readonly illustrationAsset: string | null;
  /**
   * Дескриптор `method_params`: ключи описываются данными этой записи
   * (не типом — §2.5, Р-14); пустой объект — дополнительных параметров нет.
   * Readonly: запись каталога не подлежит изменению вызывающим кодом.
   */
  readonly params: Readonly<Partial<Record<string, MethodParamDescriptor>>>;
}

/**
 * Дескриптор `yield_g` для эспрессо-подобных методов (§2.5): целые граммы,
 * 5..300, необязателен (legacy-принцип «не требовать неизмеряемых полей»).
 * Заморожен глубоко: дескриптор и его параметры — данные, не изменяемое
 * состояние (защита поведения валидации от вызывающего кода).
 */
const ESPRESSO_YIELD_PARAM: MethodParamDescriptor = Object.freeze({
  min: 5,
  max: 300,
  required: false,
  unit: 'g',
  label: 'Выход напитка, г',
});

const ESPRESSO_YIELD_DESCRIPTOR: Readonly<Partial<Record<string, MethodParamDescriptor>>> =
  Object.freeze({
    yield_g: ESPRESSO_YIELD_PARAM,
  });

/** Пустой дескриптор: метод не имеет дополнительных параметров (§2.5). */
const NO_EXTRA_PARAMS: Readonly<Partial<Record<string, MethodParamDescriptor>>> = Object.freeze(
  {},
);

/**
 * Seed-каталог: 13 методов иллюстрационного каталога + brew_method_espresso.
 * Порядок — как в иллюстрационном каталоге; espresso — в конце (добавлен RD-2).
 * Массив заморожен: каталог закрыт для пользовательского изменения (RD-1).
 */
export const BREW_METHOD_CATALOG: readonly BrewMethodDescriptor[] = Object.freeze([
  Object.freeze({
    code: 'brew_method_v60',
    displayName: 'V60 / pour-over',
    illustrationAsset: 'brewing_methods/01_v60.jpg',
    params: NO_EXTRA_PARAMS,
  }),
  Object.freeze({
    code: 'brew_method_kalita-wave',
    displayName: 'Kalita Wave',
    illustrationAsset: 'brewing_methods/02_kalita-wave.jpg',
    params: NO_EXTRA_PARAMS,
  }),
  Object.freeze({
    code: 'brew_method_chemex',
    displayName: 'Chemex',
    illustrationAsset: 'brewing_methods/03_chemex.jpg',
    params: NO_EXTRA_PARAMS,
  }),
  Object.freeze({
    code: 'brew_method_aeropress',
    displayName: 'AeroPress',
    illustrationAsset: 'brewing_methods/04_aeropress.jpg',
    params: NO_EXTRA_PARAMS,
  }),
  Object.freeze({
    code: 'brew_method_french-press',
    displayName: 'French Press',
    illustrationAsset: 'brewing_methods/05_french-press.jpg',
    params: NO_EXTRA_PARAMS,
  }),
  Object.freeze({
    code: 'brew_method_siphon',
    displayName: 'Сифон / vacuum pot',
    illustrationAsset: 'brewing_methods/06_siphon.jpg',
    params: NO_EXTRA_PARAMS,
  }),
  Object.freeze({
    code: 'brew_method_moka-pot',
    displayName: 'Мока-пот / гейзерная кофеварка',
    illustrationAsset: 'brewing_methods/07_moka-pot.jpg',
    params: NO_EXTRA_PARAMS,
  }),
  Object.freeze({
    code: 'brew_method_cezve',
    displayName: 'Турка / джезва',
    illustrationAsset: 'brewing_methods/08_cezve.jpg',
    params: NO_EXTRA_PARAMS,
  }),
  Object.freeze({
    code: 'brew_method_cold-brew',
    displayName: 'Cold brew',
    illustrationAsset: 'brewing_methods/09_cold-brew.jpg',
    params: NO_EXTRA_PARAMS,
  }),
  Object.freeze({
    code: 'brew_method_nitro-coffee',
    displayName: 'Nitro coffee',
    illustrationAsset: 'brewing_methods/10_nitro-coffee.jpg',
    params: NO_EXTRA_PARAMS,
  }),
  Object.freeze({
    code: 'brew_method_immersion-press',
    displayName: 'Иммерсионный пресс',
    illustrationAsset: 'brewing_methods/11_immersion-press.jpg',
    params: NO_EXTRA_PARAMS,
  }),
  Object.freeze({
    code: 'brew_method_drip-bag',
    displayName: 'Drip bag',
    illustrationAsset: 'brewing_methods/12_drip-bag.jpg',
    params: NO_EXTRA_PARAMS,
  }),
  Object.freeze({
    code: 'brew_method_manual-lever-espresso',
    displayName: 'Ручной рычажный эспрессо',
    illustrationAsset: 'brewing_methods/13_manual-lever-espresso.jpg',
    params: ESPRESSO_YIELD_DESCRIPTOR,
  }),
  // RD-2 (решение владельца 2026-12-20): машинный эспрессо — отдельный метод.
  // Ассет иллюстрации отсутствует (незавершённая задача); НЕ подменять.
  Object.freeze({
    code: 'brew_method_espresso',
    displayName: 'Машинный эспрессо',
    illustrationAsset: null,
    params: ESPRESSO_YIELD_DESCRIPTOR,
  }),
] as const satisfies readonly BrewMethodDescriptor[]);

/** Индекс каталога по коду (для быстрых проверок). */
const CATALOG_BY_CODE: ReadonlyMap<string, BrewMethodDescriptor> = new Map(
  BREW_METHOD_CATALOG.map((method) => [method.code, method]),
);

/**
 * Возвращает запись каталога или undefined, если код неизвестен.
 * Запись заморожена глубоко: вызывающий код не может изменить каталог
 * или поведение валидации через полученную ссылку.
 */
export function getBrewMethod(code: string): BrewMethodDescriptor | undefined {
  return CATALOG_BY_CODE.get(code);
}

/** true, если код входит в закрытый каталог (§2.5, Р-1). */
export function isKnownMethodCode(code: string): boolean {
  return CATALOG_BY_CODE.has(code);
}

/**
 * Все записи каталога: замороженная копия массива; записи глубоко
 * заморожены, изменяемых ссылок на внутреннее состояние нет.
 */
export function listBrewMethods(): readonly BrewMethodDescriptor[] {
  return Object.freeze([...BREW_METHOD_CATALOG]);
}

/** Количество методов в каталоге: 13 (иллюстрационный каталог) + espresso = 14. */
export const BREW_METHOD_COUNT = BREW_METHOD_CATALOG.length;