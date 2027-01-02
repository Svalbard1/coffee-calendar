/**
 * Тесты MaintenanceStore (RB-MNT1, бриф §7): начальное состояние,
 * requestId-гейт гонок loadRules/loadRuleEvents, слот ошибки, действия
 * createRule/markPerformed/voidEvent/archiveRule, резолв device_id
 * через DeviceIdSource (finding F-1). Реальный SQLite (node:sqlite),
 * репозитории — настоящие, DeviceIdSource — фейковый.
 */
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import { EquipmentRepository } from '../src/repositories/equipment-repository';
import {
  MaintenanceRepository,
  MaintenanceRepositoryError,
} from '../src/repositories/maintenance-repository';
import { createMaintenanceStore } from '../src/state/maintenance-store';
import type { DeviceIdSource } from '../src/state/device-identity';
import type {
  MaintenanceEventView,
  MaintenanceRuleView,
} from '../src/domain/maintenance/types';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';

const DEVICE_ID = '018f3b2e-7c4a-7abc-8cde-f012345678f1';
const TS = '2026-12-26T10:00:00.000Z';

interface TestContext {
  db: CoffeeCalendarDatabase;
  maintenanceRepo: MaintenanceRepository;
  equipmentRepo: EquipmentRepository;
  store: ReturnType<typeof createMaintenanceStore>;
  now: { iso: string };
}

const fakeDeviceIdSource: DeviceIdSource = {
  getDeviceId: async () => DEVICE_ID,
};

async function createTestContext(): Promise<TestContext> {
  const secureStore = new FakeSecureStore();
  const keyProvider = new SecureStoreKeyProvider(secureStore, new FakeCsprng());
  const db = new CoffeeCalendarDatabase({
    databaseName: 'maintenance-store-test.db',
    keyProvider,
    migrations: BUILT_IN_MIGRATIONS,
    createExecutor: async () => new ScriptedExecutor(
      new NodeSqliteExecutor(),
      { cipherVersion: '4.5.7', probes: ['readable', 'readable'] },
    ),
    lockTimeoutMs: 1000,
  });
  await db.initialize();
  const now = { iso: TS };
  const equipmentRepo = new EquipmentRepository({
    db, randomSource: new FakeCsprng(), nowIso: () => now.iso,
  });
  const maintenanceRepo = new MaintenanceRepository({
    db, randomSource: new FakeCsprng(), nowIso: () => now.iso,
  });
  const store = createMaintenanceStore(maintenanceRepo, equipmentRepo, fakeDeviceIdSource);
  return { db, maintenanceRepo, equipmentRepo, store, now };
}

async function seedEquipment(ctx: TestContext): Promise<string> {
  const equipment = await ctx.equipmentRepo.createEquipment({
    type_code: 'coffee_machine',
    name: 'Тестовая кофемашина',
  });
  return equipment.id;
}

describe('maintenance-store — начальное состояние и загрузка', () => {
  it('пустой стор: rules=[], loading=false, error=null', async () => {
    const ctx = await createTestContext();
    const state = ctx.store.getState();
    expect(state.rules).toEqual([]);
    expect(state.loading).toBe(false);
    expect(state.error).toBeNull();
    expect(state.events).toEqual([]);
    expect(state.eventsRuleId).toBeNull();
    expect(state.eventsError).toBeNull();
  });

  it('loadRules загружает активные правила', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });

    await ctx.store.getState().loadRules();

    const state = ctx.store.getState();
    expect(state.rules.length).toBe(1);
    expect(state.rules[0].rule.interval_days).toBe(30);
    expect(state.rules[0].status).toBe('never');
    expect(state.loading).toBe(false);
    expect(state.error).toBeNull();
  });

  it('ошибка загрузки попадает в слот error, rules очищаются', async () => {
    const ctx = await createTestContext();
    ctx.maintenanceRepo.listActiveRules = async () => {
      throw new MaintenanceRepositoryError('EQUIPMENT_NOT_FOUND', 'тест');
    };

    await ctx.store.getState().loadRules();

    const state = ctx.store.getState();
    expect(state.rules).toEqual([]);
    expect(state.error).toContain('EQUIPMENT_NOT_FOUND');
    expect(state.loading).toBe(false);
  });
});

describe('maintenance-store — requestId-гейт гонок', () => {
  it('loadRules: устаревший ответ не перетирает более свежий', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });

    // Первый вызов — «долгий»: резолвится вручную ПОСЛЕ второго.
    const holder: { release: ((views: MaintenanceRuleView[]) => void) | null } = {
      release: null,
    };
    let callCount = 0;
    const original = ctx.maintenanceRepo.listActiveRules.bind(ctx.maintenanceRepo);
    ctx.maintenanceRepo.listActiveRules = async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<MaintenanceRuleView[]>((resolve) => {
          holder.release = resolve;
        });
      }
      return original();
    };

    const first = ctx.store.getState().loadRules(); // requestId = 1
    const second = ctx.store.getState().loadRules(); // requestId = 2
    await second;
    expect(ctx.store.getState().rules.length).toBe(1);

    // Устаревший первый ответ (пустой список) приходит позже.
    holder.release?.([]);
    await first;

    // Гейт: результат второго запроса остаётся в сторе.
    const state = ctx.store.getState();
    expect(state.rules.length).toBe(1);
    expect(state.rules[0].rule.id).toBe(rule.id);
  });

  it('loadRuleEvents: устаревшая история не перетирает открытое правило', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const ruleA = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });
    const ruleB = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 60,
    });
    await ctx.maintenanceRepo.createEvent({
      maintenance_rule_id: ruleA.id,
      performed_at: '2026-12-18T10:00:00.000Z',
    });
    await ctx.maintenanceRepo.createEvent({
      maintenance_rule_id: ruleB.id,
      performed_at: '2026-12-20T10:00:00.000Z',
    });

    const holder: { release: (() => void) | null } = { release: null };
    let callCount = 0;
    const original = ctx.maintenanceRepo.listEventsByRule.bind(ctx.maintenanceRepo);
    ctx.maintenanceRepo.listEventsByRule = async (ruleId: string) => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<MaintenanceEventView[]>((resolve) => {
          holder.release = () => resolve(original(ruleId));
        });
      }
      return original(ruleId);
    };

    const first = ctx.store.getState().loadRuleEvents(ruleA.id); // requestId = 1
    const second = ctx.store.getState().loadRuleEvents(ruleB.id); // requestId = 2
    await second;
    expect(ctx.store.getState().eventsRuleId).toBe(ruleB.id);

    holder.release?.();
    await first;

    const state = ctx.store.getState();
    expect(state.eventsRuleId).toBe(ruleB.id);
    expect(state.events.length).toBe(1);
    expect(state.events[0].event.maintenance_rule_id).toBe(ruleB.id);
  });
});

describe('maintenance-store — действия', () => {
  it('createRule: правило создаётся и список перезагружается', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);

    const rule = await ctx.store.getState().createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });

    expect(rule).not.toBeNull();
    const state = ctx.store.getState();
    expect(state.rules.length).toBe(1);
    expect(state.error).toBeNull();
  });

  it('createRule: неизвестное equipment → слот ошибки, правило не создаётся', async () => {
    const ctx = await createTestContext();
    const missing = '018f3b2e-7c4a-7abc-8cde-f012345678a9';

    const rule = await ctx.store.getState().createRule({
      equipment_id: missing,
      rule_type: 'interval_days',
      interval_days: 30,
    });

    expect(rule).toBeNull();
    const state = ctx.store.getState();
    expect(state.error).toContain('EQUIPMENT_NOT_FOUND');
    expect(state.rules).toEqual([]);
  });

  it('markPerformed: событие создаётся, next_due пересчитывается', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });
    await ctx.store.getState().loadRules();

    const event = await ctx.store.getState().markPerformed(rule.id, {
      performedAtIso: '2026-12-25T09:00:00.000Z',
      notes: 'тест',
    });

    expect(event).not.toBeNull();
    const state = ctx.store.getState();
    expect(state.rules.length).toBe(1);
    expect(state.rules[0].last_performed_at).toBe('2026-12-25T09:00:00.000Z');
    expect(state.rules[0].next_due_at).toBe('2027-01-24T09:00:00.000Z');
    expect(state.error).toBeNull();
  });

  it('markPerformed: невалидный id → слот ошибки', async () => {
    const ctx = await createTestContext();
    const event = await ctx.store.getState().markPerformed('не-id');
    expect(event).toBeNull();
    expect(ctx.store.getState().error).toContain('MAINTENANCE_EVENT_RULE_ID_INVALID');
  });

  it('voidEvent: device_id резолвится через DeviceIdSource (F-1)', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });
    const event = await ctx.maintenanceRepo.createEvent({
      maintenance_rule_id: rule.id,
      performed_at: '2026-12-20T10:00:00.000Z',
    });

    const ok = await ctx.store.getState().voidEvent(event.id, { reason: 'тест' });

    expect(ok).toBe(true);
    const voidRows = await ctx.db.getAll<Record<string, unknown>>(
      'SELECT op_id, correction_of, device_id, reason FROM maintenance_void',
    );
    expect(voidRows.length).toBe(1);
    expect(voidRows[0].device_id).toBe(DEVICE_ID);
    expect(voidRows[0].reason).toBe('тест');
    expect(voidRows[0].correction_of).toBe(event.id);
  });

  it('voidEvent: повторная отмена → слот ошибки, состояние не меняется', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });
    const event = await ctx.maintenanceRepo.createEvent({
      maintenance_rule_id: rule.id,
      performed_at: '2026-12-20T10:00:00.000Z',
    });
    await ctx.store.getState().voidEvent(event.id);

    const ok = await ctx.store.getState().voidEvent(event.id);

    expect(ok).toBe(false);
    expect(ctx.store.getState().error).toContain('MAINTENANCE_EVENT_ALREADY_VOIDED');
  });

  it('archiveRule: правило уходит в tombstone и исчезает из списка', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });
    await ctx.store.getState().loadRules();
    expect(ctx.store.getState().rules.length).toBe(1);

    const ok = await ctx.store.getState().archiveRule(rule.id);

    expect(ok).toBe(true);
    expect(ctx.store.getState().rules).toEqual([]);
    expect(ctx.store.getState().error).toBeNull();
  });

  it('archiveRule: неизвестное правило → слот ошибки', async () => {
    const ctx = await createTestContext();
    const missing = '018f3b2e-7c4a-7abc-8cde-f012345678c9';

    const ok = await ctx.store.getState().archiveRule(missing);

    expect(ok).toBe(false);
    expect(ctx.store.getState().error).toContain('MAINTENANCE_RULE_NOT_FOUND');
  });
});