/**
 * Доменные типы Equipment (RB-EQ1, утверждён владельцем 2026-12-30;
 * план /tmp/coffee-calendar-rb-eq1-plan.md §3.2;
 * docs/domain/EQUIPMENT_PROPOSAL.md §4 (Equipment, RecipeEquipment,
 * каталог типов, settings-дескрипторы), §5 (О-1…О-14), §12.1 (EQ-1…EQ-15)).
 *
 * Equipment — единица оборудования (класс A): tombstone deleted_at
 * (О-1/EQ-10, восстановление не поддерживается), физическое удаление
 * запрещено триггером 005; type_code неизменяем с момента создания
 * (О-14/EQ-12) — update-вход не содержит type_code; settings —
 * JSON-объект, валидируется дескриптором типа (О-3/EQ-7);
 * purchased_at — календарная дата YYYY-MM-DD (Q4: сознательное
 * отступление от И-14, зафиксировано в комментарии миграции 005).
 *
 * RecipeEquipment — связь «рецепт ↔ оборудование» (класс A, EQ-6/О-10):
 * самостоятельная сущность вне агрегата Recipe; изменение связи не
 * трогает recipe.version/RecipeSnapshot; tombstone Recipe не
 * каскадирует; активная уникальность пары (EQ-13, вариант B).
 */

/**
 * Коды типов оборудования (закрытый seed-каталог, Q2/EQ-1/EQ-2:
 * пользовательские типы не поддерживаются; состав каталога — данные
 * релиза, RD-1; проверка кода — доменный слой, О-2).
 */
export type EquipmentTypeCode = 'coffee_machine' | 'grinder' | 'other_equipment';

/**
 * Значение settings-параметра (О-3/EQ-7): boolean или целое число
 * (диапазоны задаются дескриптором типа — данных каталога, не кода).
 */
export type EquipmentSettingsValue = boolean | number;

/**
 * Вход settings-параметров Equipment: map «ключ дескриптора → значение».
 * Ключи вне дескриптора типа отклоняются (О-3: неизвестный ключ —
 * ошибка); для other_equipment дескриптор пуст — settings обязан быть
 * пустым map (или null/absent).
 */
export type EquipmentSettingsInput = Readonly<
  Partial<Record<string, EquipmentSettingsValue>>
>;

/** Settings Equipment, гидратированный из JSON-колонки. */
export type EquipmentSettings = EquipmentSettingsInput;

/**
 * Дескриптор одного settings-ключа типа оборудования (О-3/EQ-11
 * направление A; Q3 — минимальный состав). Дескрипторы — данные
 * каталога (type-catalog.ts), не программная логика типов.
 */
export interface EquipmentSettingsDescriptor {
  /** Тип значения: boolean или целое число. */
  readonly type: 'boolean' | 'integer';
  /** Обязательность: в MVP все дескрипторы опциональны (Q3). */
  readonly required: boolean;
  /** Целый диапазон [min, max] включительно (только integer; опционально). */
  readonly min?: number;
  readonly max?: number;
  /** Русское описание ключа (для UI-подсказок будущих этапов). */
  readonly label: string;
}

/**
 * Запись каталога типов оборудования (Q2): код, отображаемое имя,
 * illustration_asset_id (null у всех типов в MVP — RD-2, §12.3 п.7),
 * дескриптор settings (ключи, типы, диапазоны, обязательность — Q3).
 */
export interface EquipmentTypeCatalogEntry {
  /** Стабильный код типа (EquipmentTypeCode). */
  readonly code: EquipmentTypeCode;
  /** Отображаемое имя (Q2: «Кофемашина», «Кофемолка», «Прочее оборудование»). */
  readonly display_name: string;
  /**
   * Идентификатор ассета иллюстрации типа; null у всех типов в MVP
   * (RD-2: иллюстрации только из реально существующих файлов; привязка
   * «тип → ассет» отложена, §12.3 п.7; EQ-11 п.7: asset-файлы вне среза).
   */
  readonly illustration_asset_id: string | null;
  /** Дескриптор settings: ключи, типы, диапазоны, обязательность (О-3, Q3). */
  readonly settings: Readonly<
    Partial<Record<string, EquipmentSettingsDescriptor>>
  >;
}

/**
 * Единица оборудования (класс A, §4.1). deleted_at = NULL — запись
 * активна; непустое deleted_at — tombstone (О-1/EQ-10): восстановление
 * не поддерживается, физическое удаление запрещено триггером 005.
 * type_code неизменяем (О-14/EQ-12); version — монотонный счётчик >= 1.
 */
export interface Equipment {
  /** UUIDv7, задаётся клиентом (N-9). */
  readonly id: string;
  /** Код типа из каталога (О-2); неизменяем (О-14/EQ-12). */
  readonly type_code: EquipmentTypeCode;
  /** Обязательная пользовательская метка, не уникальна (Q5). */
  readonly name: string;
  /** Производитель (nullable). */
  readonly manufacturer: string | null;
  /** Модель (nullable). */
  readonly model: string | null;
  /**
   * Дата покупки, календарная дата YYYY-MM-DD (Q4 — сознательное
   * отступление от И-14: дата покупки не привязана к таймзоне;
   * round-trip Y/M/D проверяется доменным слоем).
   */
  readonly purchased_at: string | null;
  /** Примечание (nullable). */
  readonly notes: string | null;
  /** Settings по дескриптору типа (О-3) или null. */
  readonly settings: EquipmentSettings | null;
  /** Монотонный счётчик версий >= 1 (класс A). */
  readonly version: number;
  /** Время создания, UTC ISO 8601 (И-14). */
  readonly created_at: string;
  /** Время последней мутации, UTC ISO 8601 (И-14). */
  readonly updated_at: string;
  /** Tombstone: NULL — активна; иначе UTC ISO 8601 удаления (О-1/EQ-10). */
  readonly deleted_at: string | null;
}

/**
 * Связь «рецепт ↔ оборудование» (класс A, EQ-6/О-10): самостоятельная
 * сущность вне агрегата Recipe. Создание связи — только при активном
 * Equipment и Recipe со status = ACTIVE (EQ-6, проверяется
 * repository-слоем до INSERT); tombstone Recipe связь не каскадирует;
 * активная уникальность пары (EQ-13): частичный уникальный индекс
 * recipe_equipment_active_pair_unique WHERE deleted_at IS NULL.
 */
export interface RecipeEquipment {
  /** UUIDv7, задаётся клиентом (N-9). */
  readonly id: string;
  /** Рецепт, к которому привязано оборудование (UUIDv7, FK → recipe). */
  readonly recipe_id: string;
  /** Оборудование, привязанное к рецепту (UUIDv7, FK → equipment). */
  readonly equipment_id: string;
  /** Монотонный счётчик версий >= 1 (класс A). */
  readonly version: number;
  /** Время создания связи, UTC ISO 8601 (И-14). */
  readonly created_at: string;
  /** Время последней мутации, UTC ISO 8601 (И-14). */
  readonly updated_at: string;
  /** Tombstone: NULL — связь активна; иначе UTC ISO 8601 (EQ-13). */
  readonly deleted_at: string | null;
}

/**
 * View-связи «приготовление ↔ оборудование» для чтения (RB-EQ3):
 * результат listByBrewSession (JOIN brew_session_equipment + equipment).
 * Показывает ТЕКУЩЕЕ оборудование (name/type_code/manufacturer/model) и
 * tombstone-флаг deleted_at для бейджа «Удалено» (EQ-9): tombstone
 * equipment связь не удаляет, поэтому строка видна с deleted_at !== null.
 * settings_snapshot в view НЕ включается (EQ-8: UI показывает текущие
 * атрибуты, а не снимок на момент создания). ORDER BY id связи (порядок
 * вставки).
 */
export interface BrewSessionEquipmentLinkView {
  /** UUID equipment, использованного при создании сессии. */
  readonly equipment_id: string;
  /** Текущее имя equipment (nullable-поля как у Equipment). */
  readonly name: string;
  /** Текущий код типа equipment (для отображаемого имени через каталог). */
  readonly type_code: EquipmentTypeCode;
  /** Текущий производитель equipment; null — не указан. */
  readonly manufacturer: string | null;
  /** Текущая модель equipment; null — не указана. */
  readonly model: string | null;
  /** Tombstone equipment: NULL — активно; иначе UTC ISO 8601 (бейдж «Удалено», EQ-9). */
  readonly deleted_at: string | null;
}

/**
 * Вход создания Equipment: id/version/created_at/updated_at/deleted_at
 * задаёт repository-слой через контекст создания (UUIDv7 + время).
 * type_code — из каталога (О-2); name — обязательная метка (Q5);
 * manufacturer/model/purchased_at/notes/settings — nullable (Q4:
 * purchased_at — календарная дата YYYY-MM-DD).
 */
export interface NewEquipmentInput {
  readonly type_code: EquipmentTypeCode;
  readonly name: string;
  readonly manufacturer?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly purchased_at?: string | null | undefined;
  readonly notes?: string | null | undefined;
  readonly settings?: EquipmentSettingsInput | null | undefined;
}

/** Контекст создания Equipment: идентификатор и время задаёт repository. */
export interface EquipmentCreationContext {
  readonly equipmentId: string;
  readonly nowIso: string;
}

/**
 * Вход обновления Equipment: изменяются только name/manufacturer/
 * model/purchased_at/notes/settings (план §3.3); type_code НЕ
 * принимается (О-14/EQ-12: неизменяем с момента создания);
 * version/updated_at увеличивает repository-слой через lifecycle.
 * undefined — поле не изменяется; null — очистить (nullable-поля).
 */
export interface EquipmentUpdateInput {
  readonly name?: string | undefined;
  readonly manufacturer?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly purchased_at?: string | null | undefined;
  readonly notes?: string | null | undefined;
  readonly settings?: EquipmentSettingsInput | null | undefined;
}

/** Контекст мутации Equipment (update/tombstone): время задаёт repository. */
export interface EquipmentMutationContext {
  readonly nowIso: string;
}

/**
 * Вход создания связи «рецепт ↔ оборудование» (EQ-6): условия
 * создания (Equipment активен; Recipe существует, не tombstone,
 * status = ACTIVE) проверяет repository-слой до INSERT; доменный
 * слой проверяет формат UUIDv7 обоих идентификаторов.
 */
export interface NewRecipeEquipmentInput {
  readonly recipe_id: string;
  readonly equipment_id: string;
}

/** Контекст создания связи: идентификатор и время задаёт repository. */
export interface RecipeEquipmentCreationContext {
  readonly recipeEquipmentId: string;
  readonly nowIso: string;
}

/** Контекст мутации связи (tombstone): время задаёт repository. */
export interface RecipeEquipmentMutationContext {
  readonly nowIso: string;
}