/**
 * Типы домена Recipe (DOMAIN_MODEL.md §§2.3–2.8, baseline RB-1, 2026-12-25).
 *
 * Чистые типы данных без зависимостей от DB/UI. Все количества — целые
 * (RD-B1 / UP-1 / UP-2: масса в целых граммах, температура в целых °C,
 * float запрещён). UTC-время — ISO-8601 строки с суффиксом 'Z' (P-6/И-14).
 *
 * RecipeSnapshot в этом срезе НЕ создаётся: §2.7 определяет только границу;
 * снимок проектируется вместе с BrewSession (следующая задача).
 */

/** Статус жизненного цикла рецепта (§2.3, §2.6, Р-8). */
export type RecipeStatus = 'ACTIVE' | 'ARCHIVED';

/** Тип компонента состава (§2.4; расширяемый enum — только добавлением). */
export type IngredientType = 'COFFEE' | 'MILK' | 'OTHER';

/** Единица измерения количества компонента (§2.4, Р-4). */
export type IngredientUnit = 'G' | 'ML';

/** Помол рецепта (§2.3; фактические настройки кофемолки — другой домен). */
export type GrindSize = 'FINE' | 'MEDIUM_FINE' | 'MEDIUM' | 'MEDIUM_COARSE' | 'COARSE';

/**
 * Параметры, специфичные для метода (§2.3, §2.5).
 *
 * Тип data-driven: ключи и диапазоны значений описываются дескриптором
 * метода в каталоге (method-catalog.ts), а не формой TypeScript. Runtime-
 * валидация (`validateMethodParams`) проверяет наличие ключа в дескрипторе
 * метода и значение по его границам; новый параметр добавляется записью
 * каталога без изменения этого типа (§2.5, Р-14).
 *
 * В MVP единственный описанный ключ — `yield_g` (целые граммы 5..300,
 * необязательно) у эспрессо-подобных методов (`brew_method_manual-lever-espresso`,
 * `brew_method_espresso`); остальные методы дополнительных параметров не
 * имеют (§2.5). Значения — целые в безопасном диапазоне JS number
 * (RD-B1/UP-1: float запрещён).
 */
export type RecipeMethodParams = Readonly<Partial<Record<string, number>>>;

/**
 * Компонент состава рецепта (§2.4). Часть агрегата `Recipe` (Р-9):
 * отдельного жизненного цикла/версий нет; правка состава = изменение Recipe.
 *
 * Количество кофе НЕ хранится (Р-4): граммы COFFEE-компонента выводятся из
 * `dose_per_serving_g × share_bps / 10000` (распределение — за BrewSession,
 * Р-13; в этом домене расчёты не выполняются).
 */
export interface RecipeIngredient {
  /** Тип компонента: COFFEE / MILK / OTHER (обязателен). */
  ingredient_type: IngredientType;
  /** Текстовая подсказка («Эфиопия натуральная»), не ссылка на партию (§2.4, Р-10). */
  label?: string;
  /** Доля в basis points; обязателен для COFFEE, запрещён для MILK/OTHER (§2.4, Р-3/Р-4). */
  share_bps?: number;
  /** Количество; обязательно для MILK/OTHER (целое ≥ 1), запрещено для COFFEE (§2.4, Р-4). */
  quantity?: number;
  /** Единица количества; обязательна для MILK/OTHER: G | ML (§2.4, Р-4). */
  unit?: IngredientUnit;
  /** Позиция в составе: целое ≥ 1, уникальна в рецепте (§2.4). */
  position: number;
}

/**
 * Рецепт — пользовательский агрегат (§2.3). Класс A (§2.2, Р-7): каждое
 * изменение инкрементирует `version` (монотонный служебный счётчик, НЕ
 * RecipeVersion — N-15) и обновляет `updated_at`; удаление — только
 * tombstone `deleted_at`, физическое удаление запрещено.
 *
 * Рецепт не содержит ссылок на CoffeeLot/покупку (Р-10), оборудования,
 * финансовых полей, `drink_type`, структурированных шагов (RD-3) и оценок.
 */
export interface Recipe {
  /** UUIDv7, задаётся устройством при создании (§2.3). */
  id: string;
  /** Название; непустое; уникальность не требуется (§2.3). */
  name: string;
  /** Метод приготовления — код из закрытого каталога (§2.5, Р-1, RD-1). */
  method_code: string;
  /** Доза кофе на порцию, целые граммы ≥ 1 (§2.3, Р-6). */
  dose_per_serving_g: number;
  /** Статус жизненного цикла (§2.6, Р-8). */
  status: RecipeStatus;
  /** UTC ISO-8601 ('Z'), дата создания (§2.3, P-6/И-14). */
  created_at: string;
  /** UTC ISO-8601 ('Z'), дата последнего изменения (§2.3, Р-7). */
  updated_at: string;
  /** Монотонный счётчик класса A; при создании = 1 (§2.2, §2.6). */
  version: number;
  /** Краткое описание (§2.3, необязательно). */
  description?: string;
  /** Типовое число порций, целое ≥ 1 (§2.3, необязательно). */
  default_servings?: number;
  /** Целевой объём воды на порцию, целые мл ≥ 1 (§2.3, необязательно). */
  water_ml?: number;
  /** Целевая длительность приготовления, целые секунды ≥ 1 (§2.3, необязательно). */
  brew_time_s?: number;
  /** Целевая температура воды, целые °C 0..100 (§2.3, Р-6, UP-2). */
  water_temp_c?: number;
  /** Помол рецепта (§2.3, необязательно). */
  grind_size?: GrindSize;
  /** Параметры метода; сериализуются JSON, валидируются дескриптором (§2.5). */
  method_params?: RecipeMethodParams;
  /** Свободные заметки (§2.3, RD-3; структурированные шаги не реализуются). */
  notes?: string;
  /** Tombstone удаления: UTC ISO-8601 или null (§2.2, §2.6, Р-7). */
  deleted_at: string | null;
  /** Состав рецепта: ≥ 1 COFFEE-компонент, Σ share_bps = 10000 (§2.4, Р-2/Р-3). */
  ingredients: RecipeIngredient[];
}

/**
 * Входные данные создания рецепта (§2.6 «Создание»): id, version, status,
 * created_at/updated_at задаёт слой хранения; домен валидирует состав и
 * атрибуты. `ingredients` обязателен и проходит те же инварианты, что и
 * сохранённый состав.
 */
export interface NewRecipeInput {
  name: string;
  method_code: string;
  dose_per_serving_g: number;
  description?: string;
  default_servings?: number;
  water_ml?: number;
  brew_time_s?: number;
  water_temp_c?: number;
  grind_size?: GrindSize;
  method_params?: RecipeMethodParams;
  notes?: string;
  ingredients: RecipeIngredient[];
}

/**
 * Правка атрибутов рецепта (§2.6 «Редактирование»): version + 1 и
 * updated_at выполняются доменной функцией; отсутствующие поля не меняются.
 * Замена состава передаётся отдельно (атомарно — repository).
 */
export interface RecipeAttributeChanges {
  name?: string;
  method_code?: string;
  dose_per_serving_g?: number;
  description?: string | null;
  default_servings?: number | null;
  water_ml?: number | null;
  brew_time_s?: number | null;
  water_temp_c?: number | null;
  grind_size?: GrindSize | null;
  method_params?: RecipeMethodParams | null;
  notes?: string | null;
}