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
  NewBrewSessionInput,
  NewBrewVoidInput,
  RecipeSnapshot,
} from '../domain/brew-session/types';
import { BrewSessionValidationError } from '../domain/brew-session/validation';
import { generateUuidV7, type RandomSource } from '../domain/recipe/uuid';
import {
  BrewSessionRepository,
  BrewSessionRepositoryError,
} from '../repositories/brew-session-repository';
import type { DeviceIdSource } from './device-identity';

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
}

export interface BrewSessionStoreState {
  /** Список сессий в порядке repository.list() (occurred_at DESC, id DESC). */
  sessions: BrewSessionView[];
  /** Сессия открытого экрана деталей (null — экран закрыт/не найдена). */
  detail: BrewSessionView | null;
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
  /** Перезагрузить список сессий. */
  loadList(): Promise<void>;
  /** Загрузить детали сессии + её снимок (D1). */
  loadDetail(id: string): Promise<void>;
  /**
   * Создать сессию: атомарно (сессия + снимок + состав + связи equipment,
   * транзакция repository). Успех — созданная view (для перехода в детали)
   * и перезгруженный список; неудача — null + безопасное сообщение.
   */
  createSession(draft: CreateSessionDraft): Promise<BrewSessionView | null>;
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
  return create<BrewSessionStoreState>()((set, get) => ({
    sessions: [],
    detail: null,
    snapshot: null,
    loading: false,
    error: null,
    pendingOpIds: {},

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

    async createSession(draft) {
      set({ loading: true, error: null });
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
        set({ pendingOpIds: withoutKey(get().pendingOpIds, slot) });
        const sessions = await repo.list();
        set({ sessions, loading: false });
        return session;
      } catch (error) {
        // Неудача: слот сохраняется — повторная отправка использует тот же
        // op_id (Б-12); ошибка — безопасное сообщение (§8).
        set({ loading: false, error: describeBrewSessionError(error) });
        return null;
      }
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