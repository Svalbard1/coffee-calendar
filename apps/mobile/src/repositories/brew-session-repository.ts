/**
 * Repository Layer для BrewSession-среза (RB-BS1, утверждён 2026-12-25;
 * план /tmp/coffee-calendar-stage-brew-session-a.md §4–§6).
 *
 * Единственный путь записи/чтения таблиц brew_session, recipe_snapshot,
 * recipe_snapshot_ingredient, brew_session_equipment, brew_void для приложения:
 * - работает только через фасад `CoffeeCalendarDatabase` (raw connection
 *   не экспортируется и не используется напрямую);
 * - все данные передаются параметризованными запросами (`?`-bind),
 *   подстановка значений в текст SQL запрещена (§8);
 * - все мутации выполняются в одной транзакции `db.transaction()`
 *   (BEGIN IMMEDIATE ... COMMIT/ROLLBACK): создание сессии + снимок +
 *   состав атомарны; отмена — одна запись brew_void;
 * - чтение сессии — один LEFT JOIN-запрос с brew_void (производная
 *   отмена, B-7/B-8), снимок — один LEFT JOIN-запрос с составом;
 * - валидация на чтении и записи: при чтении повреждённые данные
 *   диагностируются как METHOD_PARAMS_CORRUPT (коррумпированный режим),
 *   при записи — как METHOD_PARAMS_INVALID.
 *
 * Жизненный цикл делегируется чистым доменным функциям
 * `src/domain/brew-session/brew-session-lifecycle.ts`; repository
 * отвечает за транзакционность, сериализацию (UUIDv7, время) и
 * идемпотентность повторной доставки (B-12).
 *
 * Методы (назначение — в отчёте этапа):
 * - `create(input)` — создание сессии: чтение рецепта из RecipeRepository,
 *   чтение equipment из EquipmentRepository (EQ-6: только ACTIVE),
 *   домен createBrewSession (B-3/B-6/B-13), одна транзакция
 *   (brew_session + recipe_snapshot + состав + brew_session_equipment);
 *   повторная доставка с тем же op_id возвращает существующую сессию (B-12);
 * - `getById(id)` — чтение одной сессии с производной отменой (null,
 *   если сессии нет);
 * - `list(options)` — список сессий: фильтры recipe_id / occurred_at
 *   (from/to), порядок occurred_at DESC, id DESC, limit/offset;
 * - `getSnapshot(sessionId)` — снимок сессии (null, если нет);
 * - `voidBrewSession(sessionId, input)` — событие BREW_VOID (B-8:
 *   не более одного на сессию; физическое удаление запрещено B-4/B-10).
 *
 * Ошибки:
 * - `BrewSessionRepositoryError` — RECIPE_NOT_FOUND / BREW_SESSION_NOT_FOUND /
 *   ALREADY_VOIDED / EQUIPMENT_NOT_ACTIVE (наличие/состояние записей, не
 *   валидация);
 * - `BrewSessionValidationError` — нарушение доменных инвариантов
 *   (вход, B-6 недоступность рецепта, повреждённые данные из хранилища).
 */
import { CoffeeCalendarDatabase } from '../db/database-layer';
import type { TransactionScope } from '../db/database-layer';
import type { SQLiteBindParams } from '../db/types';
import { createBrewSession, voidBrewSession } from '../domain/brew-session/brew-session-lifecycle';
import {
  BrewSessionValidationError,
  assertSessionSnapshotConsistency,
  validateBrewSession,
  validateRecipeSnapshot,
} from '../domain/brew-session/validation';
import { allocateDose, mergeByLot } from '../domain/brew-session/allocation';
import type { AllocationWithLot } from '../domain/brew-session/allocation';
import { calculateSessionCost } from '../domain/brew-session/cost';
import type { CostConsumptionRow, LotCostFacts } from '../domain/brew-session/cost';
import type { BrewSessionAnalyticsRow } from '../domain/brew-session/analytics';
import type {
  BrewSession,
  BrewSessionView,
  BrewVoid,
  ConsumptionLinkView,
  NewBrewSessionInput,
  NewBrewVoidInput,
  RecipeSnapshot,
  RecipeSnapshotIngredient,
} from '../domain/brew-session/types';
import type { RecipeMethodParams } from '../domain/recipe/types';
import { generateUuidV7 } from '../domain/recipe/uuid';
import type { RandomSource } from '../domain/recipe/uuid';
import { EquipmentRepositoryError } from './equipment-repository';
import type { EquipmentRepository } from './equipment-repository';
import type { RecipeRepository } from './recipe-repository';

/** Коды ошибок repository-слоя BrewSession. */
export type BrewSessionRepositoryErrorCode =
  | 'RECIPE_NOT_FOUND'
  | 'BREW_SESSION_NOT_FOUND'
  | 'ALREADY_VOIDED'
  /** Equipment отсутствует ИЛИ tombstone — выбор только ACTIVE (EQ-6/EQ-15). */
  | 'EQUIPMENT_NOT_ACTIVE'
  /** RB-CONS1: расход кофе (MOVEMENT_CONSUMPTION, RD-B4, И-9/И-12). */
  | 'LOT_NOT_FOUND'
  | 'LOT_TOMBSTONED'
  | 'LOT_BALANCE_BLOCKED'
  | 'LOT_SHORTAGE_CONFIRMATION_REQUIRED'
  | 'LOT_ALLOCATION_REQUIRED'
  | 'LOT_ALLOCATION_UNKNOWN_COMPONENT'
  | 'ALLOCATION_MISMATCH';

/** Безопасные детали ошибки repository (имена полей и числовые значения). */
export type BrewSessionRepositoryErrorDetails = Record<string, string | number | boolean | null>;

/** Детали дефицита партии для диалога подтверждения RD-B4 (Q1=(a)). */
export interface LotShortageDetails {
  readonly lot_id: string;
  readonly lot_name: string;
  readonly balance_grams: number;
  readonly required_grams: number;
  readonly resulting_balance_grams: number;
}

/** Ошибка repository-слоя BrewSession (наличие/состояние записи, не валидация). */
export class BrewSessionRepositoryError extends Error {
  readonly code: BrewSessionRepositoryErrorCode;
  readonly details: BrewSessionRepositoryErrorDetails | undefined;

  constructor(
    code: BrewSessionRepositoryErrorCode,
    message: string,
    details?: BrewSessionRepositoryErrorDetails,
  ) {
    super(message);
    this.name = 'BrewSessionRepositoryError';
    this.code = code;
    this.details = details;
  }
}

/** Зависимости repository: фасад БД, RecipeRepository, EquipmentRepository, источник случайных байт, часы. */
export interface BrewSessionRepositoryOptions {
  /** Фасад Database Layer (единое соединение, миграции, транзакции). */
  db: CoffeeCalendarDatabase;
  /** RecipeRepository — источник рецепта для снимка (B-6, D1). */
  recipes: RecipeRepository;
  /**
   * EquipmentRepository — источник equipment для связей сессии (RB-EQ3).
   * Активность (deleted_at IS NULL) проверяется getActiveEquipment'ом ДО
   * транзакции (вложенный вызов внутри db.transaction заблокировал бы
   * мьютекс — TransactionBusyError); INSERT связей — в той же транзакции
   * create(), поэтому сессия+снимок+состав+связи атомарны (Б-4).
   */
  equipment: EquipmentRepository;
  /** Источник случайных байт для UUIDv7 (в тестах — FakeCsprng). */
  randomSource: RandomSource;
  /** Часовая функция для created_at/occurred_at-контекста; по умолчанию системные часы. */
  nowIso?: () => string;
}

/** Строка LEFT JOIN-запроса сессии: поля brew_session + производная отмена. */
interface BrewSessionRow {
  id: string;
  op_id: string;
  recipe_id: string;
  method_code: string;
  servings_count: number;
  total_dose: number;
  occurred_at: string;
  created_at: string;
  device_id: string;
  rating: number | null;
  notes: string | null;
  photo_ref: string | null;
  actual_brew_time_s: number | null;
  actual_yield_g: number | null;
  /** RB-FIN1 (миграция 008): замороженная себестоимость, minor units; NULL — не вычисляется. */
  calculated_cost: number | null;
  void_occurred_at: string | null;
}

/** Строка таблицы brew_void (чтение существующего события при Б-12). */
interface BrewVoidRow {
  op_id: string;
  correction_of: string;
  brew_session_id: string;
  occurred_at: string;
  device_id: string;
  reason: string | null;
}

/** Строка LEFT JOIN-запроса снимка: поля recipe_snapshot + строка ингредиента. */
interface SnapshotRow {
  id: string;
  brew_session_id: string;
  recipe_id: string;
  recipe_version: number;
  name: string;
  method_code: string;
  method_display_name: string;
  dose_per_serving_g: number;
  water_ml: number | null;
  brew_time_s: number | null;
  water_temp_c: number | null;
  grind_size: string | null;
  method_params: string | null;
  description: string | null;
  notes: string | null;
  created_at: string;
  position: number | null;
  ingredient_type: string | null;
  label: string | null;
  share_bps: number | null;
  quantity: number | null;
  unit: string | null;
}

const SELECT_SESSION_VIEW_SQL =
  'SELECT s.id, s.op_id, s.recipe_id, s.method_code, s.servings_count, s.total_dose, '
  + 's.occurred_at, s.created_at, s.device_id, s.rating, s.notes, s.photo_ref, '
  + 's.actual_brew_time_s, s.actual_yield_g, s.calculated_cost, v.occurred_at AS void_occurred_at '
  + 'FROM brew_session s LEFT JOIN brew_void v ON v.correction_of = s.op_id';

/**
 * RB-FIN2: read-модель аналитики себестоимости (без джойнов methods/grind —
 * в агрегатах Q1=(a) они не нужны). Производная валюта сессии —
 * коррелированные подзапросы по строкам расхода (RB-FIN1 Q2):
 * COUNT(DISTINCT currency) и MIN(currency) по coffee_lot партий
 * consumption-строк; при count = 1 MIN — единственная валюта, при 0 или
 * >1 repository отдаёт null (сессия попадает в счётчик «без стоимости»,
 * запрос не падает на расхождении). Отменённые сессии исключены на уровне
 * SQL: NOT EXISTS brew_void — тот же предикат, что у LEFT JOIN в
 * SELECT_SESSION_VIEW_SQL (v.correction_of = s.op_id). Фильтр периода
 * (`s.occurred_at >= ?`) и ORDER BY добавляет analyticsRows().
 */
const SELECT_SESSION_ANALYTICS_SQL =
  'SELECT s.occurred_at, s.servings_count, s.calculated_cost, '
  + '(SELECT COUNT(DISTINCT cl.currency) FROM brew_log_coffee_consumption c '
  + 'JOIN coffee_lot cl ON cl.id = c.lot_id '
  + 'WHERE c.brew_session_id = s.id) AS lot_currency_count, '
  + '(SELECT MIN(cl.currency) FROM brew_log_coffee_consumption c '
  + 'JOIN coffee_lot cl ON cl.id = c.lot_id '
  + 'WHERE c.brew_session_id = s.id) AS lot_currency '
  + 'FROM brew_session s '
  + 'WHERE NOT EXISTS (SELECT 1 FROM brew_void v WHERE v.correction_of = s.op_id)';

const SELECT_SNAPSHOT_SQL =
  'SELECT sn.id, sn.brew_session_id, sn.recipe_id, sn.recipe_version, sn.name, sn.method_code, '
  + 'sn.method_display_name, sn.dose_per_serving_g, sn.water_ml, sn.brew_time_s, sn.water_temp_c, '
  + 'sn.grind_size, sn.method_params, sn.description, sn.notes, sn.created_at, '
  + 'i.position, i.ingredient_type, i.label, i.share_bps, i.quantity, i.unit '
  + 'FROM recipe_snapshot sn LEFT JOIN recipe_snapshot_ingredient i ON i.snapshot_id = sn.id';

const SELECT_SESSION_BY_OP_ID_SQL =
  'SELECT id FROM brew_session WHERE op_id = ?';

const SELECT_VOID_BY_SESSION_SQL =
  'SELECT op_id FROM brew_void WHERE brew_session_id = ?';

const INSERT_BREW_SESSION_SQL =
  'INSERT INTO brew_session (id, op_id, recipe_id, method_code, servings_count, total_dose, '
  + 'occurred_at, created_at, device_id, rating, notes, photo_ref, actual_brew_time_s, actual_yield_g, calculated_cost) '
  + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

const INSERT_RECIPE_SNAPSHOT_SQL =
  'INSERT INTO recipe_snapshot (id, brew_session_id, recipe_id, recipe_version, name, method_code, '
  + 'method_display_name, dose_per_serving_g, water_ml, brew_time_s, water_temp_c, grind_size, '
  + 'method_params, description, notes, created_at) '
  + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

const INSERT_SNAPSHOT_INGREDIENT_SQL =
  'INSERT INTO recipe_snapshot_ingredient (snapshot_id, position, ingredient_type, label, share_bps, '
  + 'quantity, unit) VALUES (?, ?, ?, ?, ?, ?, ?)';

const INSERT_BREW_VOID_SQL =
  'INSERT INTO brew_void (op_id, correction_of, brew_session_id, occurred_at, device_id, reason) '
  + 'VALUES (?, ?, ?, ?, ?, ?)';

const INSERT_BREW_SESSION_EQUIPMENT_SQL =
  'INSERT INTO brew_session_equipment (id, brew_session_id, equipment_id, settings_snapshot, created_at, device_id) '
  + 'VALUES (?, ?, ?, ?, ?, ?)';

// RB-CONS1: партии и расход кофе (Q1–Q4 = вариант (a), миграция 007).
// RB-FIN1: плюс purchase-факты для расчёта calculated_cost (Q1=(a)).
const SELECT_LOT_BY_ID_SQL =
  'SELECT id, name, deleted_at, currency, purchase_weight_g, purchase_price, discount, shipping '
  + 'FROM coffee_lot WHERE id = ?';

const SELECT_LOT_BALANCE_SQL =
  'SELECT COALESCE(SUM(quantity_grams), 0) AS balance_grams FROM inventory_movement WHERE lot_id = ?';

const INSERT_BREW_LOG_COFFEE_CONSUMPTION_SQL =
  'INSERT INTO brew_log_coffee_consumption (id, brew_session_id, lot_id, grams, share_bps, created_at, device_id) '
  + 'VALUES (?, ?, ?, ?, ?, ?, ?)';

const INSERT_CONSUMPTION_MOVEMENT_SQL =
  'INSERT INTO inventory_movement (op_id, lot_id, type, quantity_grams, occurred_at, brew_session_id, correction_of, device_id, note) '
  + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)';

const SELECT_SESSION_CONSUMPTION_MOVEMENTS_SQL =
  'SELECT op_id, lot_id, quantity_grams FROM inventory_movement '
  + "WHERE brew_session_id = ? AND type = 'MOVEMENT_CONSUMPTION' ORDER BY op_id";

const SELECT_EXISTING_VOID_MIRROR_SQL =
  'SELECT op_id FROM inventory_movement '
  + "WHERE correction_of = ? AND type = 'MOVEMENT_VOID' AND brew_session_id = ?";

const SELECT_CONSUMPTION_SUM_SQL =
  'SELECT COALESCE(SUM(quantity_grams), 0) AS total_grams FROM inventory_movement '
  + "WHERE brew_session_id = ? AND type = 'MOVEMENT_CONSUMPTION'";

const SELECT_CONSUMPTION_LINKS_SQL =
  'SELECT c.lot_id, c.grams, c.share_bps, l.name AS lot_name, l.deleted_at AS lot_deleted_at, l.currency AS lot_currency '
  + 'FROM brew_log_coffee_consumption c JOIN coffee_lot l ON l.id = c.lot_id '
  + 'WHERE c.brew_session_id = ? ORDER BY c.id';

/** Строка coffee_lot для проверок RB-CONS1 (существование/tombstone) и purchase-фактов RB-FIN1. */
interface RowLot {
  readonly id: string;
  readonly name: string;
  readonly deleted_at: string | null;
  /** RB-FIN1: purchase-факты партии для расчёта calculated_cost (Q1=(a)). */
  readonly currency: string;
  readonly purchase_weight_g: number;
  readonly purchase_price: number;
  readonly discount: number;
  readonly shipping: number;
}

/** Строка остатка партии (И-1: SUM журнала по партии). */
interface RowLotBalance {
  readonly balance_grams: number;
}

/** Строка расхода сессии для listConsumptionBySession (JOIN coffee_lot). */
interface RowConsumptionLink {
  readonly lot_id: string;
  readonly grams: number;
  readonly share_bps: number;
  readonly lot_name: string;
  readonly lot_deleted_at: string | null;
  /** RB-FIN1 Q2: валюта партии — производная валюта сессии при отображении. */
  readonly lot_currency: string;
}

/** Строка read-модели аналитики RB-FIN2 (коррелированные подзапросы валюты). */
interface RowSessionAnalytics {
  readonly occurred_at: string;
  readonly servings_count: number;
  readonly calculated_cost: number | null;
  /** Число DISTINCT валют среди партий строк расхода сессии. */
  readonly lot_currency_count: number;
  /** MIN валюты; при lot_currency_count = 1 — единственная валюта сессии. */
  readonly lot_currency: string | null;
}

/** Строка списания сессии для зеркальных возвратов voidBrewSession. */
interface RowConsumptionMovement {
  readonly op_id: string;
  readonly lot_id: string;
  readonly quantity_grams: number;
}

/** Строка защитной проверки И-12 (Σ MOVEMENT_CONSUMPTION сессии). */
interface RowConsumptionSum {
  readonly total_grams: number;
}

/** undefined → null (bind-параметры SQLite не допускают undefined). */
function bind<T extends string | number>(value: T | undefined | null): string | number | null {
  return value === undefined ? null : value;
}

/** Параметры строки brew_session для INSERT (14 значений). */
function brewSessionInsertParams(session: BrewSession): SQLiteBindParams {
  return [
    session.id,
    session.op_id,
    session.recipe_id,
    session.method_code,
    session.servings_count,
    session.total_dose,
    session.occurred_at,
    session.created_at,
    session.device_id,
    session.rating,
    session.notes,
    session.photo_ref,
    session.actual_brew_time_s,
    session.actual_yield_g,
    session.calculated_cost,
  ];
}

/** Параметры строки recipe_snapshot для INSERT (16 значений). */
function recipeSnapshotInsertParams(snapshot: RecipeSnapshot): SQLiteBindParams {
  return [
    snapshot.id,
    snapshot.brew_session_id,
    snapshot.recipe_id,
    snapshot.recipe_version,
    snapshot.name,
    snapshot.method_code,
    snapshot.method_display_name,
    snapshot.dose_per_serving_g,
    snapshot.water_ml,
    snapshot.brew_time_s,
    snapshot.water_temp_c,
    snapshot.grind_size,
    snapshot.method_params === null ? null : JSON.stringify(snapshot.method_params),
    snapshot.description,
    snapshot.notes,
    snapshot.created_at,
  ];
}

/** Разбирает JSON method_params из хранилища; повреждённый JSON — ошибка чтения. */
function parseStoredSnapshotMethodParams(raw: string | null): RecipeMethodParams | null {
  if (raw === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BrewSessionValidationError(
      'METHOD_PARAMS_CORRUPT',
      'method_params: хранилище содержит некорректный JSON (§2.5)',
      { field: 'method_params' },
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BrewSessionValidationError(
      'METHOD_PARAMS_CORRUPT',
      'method_params: хранилище содержит не объект (§2.5)',
      { field: 'method_params' },
    );
  }
  // Значения проверит validateRecipeSnapshot (коррумпированный режим).
  return parsed as RecipeMethodParams;
}

/** Собирает BrewSession из строки LEFT JOIN-запроса. */
function rowToBrewSession(row: BrewSessionRow): BrewSession {
  return {
    id: row.id,
    op_id: row.op_id,
    recipe_id: row.recipe_id,
    method_code: row.method_code,
    servings_count: row.servings_count,
    total_dose: row.total_dose,
    occurred_at: row.occurred_at,
    created_at: row.created_at,
    device_id: row.device_id,
    rating: row.rating,
    notes: row.notes,
    photo_ref: row.photo_ref,
    actual_brew_time_s: row.actual_brew_time_s,
    actual_yield_g: row.actual_yield_g,
    calculated_cost: row.calculated_cost,
  };
}

/** Собирает RecipeSnapshot из строки LEFT JOIN-запроса (без состава). */
function rowToSnapshot(row: SnapshotRow): RecipeSnapshot {
  const snapshot: RecipeSnapshot = {
    id: row.id,
    brew_session_id: row.brew_session_id,
    recipe_id: row.recipe_id,
    recipe_version: row.recipe_version,
    name: row.name,
    method_code: row.method_code,
    method_display_name: row.method_display_name,
    dose_per_serving_g: row.dose_per_serving_g,
    water_ml: row.water_ml,
    brew_time_s: row.brew_time_s,
    water_temp_c: row.water_temp_c,
    grind_size: row.grind_size as RecipeSnapshot['grind_size'],
    method_params: parseStoredSnapshotMethodParams(row.method_params),
    description: row.description,
    notes: row.notes,
    created_at: row.created_at,
    ingredients: [],
  };
  return snapshot;
}

/** Собирает ингредиент снимка из строки LEFT JOIN-запроса. */
function rowToSnapshotIngredient(row: SnapshotRow): RecipeSnapshotIngredient {
  const ingredient: RecipeSnapshotIngredient = {
    ingredient_type: row.ingredient_type as RecipeSnapshotIngredient['ingredient_type'],
    position: row.position as number,
  };
  const label = row.label;
  if (label !== null) ingredient.label = label;
  const shareBps = row.share_bps;
  if (shareBps !== null) ingredient.share_bps = shareBps;
  const quantity = row.quantity;
  if (quantity !== null) ingredient.quantity = quantity;
  const unit = row.unit;
  if (unit !== null) ingredient.unit = unit as RecipeSnapshotIngredient['unit'];
  return ingredient;
}

/**
 * Группирует строки JOIN-запроса снимка в агрегаты и валидирует каждый
 * (коррумпированный режим: method_params диагностируется как
 * METHOD_PARAMS_CORRUPT). Порядок групп — порядок первых строк SQL.
 */
function hydrateSnapshots(rows: SnapshotRow[]): RecipeSnapshot[] {
  const groups: RecipeSnapshot[] = [];
  const indexById = new Map<string, number>();
  for (const row of rows) {
    let index = indexById.get(row.id);
    if (index === undefined) {
      index = groups.length;
      indexById.set(row.id, index);
      groups.push(rowToSnapshot(row));
    }
    if (row.ingredient_type !== null) {
      groups[index].ingredients.push(rowToSnapshotIngredient(row));
    }
  }
  for (const snapshot of groups) {
    validateRecipeSnapshot(snapshot, { corruptMethodParams: true });
  }
  return groups;
}

/** Собирает BrewSessionView из строки: сессия + производная отмена (B-7/B-8). */
function rowToBrewSessionView(row: BrewSessionRow): BrewSessionView {
  const session = rowToBrewSession(row);
  validateBrewSession(session);
  const voidOccurredAt = row.void_occurred_at;
  return {
    ...session,
    voided: voidOccurredAt !== null,
    void_occurred_at: voidOccurredAt,
  };
}

/** Загружает строку сессии по id в рамках активной транзакции (или null). */
async function loadSessionRowInTransaction(
  scope: TransactionScope,
  id: string,
): Promise<BrewSessionRow | null> {
  return scope.getFirstAsync<BrewSessionRow>(`${SELECT_SESSION_VIEW_SQL} WHERE s.id = ?`, [id]);
}

/** Вставляет сессию (одна строка). */
async function insertBrewSession(scope: TransactionScope, session: BrewSession): Promise<void> {
  await scope.runAsync(INSERT_BREW_SESSION_SQL, brewSessionInsertParams(session));
}

/** Вставляет снимок сессии (одна строка). */
async function insertRecipeSnapshot(scope: TransactionScope, snapshot: RecipeSnapshot): Promise<void> {
  await scope.runAsync(INSERT_RECIPE_SNAPSHOT_SQL, recipeSnapshotInsertParams(snapshot));
}

/** Вставляет состав снимка в порядке позиций (D1, реляционная копия). */
async function insertSnapshotIngredients(scope: TransactionScope, snapshot: RecipeSnapshot): Promise<void> {
  for (const ingredient of snapshot.ingredients) {
    await scope.runAsync(INSERT_SNAPSHOT_INGREDIENT_SQL, [
      snapshot.id,
      ingredient.position,
      ingredient.ingredient_type,
      bind(ingredient.label),
      bind(ingredient.share_bps),
      bind(ingredient.quantity),
      bind(ingredient.unit),
    ]);
  }
}

/** Repository для BrewSession-среза (один фасад БД на инстанс). */
export class BrewSessionRepository {
  private readonly db: CoffeeCalendarDatabase;
  private readonly recipes: RecipeRepository;
  private readonly equipment: EquipmentRepository;
  private readonly randomSource: RandomSource;
  private readonly nowIso: () => string;

  constructor(options: BrewSessionRepositoryOptions) {
    this.db = options.db;
    this.recipes = options.recipes;
    this.equipment = options.equipment;
    this.randomSource = options.randomSource;
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
  }

  /**
   * Создание сессии заваривания (B-1): чтение рецепта из RecipeRepository
   * (B-6: ACTIVE, без tombstone), доменный createBrewSession (B-3, B-13),
   * запись brew_session + recipe_snapshot + состава — одна транзакция.
   *
   * Идемпотентность (B-12): повторная доставка с тем же op_id не создаёт
   * вторую сессию — возвращается существующая (UNIQUE-индекс op_id —
   * последний рубеж; мьютекс фасада сериализует доступ).
   */
  async create(input: NewBrewSessionInput): Promise<BrewSessionView> {
    // Чтение рецепта — до доменных вычислений и записи.
    const recipe = await this.recipes.getById(input.recipe_id);
    if (recipe === null) {
      throw new BrewSessionRepositoryError('RECIPE_NOT_FOUND', `recipe '${input.recipe_id}' не найден`);
    }

    // Ключ идемпотентности Б-12: заданный вызывающим op_id или новый UUIDv7.
    const opId = input.op_id !== undefined ? input.op_id : await generateUuidV7(this.randomSource);

    // UUIDv7-идентификаторы и время — до обращения к БД (образец RecipeRepository).
    const created = createBrewSession(recipe, input, {
      sessionId: await generateUuidV7(this.randomSource),
      opId,
      snapshotId: await generateUuidV7(this.randomSource),
      nowIso: this.nowIso(),
    });

    // RB-EQ3: чтение equipment для связей — ДО транзакции, но ПОСЛЕ доменной
    // валидации createBrewSession: битый/дублированный id даёт ошибку
    // валидации (EQUIPMENT_IDS_INVALID/DUPLICATE), а не EQUIPMENT_NOT_ACTIVE.
    // getActiveEquipment (deleted_at IS NULL, EQ-6) через db.getFirst захватил
    // бы мьютекс, уже удерживаемый db.transaction, → TransactionBusyError по
    // таймауту; поэтому check здесь, а INSERT связей — внутри транзакции (Б-4:
    // сессия+снимок+состав+связи атомарны). tombstone/отсутствующий id →
    // EQUIPMENT_NOT_ACTIVE. settings_snapshot — JSON-снимок equipment.settings
    // на момент создания (Q1=(a)); порядок — порядок входа.
    const equipmentLinks: Array<{ equipmentId: string; settingsSnapshot: string | null }> = [];
    for (const equipmentId of input.equipment_ids ?? []) {
      try {
        const equipment = await this.equipment.getActiveEquipment(equipmentId);
        equipmentLinks.push({
          equipmentId,
          settingsSnapshot: equipment.settings === null ? null : JSON.stringify(equipment.settings),
        });
      } catch (error) {
        if (error instanceof EquipmentRepositoryError && error.code === 'EQUIPMENT_NOT_FOUND') {
          throw new BrewSessionRepositoryError(
            'EQUIPMENT_NOT_ACTIVE',
            `equipment '${equipmentId}' отсутствует или tombstone (EQ-6/EQ-15)`,
          );
        }
        throw error;
      }
    }

    // RB-CONS1: расход кофе. Чтения партий (существование, tombstone И-7,
    // остаток И-1) — ДО транзакции: db.transaction держит SerialMutex, и
    // вложенное чтение через this.db заблокировалось бы до TransactionBusyError
    // (прецедент RB-EQ3 F-1 getActiveEquipment). INSERT строк потребления и
    // движений — внутри транзакции (Б-4: сессия+снимок+состав+связи+расход
    // атомарны).
    const coffeeComponents = recipe.ingredients
      .filter((ingredient) => ingredient.ingredient_type === 'COFFEE')
      .sort((a, b) => a.position - b.position)
      .map((ingredient) => ({
        position: ingredient.position,
        share_bps: ingredient.share_bps ?? 0,
      }));

    // Аллокации против рецепта: каждый COFFEE-компонент покрыт ровно одной
    // аллокацией; неизвестная позиция → LOT_ALLOCATION_UNKNOWN_COMPONENT.
    // Структурная валидация (UUIDv7, дубли позиций) уже выполнена доменом.
    const allocationByPosition = new Map<number, string>();
    for (const allocation of input.lot_allocations) {
      allocationByPosition.set(allocation.ingredient_position, allocation.lot_id);
    }
    for (const component of coffeeComponents) {
      if (!allocationByPosition.has(component.position)) {
        throw new BrewSessionRepositoryError(
          'LOT_ALLOCATION_REQUIRED',
          `COFFEE-компонент позиции ${component.position} не покрыт аллокацией партии (RB-CONS1)`,
        );
      }
    }
    for (const position of allocationByPosition.keys()) {
      if (!coffeeComponents.some((component) => component.position === position)) {
        throw new BrewSessionRepositoryError(
          'LOT_ALLOCATION_UNKNOWN_COMPONENT',
          `lot_allocations: позиция ${position} не является COFFEE-компонентом рецепта`,
        );
      }
    }

    // Партии: existence + tombstone (И-7) + остаток (И-1: SUM журнала).
    // Остаток < 0 → блокировка нового списания (И-9); дефицит без
    // confirm_overdraft → RD-B4 с деталями для диалога; confirm_overdraft=true
    // разрешает перерасход одной сессии (итоговый остаток может стать < 0).
    const uniqueLotIds = [...new Set(input.lot_allocations.map((allocation) => allocation.lot_id))];
    const lotInfo = new Map<string, { lotName: string; balanceGrams: number; costFacts: LotCostFacts }>();
    for (const lotId of uniqueLotIds) {
      const lotRow = await this.db.getFirst<RowLot>(SELECT_LOT_BY_ID_SQL, [lotId]);
      if (lotRow === null) {
        throw new BrewSessionRepositoryError('LOT_NOT_FOUND', `партия '${lotId}' не найдена`);
      }
      if (lotRow.deleted_at !== null) {
        throw new BrewSessionRepositoryError(
          'LOT_TOMBSTONED',
          `партия '${lotId}' удалена (tombstone, И-7)`,
        );
      }
      const balanceRow = await this.db.getFirst<RowLotBalance>(SELECT_LOT_BALANCE_SQL, [lotId]);
      lotInfo.set(lotId, {
        lotName: lotRow.name,
        balanceGrams: balanceRow === null ? 0 : balanceRow.balance_grams,
        costFacts: {
          purchase_weight_g: lotRow.purchase_weight_g,
          purchase_price: lotRow.purchase_price,
          discount: lotRow.discount,
          shipping: lotRow.shipping,
          currency: lotRow.currency,
        },
      });
    }

    // Распределение: метод наибольших остатков (целые граммы, И-12) от
    // эффективной дозы сессии → слияние одинаковых партий в одну строку.
    const allocated = allocateDose(created.session.total_dose, coffeeComponents);
    const gramsByPosition = new Map<number, number>(
      allocated.map((item) => [item.position, item.grams]),
    );
    const rowsWithLots: AllocationWithLot[] = coffeeComponents.map((component) => ({
      position: component.position,
      lot_id: allocationByPosition.get(component.position) ?? '',
      share_bps: component.share_bps,
      grams: gramsByPosition.get(component.position) ?? 0,
    }));
    const consumptionRows = mergeByLot(rowsWithLots);

    // И-9 + RD-B4: по каждой слитой строке — требуемые граммы против остатка.
    for (const row of consumptionRows) {
      const info = lotInfo.get(row.lot_id);
      const balance = info?.balanceGrams ?? 0;
      if (balance < 0) {
        throw new BrewSessionRepositoryError(
          'LOT_BALANCE_BLOCKED',
          `остаток партии '${row.lot_id}' равен ${balance} г (< 0) — новое списание заблокировано (И-9)`,
        );
      }
      if (row.grams > balance && input.confirm_overdraft !== true) {
        throw new BrewSessionRepositoryError(
          'LOT_SHORTAGE_CONFIRMATION_REQUIRED',
          `партия '${row.lot_id}': требуется ${row.grams} г при остатке ${balance} г — нужно подтверждение (RD-B4)`,
          {
            lot_id: row.lot_id,
            lot_name: info?.lotName ?? '',
            balance_grams: balance,
            required_grams: row.grams,
            resulting_balance_grams: balance - row.grams,
          },
        );
      }
    }

    // Результат транзакции: при повторной доставке — существующая сессия,
    // при первой доставке — созданная (обе ветки внутри одной транзакции).

    // RB-FIN1 (RD-B2): заморозка calculated_cost — только целочисленная
    // арифметика (И-13/UP-1): строки расхода × purchase-факты партий.
    // NULL-ветки (несколько валют, нет строк расхода, landed_minor < 0,
    // небезопасный промежуток) creation НЕ блокируют (Q2). Замороженное
    // значение пишется в той же транзакции, что и сессия + строки расхода;
    // после создания колонка не обновляется (никаких UPDATE).
    const costRows: CostConsumptionRow[] = consumptionRows.map((row) => {
      const info = lotInfo.get(row.lot_id);
      if (info === undefined) {
        // Недостижимо: lot_id строк расхода — из аллокаций, а все партии
        // аллокаций загружены в lotInfo до транзакции; защита от
        // повреждённого состояния — явная ошибка вместо тихой потери стоимости.
        throw new BrewSessionRepositoryError(
          'LOT_NOT_FOUND',
          `партия '${row.lot_id}' строки расхода не загружена для расчёта стоимости`,
        );
      }
      return { grams: row.grams, lot: info.costFacts };
    });
    const costResult = calculateSessionCost(costRows);
    const frozenSession: BrewSession = {
      ...created.session,
      calculated_cost: costResult.calculatedCostMinor,
    };

    return this.db.transaction(async (scope) => {
      // B-12: повторная доставка с тем же op_id — существующая сессия.
      const existing = await scope.getFirstAsync<{ id: string }>(
        SELECT_SESSION_BY_OP_ID_SQL,
        [created.session.op_id],
      );
      if (existing !== null) {
        const row = await scope.getFirstAsync<BrewSessionRow>(
          `${SELECT_SESSION_VIEW_SQL} WHERE s.id = ?`,
          [existing.id],
        );
        if (row === null) {
          // Недостижимо: строка только что найдена по op_id; защита от
          // повреждённого чтения — явная ошибка вместо тихой потери данных.
          throw new BrewSessionRepositoryError(
            'BREW_SESSION_NOT_FOUND',
            'brew_session найдена по op_id, но не читается по id',
          );
        }
        return rowToBrewSessionView(row);
      }

      await insertBrewSession(scope, frozenSession);
      await insertRecipeSnapshot(scope, created.snapshot);
      await insertSnapshotIngredients(scope, created.snapshot);
      // RB-EQ3: вставка связей equipment (в порядке входа). id — UUIDv7,
      // created_at — контекстные часы сессии (nowIso), device_id — из входа.
      // Повторная доставка с тем же op_id не доходит сюда (ранний возврат
      // выше), поэтому дубли связей невозможны (UNIQUE-пара + Б-12).
      for (const link of equipmentLinks) {
        await scope.runAsync(INSERT_BREW_SESSION_EQUIPMENT_SQL, [
          await generateUuidV7(this.randomSource),
          created.session.id,
          link.equipmentId,
          link.settingsSnapshot,
          created.session.created_at,
          input.device_id,
        ]);
      }
      // RB-CONS1: строки расхода (UNIQUE(brew_session_id, lot_id) — одна
      // строка на партию после слияния) и списания MOVEMENT_CONSUMPTION
      // (quantity_grams < 0, occurred_at = время сессии). id — новый UUIDv7
      // на строку; created_at — контекстные часы сессии (прецедент
      // brew_session_equipment); device_id — из входа. Повторная доставка с
      // тем же op_id не доходит сюда (ранний возврат выше) — дубли невозможны.
      for (const row of consumptionRows) {
        await scope.runAsync(INSERT_BREW_LOG_COFFEE_CONSUMPTION_SQL, [
          await generateUuidV7(this.randomSource),
          created.session.id,
          row.lot_id,
          row.grams,
          row.share_bps,
          created.session.created_at,
          input.device_id,
        ]);
        await scope.runAsync(INSERT_CONSUMPTION_MOVEMENT_SQL, [
          await generateUuidV7(this.randomSource),
          row.lot_id,
          'MOVEMENT_CONSUMPTION',
          -row.grams,
          created.session.created_at,
          created.session.id,
          null,
          input.device_id,
          null,
        ]);
      }
      // И-12 (защитная проверка в транзакции): Σ списаний = −total_dose;
      // расхождение → ALLOCATION_MISMATCH и откат всей транзакции.
      const consumptionSum = await scope.getFirstAsync<RowConsumptionSum>(
        SELECT_CONSUMPTION_SUM_SQL,
        [created.session.id],
      );
      if (consumptionSum === null || consumptionSum.total_grams !== -created.session.total_dose) {
        throw new BrewSessionRepositoryError(
          'ALLOCATION_MISMATCH',
          `И-12: Σ MOVEMENT_CONSUMPTION сессии '${created.session.id}' ≠ −total_dose (${created.session.total_dose})`,
        );
      }
      return { ...frozenSession, voided: false, void_occurred_at: null };
    });
  }

  /**
   * Чтение одной сессии с производной отменой (B-7/B-8: LEFT JOIN
   * brew_void ON correction_of = op_id). Null — сессия отсутствует.
   */
  async getById(id: string): Promise<BrewSessionView | null> {
    const row = await this.db.getFirst<BrewSessionRow>(`${SELECT_SESSION_VIEW_SQL} WHERE s.id = ?`, [id]);
    return row === null ? null : rowToBrewSessionView(row);
  }

  /**
   * Список сессий. Фильтры: recipe_id, occurred_at (from/to — UTC ISO-8601,
   * лексикографическое сравнение корректно для единого формата 'Z').
   * Порядок: occurred_at DESC, id DESC (детерминированный).
   */
  async list(
    options: { recipeId?: string; from?: string; to?: string; limit?: number; offset?: number } = {},
  ): Promise<BrewSessionView[]> {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (options.recipeId !== undefined) {
      conditions.push('s.recipe_id = ?');
      params.push(options.recipeId);
    }
    if (options.from !== undefined) {
      conditions.push('s.occurred_at >= ?');
      params.push(options.from);
    }
    if (options.to !== undefined) {
      conditions.push('s.occurred_at <= ?');
      params.push(options.to);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limitClause = options.limit !== undefined ? ' LIMIT ?' : '';
    const offsetClause = options.offset !== undefined ? ' OFFSET ?' : '';
    if (options.limit !== undefined) params.push(options.limit);
    if (options.offset !== undefined) params.push(options.offset);

    const rows = await this.db.getAll<BrewSessionRow>(
      `${SELECT_SESSION_VIEW_SQL} ${where} ORDER BY s.occurred_at DESC, s.id DESC${limitClause}${offsetClause}`,
      params,
    );
    return rows.map(rowToBrewSessionView);
  }

  /**
   * RB-FIN2: read-модель строк для аналитики себестоимости за период
   * (read-only: никаких записей, транзакция не требуется).
   *
   * - Отменённые сессии исключаются на уровне SQL (NOT EXISTS brew_void —
   *   предикат согласован с SELECT_SESSION_VIEW_SQL), поэтому все строки
   *   имеют voided = false (доменный агрегат всё равно исключает voided —
   *   defensive-дубль).
   * - Фильтр периода: `s.occurred_at >= ?` — UTC ISO-8601, лексикографическое
   *   сравнение корректно для фиксированного формата 'Z' (прецедент list());
   *   cutoff — bind-параметр, пользовательские данные не интерполируются в
   *   SQL. Без `from` — ветка без фильтра («всё время», Q2=(a)).
   * - Производная валюта сессии (RB-FIN1 Q2): lot_currency_count = 1 →
   *   MIN(currency) — единственная валюта; 0 или >1 → null (сессия попадёт в
   *   счётчик «без стоимости»; запрос не падает на расхождении).
   * - Порядок строк на агрегат не влияет, но детерминирован: occurred_at
   *   DESC, id DESC (прецедент list()).
   */
  async analyticsRows(options: { from?: string } = {}): Promise<readonly BrewSessionAnalyticsRow[]> {
    const params: (string | number)[] = [];
    let sql = SELECT_SESSION_ANALYTICS_SQL;
    if (options.from !== undefined) {
      sql += ' AND s.occurred_at >= ?';
      params.push(options.from);
    }
    sql += ' ORDER BY s.occurred_at DESC, s.id DESC';
    const rows = await this.db.getAll<RowSessionAnalytics>(sql, params);
    return rows.map((row) => ({
      occurred_at: row.occurred_at,
      servings_count: row.servings_count,
      calculated_cost: row.calculated_cost,
      // SQL исключил отменённые сессии; флаг — defensive-дубль домена.
      voided: false,
      currency: row.lot_currency_count === 1 ? row.lot_currency : null,
    }));
  }

  /**
   * Снимок сессии (D1): recipe_snapshot + состав. Null — снимок отсутствует.
   * B-13: method_code снимка сверяется с method_code сессии при чтении.
   */
  async getSnapshot(sessionId: string): Promise<RecipeSnapshot | null> {
    const rows = await this.db.getAll<SnapshotRow>(
      `${SELECT_SNAPSHOT_SQL} WHERE sn.brew_session_id = ? ORDER BY i.position ASC`,
      [sessionId],
    );
    const snapshots = hydrateSnapshots(rows);
    if (snapshots.length === 0) {
      return null;
    }
    const snapshot = snapshots[0];

    // B-13 при чтении: если сессия присутствует, метод обязан совпадать.
    const sessionRow = await this.db.getFirst<BrewSessionRow>(
      `${SELECT_SESSION_VIEW_SQL} WHERE s.id = ?`,
      [sessionId],
    );
    if (sessionRow !== null) {
      assertSessionSnapshotConsistency(rowToBrewSession(sessionRow), snapshot);
    }
    return snapshot;
  }

  /**
   * Событие отмены BREW_VOID (D1, B-8): одна транзакция — чтение сессии,
   * проверка «нет существующего BREW_VOID» (ALREADY_VOIDED), доменный
   * voidBrewSession (B-7: новый op_id), запись brew_void. Физическое
   * удаление сессии запрещено (B-4/B-10): отмена только новой строкой.
   * Идемпотентность Б-12: повторная доставка с заданным `input.op_id`
   * возвращает существующий BrewVoid, а не создаёт второй.
   */
  async voidBrewSession(sessionId: string, input: NewBrewVoidInput): Promise<BrewVoid> {
    return this.db.transaction(async (scope) => {
      const row = await loadSessionRowInTransaction(scope, sessionId);
      if (row === null) {
        throw new BrewSessionRepositoryError(
          'BREW_SESSION_NOT_FOUND',
          `brew_session '${sessionId}' не найдена`,
        );
      }

      // Б-12: повторная доставка с тем же op_id — существующий BrewVoid.
      if (input.op_id !== undefined) {
        const existingByOpId = await scope.getFirstAsync<{ op_id: string }>(
          'SELECT op_id FROM brew_void WHERE op_id = ?',
          [input.op_id],
        );
        if (existingByOpId !== null) {
          const existingVoidRow = await scope.getFirstAsync<BrewVoidRow>(
            'SELECT op_id, correction_of, brew_session_id, occurred_at, device_id, reason FROM brew_void WHERE op_id = ?',
            [input.op_id],
          );
          if (existingVoidRow === null) {
            // Недостижимо: строка только что найдена по op_id; защита от
            // повреждённого чтения — явная ошибка вместо тихой потери данных.
            throw new BrewSessionRepositoryError(
              'BREW_SESSION_NOT_FOUND',
              'brew_void найдена по op_id, но не читается повторно',
            );
          }
          return existingVoidRow;
        }
      }

      // B-8: не более одного BREW_VOID на сессию.
      const existingVoid = await scope.getFirstAsync<{ op_id: string }>(
        SELECT_VOID_BY_SESSION_SQL,
        [sessionId],
      );
      if (existingVoid !== null) {
        throw new BrewSessionRepositoryError(
          'ALREADY_VOIDED',
          `brew_session '${sessionId}' уже отменена (BREW_VOID '${existingVoid.op_id}')`,
        );
      }

      const session = rowToBrewSession(row);
      const voidOpId = input.op_id !== undefined ? input.op_id : await generateUuidV7(this.randomSource);
      const voidEvent = voidBrewSession(session, input, {
        opId: voidOpId,
      });

      await scope.runAsync(INSERT_BREW_VOID_SQL, [
        voidEvent.op_id,
        voidEvent.correction_of,
        voidEvent.brew_session_id,
        voidEvent.occurred_at,
        voidEvent.device_id,
        voidEvent.reason,
      ]);

      // RB-CONS1: зеркальные возвраты расхода. Все списания сессии →
      // MOVEMENT_VOID с обратным знаком, correction_of = op_id исходного
      // движения, brew_session_id = сессия, occurred_at = время отмены.
      // Существующее зеркало → пропуск (идемпотентность Б-12). Сессия без
      // списаний (создана до RB-CONS1) — пустой цикл, возвратов нет.
      const consumptionMovements = await scope.getAllAsync<RowConsumptionMovement>(
        SELECT_SESSION_CONSUMPTION_MOVEMENTS_SQL,
        [voidEvent.brew_session_id],
      );
      for (const movement of consumptionMovements) {
        const existingMirror = await scope.getFirstAsync<{ op_id: string }>(
          SELECT_EXISTING_VOID_MIRROR_SQL,
          [movement.op_id, voidEvent.brew_session_id],
        );
        if (existingMirror !== null) {
          continue;
        }
        await scope.runAsync(INSERT_CONSUMPTION_MOVEMENT_SQL, [
          await generateUuidV7(this.randomSource),
          movement.lot_id,
          'MOVEMENT_VOID',
          -movement.quantity_grams,
          voidEvent.occurred_at,
          voidEvent.brew_session_id,
          movement.op_id,
          input.device_id,
          null,
        ]);
      }

      return voidEvent;
    });
  }

  /**
   * RB-CONS1: строки расхода кофе сессии (списания при создании).
   * JOIN coffee_lot БЕЗ фильтра deleted_at — tombstone-партия видима
   * (lot_deleted = true, бейдж «УДАЛЕНО»; прецедент RB-EQ3 EQ-9).
   * Порядок: brew_log_coffee_consumption.id (UUIDv7 — порядок вставки).
   * Неизвестная сессия → пустой массив.
   */
  async listConsumptionBySession(brewSessionId: string): Promise<readonly ConsumptionLinkView[]> {
    const rows = await this.db.getAll<RowConsumptionLink>(
      SELECT_CONSUMPTION_LINKS_SQL,
      [brewSessionId],
    );
    return rows.map((row) => ({
      lot_id: row.lot_id,
      lot_name: row.lot_name,
      grams: row.grams,
      share_bps: row.share_bps,
      lot_deleted: row.lot_deleted_at !== null,
      lot_currency: row.lot_currency,
    }));
  }
}