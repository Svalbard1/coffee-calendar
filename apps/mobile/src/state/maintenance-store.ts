/**
 * MaintenanceStore (RB-MNT1, бриф §7): zustand-стор экрана
 * «Обслуживание» поверх MaintenanceRepository.
 *
 * Конвенции — equipment-store/brew-session-store:
 * - загрузка списка с requestId-гейтом гонки (прецедент loadAnalytics
 *   RB-FIN2): устаревший ответ не перетирает более свежий запрос;
 * - слот ошибки `error` (прецедент L2): безопасное сообщение
 *   (код домена/repository + текст), неизвестные ошибки — общая фраза;
 * - мутации после успеха перезагружают список;
 * - device_id для отмены события резолвится через DeviceIdSource
 *   (finding F-1: сигнатура фабрики расширена относительно брифа §7 —
 *   третий параметр); performed_at/occurred_at проставляет стор
 *   (момент вызова, конвенция Date.now() сторов; тесты передают
 *   фиксированный момент через параметр).
 */
import { create } from 'zustand';

import { EquipmentRepository, EquipmentRepositoryError } from '../repositories/equipment-repository';
import {
  MaintenanceRepository,
  MaintenanceRepositoryError,
} from '../repositories/maintenance-repository';
import { EquipmentValidationError } from '../domain/equipment/validation';
import { MaintenanceValidationError } from '../domain/maintenance/validation';
import type {
  MaintenanceEvent,
  MaintenanceEventView,
  MaintenanceRule,
  MaintenanceRuleView,
  NewMaintenanceRuleInput,
} from '../domain/maintenance/types';
import type { Equipment } from '../domain/equipment/types';
import type { DeviceIdSource } from './device-identity';

/**
 * Безопасное описание ошибки для баннера UI: код домена/repository +
 * сообщение; неизвестные ошибки — общая фраза (прецедент
 * equipment-store.describeError, Stage 4.1 §8).
 */
export function describeMaintenanceError(error: unknown): string {
  if (error instanceof MaintenanceValidationError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof MaintenanceRepositoryError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof EquipmentValidationError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof EquipmentRepositoryError) {
    return `${error.code}: ${error.message}`;
  }
  return 'Непредвиденная ошибка; повторите попытку.';
}

/** Состояние стора «Обслуживание» (бриф §7). */
export interface MaintenanceStoreState {
  /** Активные правила с расчётным состоянием (список экрана). */
  rules: MaintenanceRuleView[];
  /** Идёт загрузка списка правил. */
  loading: boolean;
  /** Безопасное сообщение ошибки списка/мутаций (null — без ошибки). */
  error: string | null;
  /** Активное оборудование для выбора при создании правила. */
  equipment: Equipment[];
  /** История выбранного правила (маршрут [id].tsx): события + флаг отмены. */
  events: MaintenanceEventView[];
  /** Id правила, история которого открыта (для перезагрузки после мутаций). */
  eventsRuleId: string | null;
  /** Безопасное сообщение ошибки загрузки истории (отдельный слот от error). */
  eventsError: string | null;
  /** Загрузить список активных правил (requestId-гейт гонки). */
  loadRules(): Promise<void>;
  /** Загрузить активное оборудование (пикир создания правила). */
  loadEquipment(): Promise<void>;
  /** Загрузить историю события по правилу (requestId-гейт гонки). */
  loadRuleEvents(ruleId: string): Promise<void>;
  /**
   * Создать правило (интервал, Q1=(a)). Успех — созданное правило +
   * перезгруженный список; неудача — null + error.
   */
  createRule(input: NewMaintenanceRuleInput): Promise<MaintenanceRule | null>;
  /**
   * Отметить правило выполненным: событие с performed_at = сейчас
   * (или переданный момент — для тестов); успех — событие +
   * перезгруженный список; неудача — null + error.
   */
  markPerformed(
    ruleId: string,
    options?: { notes?: string | null; performedAtIso?: string },
  ): Promise<MaintenanceEvent | null>;
  /**
   * Отменить событие (зеркало maintenance_void, Q2=(a)): device_id
   * резолвится через DeviceIdSource (B-11, finding F-1). Успех —
   * true + перезгруженная история; неудача — false + error.
   */
  voidEvent(eventId: string, options?: { reason?: string | null }): Promise<boolean>;
  /** Архивировать правило (tombstone, О-1/EQ-10). Успех — true + перезагрузка. */
  archiveRule(ruleId: string): Promise<boolean>;
}

/**
 * Фабрика стора Maintenance: репозитории и источник device_id
 * внедряются (тесты — фейковые репозитории и FakeSecureStore).
 */
export function createMaintenanceStore(
  maintenanceRepo: MaintenanceRepository,
  equipmentRepo: EquipmentRepository,
  deviceIdSource: DeviceIdSource,
) {
  // RB-MNT1: возрастающий id последнего запроса списка правил и
  // истории — устаревший ответ не перетирает более свежий запрос
  // (прецедент analyticsRequestId RB-FIN2).
  let rulesRequestId = 0;
  let eventsRequestId = 0;

  return create<MaintenanceStoreState>()((set, get) => ({
    rules: [],
    loading: false,
    error: null,
    equipment: [],
    events: [],
    eventsRuleId: null,
    eventsError: null,

    async loadRules() {
      const requestId = ++rulesRequestId;
      set({ loading: true, error: null });
      try {
        const rules = await maintenanceRepo.listActiveRules();
        if (requestId !== rulesRequestId) {
          return; // Устаревший ответ: запущен более свежий запрос.
        }
        set({ rules, loading: false });
      } catch (error) {
        if (requestId !== rulesRequestId) {
          return;
        }
        set({ rules: [], loading: false, error: describeMaintenanceError(error) });
      }
    },

    async loadEquipment() {
      set({ error: null });
      try {
        const equipment = await equipmentRepo.listActiveEquipment();
        set({ equipment });
      } catch (error) {
        set({ error: describeMaintenanceError(error) });
      }
    },

    async loadRuleEvents(ruleId) {
      const requestId = ++eventsRequestId;
      set({ eventsError: null });
      try {
        const events = await maintenanceRepo.listEventsByRule(ruleId);
        if (requestId !== eventsRequestId) {
          return; // Устаревший ответ: открыто другое правило.
        }
        set({ events, eventsRuleId: ruleId });
      } catch (error) {
        if (requestId !== eventsRequestId) {
          return;
        }
        set({ events: [], eventsRuleId: ruleId, eventsError: describeMaintenanceError(error) });
      }
    },

    async createRule(input) {
      set({ error: null });
      try {
        const rule = await maintenanceRepo.createRule(input);
        await get().loadRules();
        return rule;
      } catch (error) {
        set({ error: describeMaintenanceError(error) });
        return null;
      }
    },

    async markPerformed(ruleId, options) {
      set({ error: null });
      try {
        const performedAtIso = options?.performedAtIso ?? new Date().toISOString();
        const event = await maintenanceRepo.createEvent({
          maintenance_rule_id: ruleId,
          performed_at: performedAtIso,
          notes: options?.notes ?? null,
        });
        await get().loadRules();
        // Если открыта история именно этого правила — обновить и её.
        if (get().eventsRuleId === ruleId) {
          await get().loadRuleEvents(ruleId);
        }
        return event;
      } catch (error) {
        set({ error: describeMaintenanceError(error) });
        return null;
      }
    },

    async voidEvent(eventId, options) {
      set({ error: null });
      try {
        const deviceId = await deviceIdSource.getDeviceId();
        await maintenanceRepo.voidEvent(eventId, {
          occurred_at: new Date().toISOString(),
          device_id: deviceId,
          reason: options?.reason ?? null,
        });
        // next_due пересчитывается от предыдущего не-отменённого события:
        // перезагрузить историю открытого правила (если событие из него)
        // и список правил.
        const openRuleId = get().eventsRuleId;
        const inOpenHistory = get().events.some(
          (item) => item.event.id === eventId && item.event.maintenance_rule_id === openRuleId,
        );
        if (openRuleId !== null && inOpenHistory) {
          await get().loadRuleEvents(openRuleId);
        }
        await get().loadRules();
        return true;
      } catch (error) {
        set({ error: describeMaintenanceError(error) });
        return false;
      }
    },

    async archiveRule(ruleId) {
      set({ error: null });
      try {
        await maintenanceRepo.tombstoneRule(ruleId);
        await get().loadRules();
        return true;
      } catch (error) {
        set({ error: describeMaintenanceError(error) });
        return false;
      }
    },
  }));
}