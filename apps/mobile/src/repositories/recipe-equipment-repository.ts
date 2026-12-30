/**
 * Repository-слой RecipeEquipment (RB-EQ1, план §3.3): связи
 * «Рецепт — Оборудование» (таблица recipe_equipment, миграция 005).
 *
 * EQ-6 (уточнение 2026-12-22): связь создаётся только если Equipment
 * активен (deleted_at IS NULL) и Recipe существует, не tombstone и
 * status = ACTIVE — проверки в одной транзакции до INSERT.
 * Частичный уникальный индекс 005 (recipe_equipment_active_pair_unique)
 * обеспечивает уникальность активной пары (recipe_id, equipment_id):
 * повторное добавление после tombstone связи — новая запись с новым ID
 * (EQ-13). Изменение связи не затрагивает recipe.version и
 * RecipeSnapshot (О-10). Физический DELETE связи невозможен —
 * триггер 005 recipe_equipment_no_physical_delete; tombstone связи
 * окончателен (EQ-10).
 */

import type { CoffeeCalendarDatabase } from '../db/database-layer';
import type { SQLiteBindParams } from '../db/types';
import type {
  Equipment,
  NewRecipeEquipmentInput,
  RecipeEquipment,
  RecipeEquipmentCreationContext,
  RecipeEquipmentMutationContext,
} from '../domain/equipment/types';
import {
  equipmentActiveForLink,
  recipeActiveForLink,
  validateNewRecipeEquipmentInput,
  validateRecipeEquipment,
  validateRecipeEquipmentCreationContext,
  validateRecipeEquipmentMutationContext,
} from '../domain/equipment/validation';
import { generateUuidV7, type RandomSource } from '../domain/recipe/uuid';
import { parseEquipmentSettings } from './equipment-repository';

/** Коды ошибок repository-слоя RecipeEquipment (конвенция errors.ts). */
export type RecipeEquipmentRepositoryErrorCode =
  | 'RECIPE_NOT_FOUND'
  | 'RECIPE_ALREADY_DELETED'
  /** Recipe в статусе ARCHIVED — EQ-6 (связь только с ACTIVE). */
  | 'RECIPE_NOT_ACTIVE'
  /** Equipment отсутствует или tombstone — EQ-6. */
  | 'EQUIPMENT_NOT_ACTIVE'
  /** Активная пара (recipe_id, equipment_id) уже существует (EQ-13). */
  | 'RECIPE_EQUIPMENT_ACTIVE_PAIR_EXISTS'
  | 'RECIPE_EQUIPMENT_NOT_FOUND'
  | 'RECIPE_EQUIPMENT_ALREADY_DELETED';

/** Типизированная ошибка repository-слоя RecipeEquipment. */
export class RecipeEquipmentRepositoryError extends Error {
  readonly code: RecipeEquipmentRepositoryErrorCode;

  constructor(code: RecipeEquipmentRepositoryErrorCode, message: string) {
    super(message);
    this.name = 'RecipeEquipmentRepositoryError';
    this.code = code;
  }
}

export interface RecipeEquipmentRepositoryOptions {
  readonly db: CoffeeCalendarDatabase;
  readonly randomSource: RandomSource;
  /** Источник текущего времени (UTC ISO 8601); по умолчанию new Date(). */
  readonly nowIso?: () => string;
}

const SELECT_RECIPE_FOR_LINK_SQL =
  'SELECT id, status, deleted_at FROM recipe WHERE id = ?';

const SELECT_EQUIPMENT_FOR_LINK_SQL =
  'SELECT id, type_code, name, manufacturer, model, purchased_at, notes,'
  + ' settings, version, created_at, updated_at, deleted_at'
  + ' FROM equipment WHERE id = ?';

/** Активная пара (recipe_id, equipment_id) — EQ-13. */
const SELECT_ACTIVE_PAIR_SQL =
  'SELECT id FROM recipe_equipment'
  + ' WHERE recipe_id = ? AND equipment_id = ? AND deleted_at IS NULL';

const INSERT_RECIPE_EQUIPMENT_SQL =
  'INSERT INTO recipe_equipment'
  + ' (id, recipe_id, equipment_id, version, created_at, updated_at, deleted_at)'
  + ' VALUES (?, ?, ?, ?, ?, ?, ?)';

const SELECT_LINK_BY_ID_SQL =
  'SELECT id, recipe_id, equipment_id, version, created_at, updated_at, deleted_at'
  + ' FROM recipe_equipment WHERE id = ?';

const UPDATE_LINK_SQL =
  'UPDATE recipe_equipment SET version = ?, updated_at = ?, deleted_at = ?'
  + ' WHERE id = ?';

/**
 * EQ-15: активные связи рецепта с атрибутами equipment ВКЛЮЧАЯ
 * tombstone-оборудование (флаг equipmentDeleted) — данные для
 * отображения «Удалено» (UI — RB-EQ2). Порядок детерминирован:
 * type_code ASC, name ASC, link id ASC.
 */
const LIST_ACTIVE_BY_RECIPE_SQL =
  'SELECT l.id AS link_id, l.recipe_id AS link_recipe_id,'
  + ' l.equipment_id AS link_equipment_id, l.version AS link_version,'
  + ' l.created_at AS link_created_at, l.updated_at AS link_updated_at,'
  + ' l.deleted_at AS link_deleted_at,'
  + ' e.id, e.type_code, e.name, e.manufacturer, e.model, e.purchased_at,'
  + ' e.notes, e.settings, e.version AS equipment_version,'
  + ' e.created_at AS equipment_created_at,'
  + ' e.updated_at AS equipment_updated_at,'
  + ' e.deleted_at AS equipment_deleted_at'
  + ' FROM recipe_equipment l'
  + ' JOIN equipment e ON e.id = l.equipment_id'
  + ' WHERE l.recipe_id = ? AND l.deleted_at IS NULL'
  + ' ORDER BY e.type_code ASC, e.name ASC, l.id ASC';

/** Активные связи оборудования (deleted_at IS NULL), chronology + id. */
const LIST_ACTIVE_BY_EQUIPMENT_SQL =
  'SELECT id, recipe_id, equipment_id, version, created_at, updated_at, deleted_at'
  + ' FROM recipe_equipment'
  + ' WHERE equipment_id = ? AND deleted_at IS NULL'
  + ' ORDER BY created_at ASC, id ASC';

/** Строка таблицы recipe_equipment (для tombstone/чтения связи). */
type RecipeEquipmentRow = RecipeEquipment;

/**
 * Строка JOIN-выборки EQ-15: атрибуты связи (link_*) + атрибуты
 * equipment (без префикса, equipment_version/created_at/updated_at/
 * deleted_at — с префиксом equipment_* во избежание коллизий).
 */
type RecipeEquipmentLinkRow = {
  link_id: string;
  link_recipe_id: string;
  link_equipment_id: string;
  link_version: number;
  link_created_at: string;
  link_updated_at: string;
  link_deleted_at: string | null;
  id: string;
  type_code: string;
  name: string;
  manufacturer: string | null;
  model: string | null;
  purchased_at: string | null;
  notes: string | null;
  settings: string | null;
  equipment_version: number;
  equipment_created_at: string;
  equipment_updated_at: string;
  equipment_deleted_at: string | null;
};

/**
 * Представление связи RecipeEquipment с атрибутами equipment (EQ-15):
 * tombstone-оборудование входит в выборку с флагом equipmentDeleted —
 * UI показывает «Удалено» (RB-EQ2).
 */
export interface RecipeEquipmentLinkView {
  readonly link: RecipeEquipment;
  readonly equipment: Equipment;
  readonly equipmentDeleted: boolean;
}

/** Гидратация строки связи с доменной валидацией. */
function rowToRecipeEquipment(row: RecipeEquipmentRow): RecipeEquipment {
  const link: RecipeEquipment = { ...row };
  validateRecipeEquipment(link);
  return link;
}

/** Гидратация JOIN-строки (EQ-15) с валидацией связи и equipment. */
function rowToLinkView(row: RecipeEquipmentLinkRow): RecipeEquipmentLinkView {
  const link = rowToRecipeEquipment({
    id: row.link_id,
    recipe_id: row.link_recipe_id,
    equipment_id: row.link_equipment_id,
    version: row.link_version,
    created_at: row.link_created_at,
    updated_at: row.link_updated_at,
    deleted_at: row.link_deleted_at,
  });
  const equipment: Equipment = {
    id: row.id,
    type_code: row.type_code as Equipment['type_code'],
    name: row.name,
    manufacturer: row.manufacturer,
    model: row.model,
    purchased_at: row.purchased_at,
    notes: row.notes,
    settings: parseEquipmentSettings(row.settings, row.id),
    version: row.equipment_version,
    created_at: row.equipment_created_at,
    updated_at: row.equipment_updated_at,
    deleted_at: row.equipment_deleted_at,
  };
  return { link, equipment, equipmentDeleted: row.equipment_deleted_at !== null };
}

/**
 * Repository-слой RecipeEquipment: связи «Рецепт — Оборудование»
 * (класс A). Все мутации атомарны; UUIDv7 и время — repository-слой.
 * EQ-6: связь создаётся только с активным Equipment и активным
 * (не tombstone, status ACTIVE) Recipe — проверки до INSERT в одной
 * транзакции. Изменение связи не затрагивает recipe.version и
 * RecipeSnapshot (О-10). Физический DELETE невозможен (триггер 005).
 */
export class RecipeEquipmentRepository {
  private readonly db: CoffeeCalendarDatabase;

  private readonly randomSource: RandomSource;

  private readonly nowIso: () => string;

  constructor(options: RecipeEquipmentRepositoryOptions) {
    this.db = options.db;
    this.randomSource = options.randomSource;
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
  }

  /**
   * Создание связи Recipe — Equipment: EQ-6 (Equipment активен; Recipe
   * существует, не tombstone, status ACTIVE); конфликт активной пары —
   * RECIPE_EQUIPMENT_ACTIVE_PAIR_EXISTS (EQ-13: частичный уникальный
   * индекс 005 — уникальность среди активных связей; повторное
   * добавление после tombstone связи — новая запись с новым ID).
   * version = 1, created_at = updated_at, deleted_at = NULL (класс A).
   */
  async createRecipeEquipment(
    input: NewRecipeEquipmentInput,
  ): Promise<RecipeEquipment> {
    validateNewRecipeEquipmentInput(input);

    return this.db.transaction(async (scope) => {
      // EQ-6: Recipe существует, не tombstone, status = ACTIVE.
      const recipeRow = await scope.getFirstAsync<{
        id: string;
        status: string;
        deleted_at: string | null;
      }>(SELECT_RECIPE_FOR_LINK_SQL, [input.recipe_id]);
      if (recipeRow === null) {
        throw new RecipeEquipmentRepositoryError(
          'RECIPE_NOT_FOUND',
          `recipe '${input.recipe_id}' не найдено`,
        );
      }
      if (recipeRow.deleted_at !== null) {
        throw new RecipeEquipmentRepositoryError(
          'RECIPE_ALREADY_DELETED',
          'recipe: tombstone-запись не принимает связи (О-1/EQ-10)',
        );
      }
      if (!recipeActiveForLink(recipeRow)) {
        throw new RecipeEquipmentRepositoryError(
          'RECIPE_NOT_ACTIVE',
          'recipe: связь создаётся только со статусом ACTIVE (EQ-6)',
        );
      }

      // EQ-6: Equipment существует и активен (deleted_at IS NULL).
      const equipmentRow = await scope.getFirstAsync<{
        id: string;
        deleted_at: string | null;
      }>(SELECT_EQUIPMENT_FOR_LINK_SQL, [input.equipment_id]);
      if (equipmentRow === null || !equipmentActiveForLink(equipmentRow)) {
        throw new RecipeEquipmentRepositoryError(
          'EQUIPMENT_NOT_ACTIVE',
          'equipment: связь создаётся только с активным Equipment (EQ-6)',
        );
      }

      // EQ-13: активная пара уникальна (индекс 005 — вторая линия защиты).
      const existingPair = await scope.getFirstAsync<{ id: string }>(
        SELECT_ACTIVE_PAIR_SQL,
        [input.recipe_id, input.equipment_id],
      );
      if (existingPair !== null) {
        throw new RecipeEquipmentRepositoryError(
          'RECIPE_EQUIPMENT_ACTIVE_PAIR_EXISTS',
          'активная связь recipe-equipment уже существует (EQ-13)',
        );
      }

      const recipeEquipmentId = await generateUuidV7(this.randomSource);
      const nowIso = this.nowIso();
      validateRecipeEquipmentCreationContext({
        recipeEquipmentId,
        nowIso,
      });

      const link: RecipeEquipment = {
        id: recipeEquipmentId,
        recipe_id: input.recipe_id,
        equipment_id: input.equipment_id,
        version: 1,
        created_at: nowIso,
        updated_at: nowIso,
        deleted_at: null,
      };
      validateRecipeEquipment(link);

      await scope.runAsync(INSERT_RECIPE_EQUIPMENT_SQL, [
        link.id,
        link.recipe_id,
        link.equipment_id,
        link.version,
        link.created_at,
        link.updated_at,
        link.deleted_at,
      ]);
      return link;
    });
  }

  /**
   * Tombstone связи (deleted_at = текущее время): окончателен
   * (EQ-10/EQ-13); повторный tombstone — RECIPE_EQUIPMENT_ALREADY_DELETED.
   * version инкрементируется. Физический DELETE невозможен (триггер 005).
   */
  async tombstoneRecipeEquipment(id: string): Promise<RecipeEquipment> {
    return this.db.transaction(async (scope) => {
      const row = await scope.getFirstAsync<RecipeEquipmentRow>(
        SELECT_LINK_BY_ID_SQL,
        [id],
      );
      if (row === null) {
        throw new RecipeEquipmentRepositoryError(
          'RECIPE_EQUIPMENT_NOT_FOUND',
          `связь recipe_equipment '${id}' не найдена`,
        );
      }
      const current = rowToRecipeEquipment(row);
      if (current.deleted_at !== null) {
        throw new RecipeEquipmentRepositoryError(
          'RECIPE_EQUIPMENT_ALREADY_DELETED',
          'связь: tombstone уже установлен (EQ-10, восстановление не поддерживается)',
        );
      }
      const nowIso = this.nowIso();
      validateRecipeEquipmentMutationContext({ nowIso });
      const deleted: RecipeEquipment = {
        ...current,
        version: current.version + 1,
        updated_at: nowIso,
        deleted_at: nowIso,
      };
      validateRecipeEquipment(deleted);
      await scope.runAsync(UPDATE_LINK_SQL, [
        deleted.version,
        deleted.updated_at,
        deleted.deleted_at,
        deleted.id,
      ]);
      return deleted;
    });
  }

  /**
   * EQ-15: активные связи рецепта с атрибутами equipment ВКЛЮЧАЯ
   * tombstone-оборудование (equipmentDeleted = true — UI показывает
   * «Удалено», RB-EQ2). Порядок детерминирован: type_code ASC,
   * name ASC, link id ASC.
   */
  async listActiveByRecipe(recipeId: string): Promise<RecipeEquipmentLinkView[]> {
    const rows = await this.db.getAll<RecipeEquipmentLinkRow>(
      LIST_ACTIVE_BY_RECIPE_SQL,
      [recipeId],
    );
    return rows.map(rowToLinkView);
  }

  /**
   * Активные связи equipment (deleted_at IS NULL связи), хронологический
   * порядок (created_at ASC, id ASC): для списка рецептов, использующих
   * оборудование (RB-EQ2). Tombstone-связи не входят.
   */
  async listActiveByEquipment(equipmentId: string): Promise<RecipeEquipment[]> {
    const rows = await this.db.getAll<RecipeEquipmentRow>(
      LIST_ACTIVE_BY_EQUIPMENT_SQL,
      [equipmentId],
    );
    return rows.map(rowToRecipeEquipment);
  }
}