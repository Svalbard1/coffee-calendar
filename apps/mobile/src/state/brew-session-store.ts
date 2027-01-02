/**
 * Стор BrewSession (RB-UI4, план §5): список сессий, детали открытой
 * сессии + её неизменяемый снимок (D1/RD-B3), создание сессии и отмена
 * (BREW_VOID, B-8).
 *
 * Паттерн — inventory-store (RB-UI3): фабрика принимает зависимости
 * (репозиторий, источник device_id, генератор UUIDv7); op_id генерируется
 * ОДИН раз на отправку формы и хранится в pending-слоте до успеха (Б-12:
 * повторная отправка после неудачи использует тот же op_id — идемпотентная
 * доставка); ошибки маппятся в безопасные сообщения describeError (без
 * утечки деталей, §8 брифа).
 *
 * device_id — из ячейки SecureStore `coffee-calendar-device-id` (B-11),
 * НЕ ячейка ключа БД (device-identity.ts).
 *
 * Моменты времени: occurred_at создаваемой сессии и события отмены
 * фиксируются текущим временем устройства при отправке формы (Q2=(a),
 * B-11 — дату фиксирует устройство, а не часы репозитория).
 */
import { create } from 'zustand';

import type {
  BrewSessionView,
  ConsumptionLinkView,
  LotAllocation,
  NewBrewSessionInput,
  NewBrewVoidInput,
  RecipeSnapshot,
} from '../domain/brew-session/types';
import { BrewSessionValidationError } from '../domain/brew-session/validation';
import { deriveSessionCurrency } from '../domain/brew-session/cost';
import type { SessionCostReason } from '../domain/brew-session/cost';
import {
  aggregateBrewSessionAnalytics,
  analyticsCutoffIso,
  ANALYTICS_PRESETS,
  type AnalyticsPresetId,
  type BrewSessionAnalytics,
} from '../domain/brew-session/analytics';
import { generateUuidV7, type RandomSource } from '../domain/recipe/uuid';
import {
  BrewSessionRepository,
  BrewSessionRepositoryError,
} from '../repositories/brew-session-repository';
import type { DeviceIdSource } from './device-identity';

/**
 * RB-FIN1: производная валюта сессии для отображения стоимости (Q2).
 * Заполняется loadConsumptionLinks из валют партий строк расхода.
 */
export interface BrewSessionCostDisplay {
  readonly sessionId: string;
  /** Единая валюта среди партий сессии; null — не определена (см. reason). */
  readonly currency: string | null;
  readonly reason: SessionCostReason;
}

/**
 * Черновик формы создания сессии — UI-сужение доменных диапазонов:
 * rating 1–5 (Q3=(a); домен разрешает целое >= 1), totalDoseOverride —
 * ручная масса целыми граммами >= 1 (Q4=(a), N-13); null/undefined —
 * «без оценки» / рассчитанная масса.
 */
export interface CreateSessionDraft {
  /** UUID рецепта (ACTIVE, не удалён — B-6 на стороне repository). */
  recipeId: string;
  /** Количество порций, целое >= 1. */
  servingsCount: number;
  /** Оценка 1–5; null/undefined — без оценки (по умолчанию). */
  rating?: number | null;
  /** Фактическое время заваривания, сек, целое >= 1; опционально. */
  actualBrewTimeS?: number | null;
  /** Фактический выход напитка, г, целое >= 1; опционально. */
  actualYieldG?: number | null;
  /** Ручная суммарная масса, г, целое >= 1 (N-13); иначе рассчитанная. */
  totalDoseOverride?: number | null;
  /** Заметка пользователя; опционально (R1). */
  notes?: string | null;
  /**
   * Идентификаторы ACTIVE Equipment для связи с приготовлением (RB-EQ3,
   * EQ-3): 0..N, пустой/отсутствующий — «без оборудования». Порядок
   * сохраняется (порядок вставки связи). Валидация формата/дублей — домен,
   * существование/активность — repository (EQUIPMENT_NOT_ACTIVE).
   */
  equipmentIds?: readonly string[];
  /**
   * Выбор партии на каждый COFFEE-компонент рецепта (RB-CONS1, Q3):
   * ingredientPosition — позиция компонента, lotId — UUIDv7 партии.
   * ОБЯЗАТЕЛЬНО: каждый COFFEE-компонент покрыт (LOT_ALLOCATION_REQUIRED);
   * соответствие рецепту, существование и остаток партий проверяет
   * repository (И-9/RD-B4); одинаковые партии сливает repository.
   */
  lotAllocations: readonly LotAllocation[];
  /** Подтверждение перерасхода партии (RD-B4): true разрешает дефицит (Q1=(a)). */
  confirmOverdraft?: boolean;
}

/**
 * Детали дефицита партии для диалога подтверждения RD-B4 (RB-CONS1,
 * Q1=(a)): партия, текущий остаток, требуется, ожидаемый результат.
 */
export interface PendingShortage {
  readonly lotId: string;
  readonly lotName: string;
  readonly balanceGrams: number;
  readonly requiredGrams: number;
  readonly resultingBalanceGrams: number;
}

export interface BrewSessionStoreState {
  /** Список сессий в порядке repository.list() (occurred_at DESC, id DESC). */
  sessions: BrewSessionView[];
  /** Сессия открытого экрана деталей (null — экран закрыт/не найдена). */
  detail: BrewSessionView | null;
  /**
   * RB-FIN1 (Q2): производная валюта открытой сессии — выводится из валют
   * партий строк расхода (purchase-факты immutable; валюта в brew_session
   * не хранится). Замороженная calculated_cost читается из
   * detail.calculated_cost. Ключуется по sessionId: гонка
   * loadDetail/loadConsumptionLinks не подставит валюту чужой сессии.
   */
  detailCost: BrewSessionCostDisplay | null;
  /** Неизменяемый снимок рецепта открытой сессии (D1; null — нет). */
  snapshot: RecipeSnapshot | null;
  /** Идёт загрузка списка/деталей. */
  loading: boolean;
  /** Безопасное сообщение последней ошибки (null — ошибок нет). */
  error: string | null;
  /**
   * Б-12: op_id неотправленных/незавершённых операций по слотам формы
   * (`create:<recipeId>`, `void:<sessionId>`); слот живёт до успеха.
   */
  pendingOpIds: Record<string, string>;
  /**
   * RD-B4: детали дефицита партии последней неудавшейся отправки
   * (null — диалога нет). confirmShortage() повторяет ту же отправку с
   * confirmOverdraft=true и тем же op_id (неудачная транзакция ничего
   * не записала — Б-12).
   */
  pendingShortage: PendingShortage | null;
  /**
   * Строки расхода кофе по сессиям (RB-CONS1): ключ — id сессии;
   * загружаются loadConsumptionLinks при открытии экрана деталей.
   */
  consumptionLinks: Record<string, ConsumptionLinkView[]>;
  /**
   * RB-FIN2: агрегат аналитики себестоимости выбранного периода (null —
   * ещё не загружена или ошибка). Перезагружается loadAnalytics() при
   * открытии экрана «Аналитика стоимости» и при переключении пресета.
   */
  analytics: BrewSessionAnalytics | null;
  /** Выбранный пресет периода экрана аналитики (дефолт — '30d', Q2=(a)). */
  analyticsPreset: AnalyticsPresetId;
  /** Идёт загрузка аналитики. */
  analyticsLoading: boolean;
  /**
   * RB-FIN2: безопасное сообщение ошибки аналитики. Отдельный слот от
   * `error` (прецедент L2 equipment-store): экран «Аналитика стоимости»
   * не смешивает свои ошибки с ошибками списка/деталей.
   */
  analyticsError: string | null;
  /** Перезагрузить список сессий. */
  loadList(): Promise<void>;
  /** Загрузить детали сессии + её снимок (D1). */
  loadDetail(id: string): Promise<void>;
  /** Загрузить строки расхода кофе сессии (RB-CONS1; tombstone-партии видимы). */
  loadConsumptionLinks(sessionId: string): Promise<void>;
  /**
   * RB-FIN2: загрузить аналитику себестоимости за период пресета
   * (read-only). Cutoff считается от часов устройства в момент вызова
   * (Q2=(a)); пресет 'all' — ветка SQL без фильтра. Ошибка —
   * analyticsError (безопасное сообщение), analytics обнуляется.
   */
  loadAnalytics(presetId: AnalyticsPresetId): Promise<void>;
  /**
   * Создать сессию: атомарно (сессия + снимок + состав + связи equipment +
   * расход кофе, транзакция repository). Успех — созданная view (для
   * перехода в детали) и перезгруженный список; дефицит без подтверждения
   * (RD-B4) — null + pendingShortage (диалог, без error); прочая неудача —
   * null + безопасное сообщение.
   */
  createSession(draft: CreateSessionDraft): Promise<BrewSessionView | null>;
  /**
   * Подтвердить дефицит партии (RD-B4): повторная отправка ТОГО ЖЕ черновика
   * с confirmOverdraft=true и тем же op_id (слот Б-12 сохраняется между
   * отправками). Без pendingShortage — no-op (null).
   */
  confirmShortage(): Promise<BrewSessionView | null>;
  /** Отменить диалог RD-B4: очистить pendingShortage (отправка не повторяется). */
  cancelShortage(): void;
  /**
   * Отменить сессию (BREW_VOID, B-8): одна строка brew_void на сессию;
   * повторная отмена отклоняется доменом (ALREADY_VOIDED). reason
   * опционален (пустая строка → null).
   */
  voidSession(sessionId: string, reason?: string | null): Promise<boolean>;
  /** Сбросить сообщение ошибки (перед новой отправкой формы). */
  clearError(): void;
}

/**
 * Безопасное описание ошибки для UI (паттерн inventory-store, §8 брифа):
 * код доменной/repository-ошибки + сообщение валидации (только имена полей
 * и числовые значения — пользовательские данные в диагностику не
 * включаются). Неизвестные ошибки — обобщённо, без утечки деталей.
 */
export function describeBrewSessionError(error: unknown): string {
  if (error instanceof BrewSessionValidationError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof BrewSessionRepositoryError) {
    return `${error.code}: ${error.message}`;
  }
  return 'Непредвиденная ошибка; повторите попытку.';
}

function withoutKey(source: Record<string, string>, key: string): Record<string, string> {
  const next = { ...source };
  delete next[key];
  return next;
}

/** Нормализация опциональной заметки/причины: пусто → undefined (поле не пишется). */
function normalizeOptionalText(value: string | null | undefined): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * Фабрика стора BrewSession: репозиторий, источник device_id и генератор
 * UUIDv7 внедряются. Мутации после успеха перезагружают список; отмена —
 * также детали и снимок открытой сессии.
 */
export function createBrewSessionStore(
  repo: BrewSessionRepository,
  deviceIdSource: DeviceIdSource,
  randomSource: RandomSource,
) {
  // RD-B4: черновик последней неудавшейся отправки (дефицит без
  // подтверждения). Живёт в замыкании фабрики: confirmShortage() повторяет
  // ровно его с confirmOverdraft=true; cancelShortage()/успех — обнуляют.
  let pendingShortageDraft: CreateSessionDraft | null = null;
  // RB-FIN2: возрастающий id последнего запроса аналитики: устаревший ответ
  // (предыдущий пресет) не перетирает результат более свежего запроса.
  let analyticsRequestId = 0;
  return create<BrewSessionStoreState>()((set, get) => ({
    sessions: [],
    detail: null,
    detailCost: null,
    snapshot: null,
    loading: false,
    error: null,
    pendingOpIds: {},
    pendingShortage: null,
    consumptionLinks: {},
    analytics: null,
    analyticsPreset: '30d',
    analyticsLoading: false,
    analyticsError: null,

    async loadList() {
      set({ loading: true, error: null });
      try {
        const sessions = await repo.list();
        set({ sessions, loading: false });
      } catch (error) {
        set({ sessions: [], loading: false, error: describeBrewSessionError(error) });
      }
    },

    async loadDetail(id) {
      set({ loading: true, error: null });
      try {
        const detail = await repo.getById(id);
        const snapshot = detail === null ? null : await repo.getSnapshot(id);
        set({ detail, snapshot, loading: false });
      } catch (error) {
        set({ detail: null, snapshot: null, loading: false, error: describeBrewSessionError(error) });
      }
    },

    async loadConsumptionLinks(sessionId) {
      try {
        const links = await repo.listConsumptionBySession(sessionId);
        set({
          consumptionLinks: { ...get().consumptionLinks, [sessionId]: [...links] },
          // RB-FIN1 Q2: производная валюта сессии — из валют партий строк
          // расхода; правило единой валюты — доменный deriveSessionCurrency.
          detailCost: {
            sessionId,
            ...deriveSessionCurrency(links.map((link) => link.lot_currency)),
          },
        });
      } catch (error) {
        set({ error: describeBrewSessionError(error) });
      }
    },

    async loadAnalytics(presetId) {
      const preset = ANALYTICS_PRESETS.find((item) => item.id === presetId);
      if (preset === undefined) {
        // Defensive: неизвестный пресет — без молчаливого подката другого
        // периода (состояние обнуляется, сообщение — в analyticsError).
        set({
          analytics: null,
          analyticsLoading: false,
          analyticsError: 'ANALYTICS_PRESET_UNKNOWN: неизвестный пресет периода',
        });
        return;
      }
      // Пресет переключается сразу (чип = выбор пользователя); результат
      // применяется, только если запрос всё ещё самый свежий.
      const requestId = ++analyticsRequestId;
      set({ analyticsPreset: presetId, analyticsLoading: true, analyticsError: null });
      try {
        // Cutoff — от часов устройства в момент вызова (Q2=(a); Date.now(),
        // конвенция мока стора); 'all' → null (ветка SQL без фильтра).
        const from = analyticsCutoffIso(preset, Date.now());
        const rows = await repo.analyticsRows(from === null ? {} : { from });
        if (requestId !== analyticsRequestId) {
          return; // Устаревший ответ: пользователь переключил пресет.
        }
        set({
          analytics: aggregateBrewSessionAnalytics(rows),
          analyticsLoading: false,
        });
      } catch (error) {
        if (requestId !== analyticsRequestId) {
          return;
        }
        set({
          analytics: null,
          analyticsLoading: false,
          analyticsError: describeBrewSessionError(error),
        });
      }
    },

    async createSession(draft) {
      set({ loading: true, error: null, pendingShortage: null });
      const slot = `create:${draft.recipeId}`;
      // Б-12: op_id генерируется один раз на отправку формы; повторная
      // отправка после неудачи использует тот же op_id (идемпотентность).
      const opId = get().pendingOpIds[slot]
        ?? await generateUuidV7(randomSource);
      set({ pendingOpIds: { ...get().pendingOpIds, [slot]: opId } });
      try {
        const deviceId = await deviceIdSource.getDeviceId();
        // Q2=(a): дата-время заваривания фиксируется при отправке формы.
        // Поля NewBrewSessionInput readonly — опциональные значения
        // добавляются условным spread при конструировании литерала.
        const input: NewBrewSessionInput = {
          recipe_id: draft.recipeId,
          servings_count: draft.servingsCount,
          occurred_at: new Date().toISOString(),
          device_id: deviceId,
          op_id: opId,
          // RB-EQ3: equipment_ids — всегда массив (пустой = «без
          // оборудования»); порядок сохраняется для порядка вставки связи.
          equipment_ids: draft.equipmentIds ?? [],
          // RB-CONS1: аллокации партий — обязательный массив (каждый
          // COFFEE-компонент покрыт); confirm_overdraft — только при
          // явном подтверждении дефицита (RD-B4).
          lot_allocations: draft.lotAllocations,
          ...(draft.confirmOverdraft === true ? { confirm_overdraft: true } : {}),
          ...(draft.rating !== undefined && draft.rating !== null
            ? { rating: draft.rating }
            : {}),
          ...(draft.actualBrewTimeS !== undefined && draft.actualBrewTimeS !== null
            ? { actual_brew_time_s: draft.actualBrewTimeS }
            : {}),
          ...(draft.actualYieldG !== undefined && draft.actualYieldG !== null
            ? { actual_yield_g: draft.actualYieldG }
            : {}),
          ...(draft.totalDoseOverride !== undefined && draft.totalDoseOverride !== null
            ? { total_dose: draft.totalDoseOverride }
            : {}),
          ...(normalizeOptionalText(draft.notes) !== undefined
            ? { notes: normalizeOptionalText(draft.notes) }
            : {}),
        };

        const session = await repo.create(input);
        // Успех: слот освобождается, список перезагружается.
        pendingShortageDraft = null;
        set({ pendingOpIds: withoutKey(get().pendingOpIds, slot) });
        const sessions = await repo.list();
        set({ sessions, loading: false });
        return session;
      } catch (error) {
        // RB-CONS1/RD-B4: дефицит без подтверждения — управление возвращается
        // UI (диалог), без error-сообщения. Слот Б-12 сохраняется:
        // confirmShortage() повторяет ту же отправку с confirmOverdraft=true
        // и тем же op_id (неудачная транзакция ничего не записала).
        if (
          error instanceof BrewSessionRepositoryError
          && error.code === 'LOT_SHORTAGE_CONFIRMATION_REQUIRED'
          && error.details !== undefined
        ) {
          const details = error.details;
          if (
            typeof details['lot_id'] === 'string'
            && typeof details['lot_name'] === 'string'
            && typeof details['balance_grams'] === 'number'
            && typeof details['required_grams'] === 'number'
            && typeof details['resulting_balance_grams'] === 'number'
          ) {
            pendingShortageDraft = draft;
            set({
              loading: false,
              pendingShortage: {
                lotId: details['lot_id'],
                lotName: details['lot_name'],
                balanceGrams: details['balance_grams'],
                requiredGrams: details['required_grams'],
                resultingBalanceGrams: details['resulting_balance_grams'],
              },
            });
            return null;
          }
        }
        // Неудача: слот сохраняется — повторная отправка использует тот же
        // op_id (Б-12); ошибка — безопасное сообщение (§8).
        set({ loading: false, error: describeBrewSessionError(error) });
        return null;
      }
    },

    async confirmShortage() {
      const draft = pendingShortageDraft;
      if (draft === null) {
        return null;
      }
      // Повторная отправка ТОГО ЖЕ черновика с подтверждением перерасхода;
      // op_id берётся из слота Б-12 (не меняется между отправками).
      return get().createSession({ ...draft, confirmOverdraft: true });
    },

    cancelShortage() {
      pendingShortageDraft = null;
      set({ pendingShortage: null });
    },

    async voidSession(sessionId, reason) {
      set({ loading: true, error: null });
      const slot = `void:${sessionId}`;
      const opId = get().pendingOpIds[slot]
        ?? await generateUuidV7(randomSource);
      set({ pendingOpIds: { ...get().pendingOpIds, [slot]: opId } });
      try {
        const deviceId = await deviceIdSource.getDeviceId();
        const normalizedReason = normalizeOptionalText(reason);
        // Поля NewBrewVoidInput readonly — reason добавляется условным
        // spread при конструировании литерала.
        const input: NewBrewVoidInput = {
          occurred_at: new Date().toISOString(),
          device_id: deviceId,
          op_id: opId,
          ...(normalizedReason !== undefined ? { reason: normalizedReason } : {}),
        };
        await repo.voidBrewSession(sessionId, input);
        // Успех: слот освобождается; детали, снимок и список перезагружаются
        // (бейдж «ОТМЕНЕНА» в списке — Q5=(a)).
        set({ pendingOpIds: withoutKey(get().pendingOpIds, slot) });
        const detail = await repo.getById(sessionId);
        const snapshot = detail === null ? null : await repo.getSnapshot(sessionId);
        const sessions = await repo.list();
        set({ detail, snapshot, sessions, loading: false });
        return true;
      } catch (error) {
        // Неудача: слот сохраняется (Б-12); ALREADY_VOIDED при повторной
        // отмене приходит через describeBrewSessionError (§8).
        set({ loading: false, error: describeBrewSessionError(error) });
        return false;
      }
    },

    clearError() {
      set({ error: null });
    },
  }));
}