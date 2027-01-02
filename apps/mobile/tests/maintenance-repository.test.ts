/**
 * Тесты MaintenanceRepository (RB-MNT1, бриф §6) поверх полного стека
 * Database Layer + реального SQLite (node:sqlite — НЕ native SQLCipher):
 * create/update/tombstone/list правил; неизменяемость equipment_id и
 * rule_type; createEvent (денормализация equipment_id); voidEvent
 * (UNIQUE-повтор отклоняется; событие append-only; next_due
 * пересчитывается от предыдущего не-отменённого события; после отмены
 * ВСЕХ событий → 'never'); tombstone Equipment правило не каскадирует
 * (EQ-15); FK RESTRICT; запрет физического удаления триггерами 009.
 */
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import { BUILT_IN_MIGRATIONS } from '../src/db/migrations';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import { EquipmentRepository } from '../src/repositories/equipment-repository';
import {
  MaintenanceRepository,
  MaintenanceRepositoryError,
} from '../src/repositories/maintenance-repository';
import { MaintenanceValidationError } from '../src/domain/maintenance/validation';
import type { MaintenanceRuleUpdateInput } from '../src/domain/maintenance/types';
import { generateUuidV7 } from '../src/domain/recipe/uuid';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';

const TS = '2026-12-26T10:00:00.000Z';
const DEVICE_ID = 'device-test';

interface TestContext {
  db: CoffeeCalendarDatabase;
  maintenanceRepo: MaintenanceRepository;
  equipmentRepo: EquipmentRepository;
  now: { iso: string };
}

async function createTestContext(): Promise<TestContext> {
  const secureStore = new FakeSecureStore();
  const keyProvider = new SecureStoreKeyProvider(secureStore, new FakeCsprng());
  const db = new CoffeeCalendarDatabase({
    databaseName: 'maintenance-repo-test.db',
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
  return { db, maintenanceRepo, equipmentRepo, now };
}

async function seedEquipment(
  ctx: TestContext,
  name = 'Тестовая кофемашина',
): Promise<string> {
  const equipment = await ctx.equipmentRepo.createEquipment({
    type_code: 'coffee_machine',
    name,
  });
  return equipment.id;
}

function expectRepoError(fn: () => Promise<unknown>, code: string): Promise<void> {
  return fn().then(
    (value) => {
      throw new Error(`Ожидалась ${code}, но вызов успешно вернул: ${String(value)}`);
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(MaintenanceRepositoryError);
      expect((error as MaintenanceRepositoryError).code).toBe(code);
    },
  );
}

describe('maintenance-repository — createRule', () => {
  it('создаёт правило: UUIDv7 id, created_at = updated_at, deleted_at null', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);

    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });

    expect(rule.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(rule.equipment_id).toBe(equipmentId);
    expect(rule.rule_type).toBe('interval_days');
    expect(rule.interval_days).toBe(30);
    expect(rule.created_at).toBe(TS);
    expect(rule.updated_at).toBe(TS);
    expect(rule.deleted_at).toBeNull();
  });

  it('неизвестное equipment → EQUIPMENT_NOT_FOUND', async () => {
    const ctx = await createTestContext();
    const missing = await generateUuidV7(new FakeCsprng());

    await expectRepoError(
      () => ctx.maintenanceRepo.createRule({
        equipment_id: missing,
        rule_type: 'interval_days',
        interval_days: 30,
      }),
      'EQUIPMENT_NOT_FOUND',
    );
  });

  it('tombstone equipment → EQUIPMENT_NOT_ACTIVE (EQ-15)', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    await ctx.equipmentRepo.tombstoneEquipment(equipmentId);

    await expectRepoError(
      () => ctx.maintenanceRepo.createRule({
        equipment_id: equipmentId,
        rule_type: 'interval_days',
        interval_days: 30,
      }),
      'EQUIPMENT_NOT_ACTIVE',
    );
  });

  it('невалидный вход → MaintenanceValidationError', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);

    await expect(ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 0,
    })).rejects.toBeInstanceOf(MaintenanceValidationError);
  });
});

describe('maintenance-repository — updateRule', () => {
  it('меняет interval_days, обновляет updated_at', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });

    ctx.now.iso = '2026-12-27T12:00:00.000Z';
    const updated = await ctx.maintenanceRepo.updateRule(rule.id, { interval_days: 45 });

    expect(updated.interval_days).toBe(45);
    expect(updated.updated_at).toBe('2026-12-27T12:00:00.000Z');
    expect(updated.equipment_id).toBe(equipmentId);
    expect(updated.rule_type).toBe('interval_days');
  });

  it('тот же интервал — запись не трогаем (updated_at сохраняется)', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });

    ctx.now.iso = '2026-12-27T12:00:00.000Z';
    const updated = await ctx.maintenanceRepo.updateRule(rule.id, { interval_days: 30 });

    expect(updated.updated_at).toBe(TS);
    expect(updated.interval_days).toBe(30);
  });

  it('equipment_id/rule_type во входе отклоняются (EQ-12)', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });

    // Тип входа MaintenanceRuleUpdateInput эти поля не содержит, поэтому
    // проверяем runtime-валидацию presence-ключей через приведение.
    await expect(ctx.maintenanceRepo.updateRule(rule.id, {
      equipment_id: equipmentId,
      interval_days: 45,
    } as unknown as MaintenanceRuleUpdateInput)).rejects.toBeInstanceOf(MaintenanceValidationError);
    await expect(ctx.maintenanceRepo.updateRule(rule.id, {
      rule_type: 'interval_days',
      interval_days: 45,
    } as unknown as MaintenanceRuleUpdateInput)).rejects.toBeInstanceOf(MaintenanceValidationError);
  });

  it('архивированное правило не изменяется → MAINTENANCE_RULE_ARCHIVED', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });
    await ctx.maintenanceRepo.tombstoneRule(rule.id);

    await expectRepoError(
      () => ctx.maintenanceRepo.updateRule(rule.id, { interval_days: 45 }),
      'MAINTENANCE_RULE_ARCHIVED',
    );
  });

  it('неизвестное правило → MAINTENANCE_RULE_NOT_FOUND', async () => {
    const ctx = await createTestContext();
    const missing = await generateUuidV7(new FakeCsprng());

    await expectRepoError(
      () => ctx.maintenanceRepo.updateRule(missing, { interval_days: 45 }),
      'MAINTENANCE_RULE_NOT_FOUND',
    );
  });
});

describe('maintenance-repository — tombstoneRule', () => {
  it('проставляет deleted_at; правило исчезает из активных', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });

    ctx.now.iso = '2026-12-27T12:00:00.000Z';
    const archived = await ctx.maintenanceRepo.tombstoneRule(rule.id);
    expect(archived.deleted_at).toBe('2026-12-27T12:00:00.000Z');

    const active = await ctx.maintenanceRepo.listActiveRules();
    expect(active.map((view) => view.rule.id)).not.toContain(rule.id);
  });

  it('повторная архивация → MAINTENANCE_RULE_ALREADY_ARCHIVED', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });
    await ctx.maintenanceRepo.tombstoneRule(rule.id);

    await expectRepoError(
      () => ctx.maintenanceRepo.tombstoneRule(rule.id),
      'MAINTENANCE_RULE_ALREADY_ARCHIVED',
    );
  });

  it('физическое удаление запрещено триггером (append-only схема)', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });

    await expect(ctx.db.run('DELETE FROM maintenance_rule WHERE id = ?', [rule.id]))
      .rejects.toThrow(/запрещено/);
  });
});

describe('maintenance-repository — listActiveRules/getActiveRule', () => {
  it('пустая история → статус never, next_due null', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });

    const views = await ctx.maintenanceRepo.listActiveRules();
    expect(views.length).toBe(1);
    expect(views[0].status).toBe('never');
    expect(views[0].last_performed_at).toBeNull();
    expect(views[0].next_due_at).toBeNull();
    expect(views[0].equipment_name).toBe('Тестовая кофемашина');
    expect(views[0].equipment_deleted).toBe(false);
  });

  it('последнее НЕ отменённое событие — authoritative-источник (VOIDED-исключение)', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });

    await ctx.maintenanceRepo.createEvent({
      maintenance_rule_id: rule.id,
      performed_at: '2026-12-20T10:00:00.000Z',
    });
    const later = await ctx.maintenanceRepo.createEvent({
      maintenance_rule_id: rule.id,
      performed_at: '2026-12-22T10:00:00.000Z',
    });
    await ctx.maintenanceRepo.voidEvent(later.id, {
      occurred_at: '2026-12-23T10:00:00.000Z',
      device_id: DEVICE_ID,
    });

    const view = await ctx.maintenanceRepo.getActiveRule(rule.id);
    expect(view.last_performed_at).toBe('2026-12-20T10:00:00.000Z');
    // 2026-12-20 + 30 = 2027-01-19; от 2026-12-26 — 24 дня > 7 → ok.
    expect(view.next_due_at).toBe('2027-01-19T10:00:00.000Z');
    expect(view.status).toBe('ok');
  });

  it('отмена ВСЕХ событий → never (истории нет)', async () => {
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
    await ctx.maintenanceRepo.voidEvent(event.id, {
      occurred_at: '2026-12-21T10:00:00.000Z',
      device_id: DEVICE_ID,
    });

    const view = await ctx.maintenanceRepo.getActiveRule(rule.id);
    expect(view.status).toBe('never');
    expect(view.last_performed_at).toBeNull();
    expect(view.next_due_at).toBeNull();
  });

  it('tombstone equipment правило не скрывает: equipment_deleted = true (EQ-15)', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });
    await ctx.equipmentRepo.tombstoneEquipment(equipmentId);

    const views = await ctx.maintenanceRepo.listActiveRules();
    expect(views.length).toBe(1);
    expect(views[0].equipment_deleted).toBe(true);
  });

  it('getActiveRule: архивированное правило → MAINTENANCE_RULE_NOT_FOUND', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });
    await ctx.maintenanceRepo.tombstoneRule(rule.id);

    await expectRepoError(
      () => ctx.maintenanceRepo.getActiveRule(rule.id),
      'MAINTENANCE_RULE_NOT_FOUND',
    );
  });
});

describe('maintenance-repository — createEvent', () => {
  it('добавляет событие: equipment_id денормализуется из правила', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });

    const event = await ctx.maintenanceRepo.createEvent({
      maintenance_rule_id: rule.id,
      performed_at: '2026-12-25T09:00:00.000Z',
      notes: 'Заметка',
    });

    expect(event.equipment_id).toBe(equipmentId);
    expect(event.maintenance_rule_id).toBe(rule.id);
    expect(event.performed_at).toBe('2026-12-25T09:00:00.000Z');
    expect(event.notes).toBe('Заметка');
    expect(event.created_at).toBe(TS);
  });

  it('архивированное правило события не принимает → MAINTENANCE_RULE_ARCHIVED', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });
    await ctx.maintenanceRepo.tombstoneRule(rule.id);

    await expectRepoError(
      () => ctx.maintenanceRepo.createEvent({
        maintenance_rule_id: rule.id,
        performed_at: TS,
      }),
      'MAINTENANCE_RULE_ARCHIVED',
    );
  });

  it('неизвестное правило → MAINTENANCE_RULE_NOT_FOUND', async () => {
    const ctx = await createTestContext();
    const missing = await generateUuidV7(new FakeCsprng());

    await expectRepoError(
      () => ctx.maintenanceRepo.createEvent({
        maintenance_rule_id: missing,
        performed_at: TS,
      }),
      'MAINTENANCE_RULE_NOT_FOUND',
    );
  });
});

describe('maintenance-repository — voidEvent', () => {
  it('вставляет зеркальную строку: op_id UUIDv7, correction_of = event', async () => {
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

    const voidRow = await ctx.maintenanceRepo.voidEvent(event.id, {
      occurred_at: '2026-12-21T10:00:00.000Z',
      device_id: DEVICE_ID,
      reason: 'Ошибка ввода',
    });

    expect(voidRow.op_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(voidRow.correction_of).toBe(event.id);
    expect(voidRow.maintenance_event_id).toBe(event.id);
    expect(voidRow.occurred_at).toBe('2026-12-21T10:00:00.000Z');
    expect(voidRow.device_id).toBe(DEVICE_ID);
    expect(voidRow.reason).toBe('Ошибка ввода');
  });

  it('событие append-only: после отмены performed_at/notes не изменились', async () => {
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
      notes: 'исходная заметка',
    });

    await ctx.maintenanceRepo.voidEvent(event.id, {
      occurred_at: '2026-12-21T10:00:00.000Z',
      device_id: DEVICE_ID,
    });

    const events = await ctx.maintenanceRepo.listEventsByRule(rule.id);
    expect(events.length).toBe(1);
    expect(events[0].event.performed_at).toBe('2026-12-20T10:00:00.000Z');
    expect(events[0].event.notes).toBe('исходная заметка');
    expect(events[0].voided).toBe(true);
  });

  it('повторная отмена → MAINTENANCE_EVENT_ALREADY_VOIDED (UNIQUE, B-8)', async () => {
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
    await ctx.maintenanceRepo.voidEvent(event.id, {
      occurred_at: '2026-12-21T10:00:00.000Z',
      device_id: DEVICE_ID,
    });

    await expectRepoError(
      () => ctx.maintenanceRepo.voidEvent(event.id, {
        occurred_at: '2026-12-22T10:00:00.000Z',
        device_id: DEVICE_ID,
      }),
      'MAINTENANCE_EVENT_ALREADY_VOIDED',
    );
  });

  it('неизвестное событие → MAINTENANCE_EVENT_NOT_FOUND', async () => {
    const ctx = await createTestContext();
    const missing = await generateUuidV7(new FakeCsprng());

    await expectRepoError(
      () => ctx.maintenanceRepo.voidEvent(missing, {
        occurred_at: TS,
        device_id: DEVICE_ID,
      }),
      'MAINTENANCE_EVENT_NOT_FOUND',
    );
  });

  it('физическое удаление void-строки запрещено триггером', async () => {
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
    const voidRow = await ctx.maintenanceRepo.voidEvent(event.id, {
      occurred_at: '2026-12-21T10:00:00.000Z',
      device_id: DEVICE_ID,
    });

    await expect(ctx.db.run('DELETE FROM maintenance_void WHERE op_id = ?', [voidRow.op_id]))
      .rejects.toThrow(/запрещено/);
  });
});

describe('maintenance-repository — список событий', () => {
  it('listEventsByRule: новые первыми, флаг отмены', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    const rule = await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });
    const first = await ctx.maintenanceRepo.createEvent({
      maintenance_rule_id: rule.id,
      performed_at: '2026-12-18T10:00:00.000Z',
    });
    await ctx.maintenanceRepo.createEvent({
      maintenance_rule_id: rule.id,
      performed_at: '2026-12-22T10:00:00.000Z',
    });
    await ctx.maintenanceRepo.voidEvent(first.id, {
      occurred_at: '2026-12-23T10:00:00.000Z',
      device_id: DEVICE_ID,
    });

    const events = await ctx.maintenanceRepo.listEventsByRule(rule.id);
    expect(events.length).toBe(2);
    expect(events[0].event.performed_at).toBe('2026-12-22T10:00:00.000Z');
    expect(events[0].voided).toBe(false);
    expect(events[1].event.performed_at).toBe('2026-12-18T10:00:00.000Z');
    expect(events[1].voided).toBe(true);
  });

  it('listEventsByEquipment: события всех правил оборудования', async () => {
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

    const events = await ctx.maintenanceRepo.listEventsByEquipment(equipmentId);
    expect(events.length).toBe(2);
  });
});

describe('maintenance-repository — FK и удаление equipment', () => {
  it('удаление equipment с правилами отклоняется (глубина защиты: триггер + FK RESTRICT)', async () => {
    const ctx = await createTestContext();
    const equipmentId = await seedEquipment(ctx);
    await ctx.maintenanceRepo.createRule({
      equipment_id: equipmentId,
      rule_type: 'interval_days',
      interval_days: 30,
    });

    // Физическое удаление equipment запрещено собственным триггером 005;
    // FK RESTRICT maintenance_rule.equipment_id — второй слой защиты.
    await expect(ctx.db.run('DELETE FROM equipment WHERE id = ?', [equipmentId]))
      .rejects.toThrow();
  });
});