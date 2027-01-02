/**
 * Тесты домена Maintenance (RB-MNT1, бриф §5): validation (UUIDv7 N-9,
 * interval_days — безопасное целое > 0, закрытый каталог rule_type,
 * UTC ISO-8601 И-14, device_id B-11) и schedule (next_due — календарная
 * арифметика суток через Date.UTC, переходы статусов 'never'/'ok'/
 * 'due_soon'/'overdue', injected clock, DST-безопасность UTC-дней).
 *
 * Чистые функции — БД не требуется.
 */
import {
  MAINTENANCE_DUE_SOON_DAYS,
  nextDueAt,
  ruleStatus,
} from '../src/domain/maintenance/schedule';
import {
  MaintenanceValidationError,
  validateMaintenanceEvent,
  validateMaintenanceRule,
  validateMaintenanceRuleUpdateInput,
  validateMaintenanceVoid,
  validateNewMaintenanceEventInput,
  validateNewMaintenanceRuleInput,
  validateNewMaintenanceVoidInput,
} from '../src/domain/maintenance/validation';
import type {
  MaintenanceEvent,
  MaintenanceRule,
  MaintenanceVoid,
} from '../src/domain/maintenance/types';

const RULE_ID = '018f3b2e-7c4a-7abc-8cde-f012345678c1';
const EQUIPMENT_ID = '018f3b2e-7c4a-7abc-8cde-f012345678a1';
const EVENT_ID = '018f3b2e-7c4a-7abc-8cde-f012345678d1';
const OP_ID = '018f3b2e-7c4a-7abc-8cde-f012345678e1';
const DEVICE_ID = 'device-test';
const TS = '2026-12-26T10:00:00.000Z';

function makeRule(overrides: Partial<MaintenanceRule> = {}): MaintenanceRule {
  return {
    id: RULE_ID,
    equipment_id: EQUIPMENT_ID,
    rule_type: 'interval_days',
    interval_days: 30,
    created_at: TS,
    updated_at: TS,
    deleted_at: null,
    ...overrides,
  };
}

function makeEvent(overrides: Partial<MaintenanceEvent> = {}): MaintenanceEvent {
  return {
    id: EVENT_ID,
    maintenance_rule_id: RULE_ID,
    equipment_id: EQUIPMENT_ID,
    performed_at: TS,
    notes: null,
    created_at: TS,
    ...overrides,
  };
}

function makeVoid(overrides: Partial<MaintenanceVoid> = {}): MaintenanceVoid {
  return {
    op_id: OP_ID,
    correction_of: EVENT_ID,
    maintenance_event_id: EVENT_ID,
    occurred_at: TS,
    device_id: DEVICE_ID,
    reason: null,
    ...overrides,
  };
}

function expectValidationError(fn: () => void, code: string): void {
  expect(fn).toThrow(MaintenanceValidationError);
  try {
    fn();
  } catch (error) {
    expect((error as MaintenanceValidationError).code).toBe(code);
  }
}

describe('maintenance — validation входа создания правила', () => {
  it('валидный вход проходит', () => {
    expect(() => validateNewMaintenanceRuleInput({
      equipment_id: EQUIPMENT_ID,
      rule_type: 'interval_days',
      interval_days: 30,
    })).not.toThrow();
  });

  it('equipment_id — только UUIDv7 (N-9)', () => {
    expectValidationError(
      () => validateNewMaintenanceRuleInput({
        equipment_id: 'not-a-uuid',
        rule_type: 'interval_days',
        interval_days: 30,
      }),
      'MAINTENANCE_RULE_EQUIPMENT_ID_INVALID',
    );
    // UUID v4 (version nibble '4') — не UUIDv7.
    expectValidationError(
      () => validateNewMaintenanceRuleInput({
        equipment_id: '018f3b2e-7c4a-4abc-8cde-f012345678a1',
        rule_type: 'interval_days',
        interval_days: 30,
      }),
      'MAINTENANCE_RULE_EQUIPMENT_ID_INVALID',
    );
  });

  it('rule_type — только закрытый каталог (Q1=(a))', () => {
    expectValidationError(
      () => validateNewMaintenanceRuleInput({
        equipment_id: EQUIPMENT_ID,
        rule_type: 'usage_count' as MaintenanceRule['rule_type'],
        interval_days: 30,
      }),
      'MAINTENANCE_RULE_TYPE_INVALID',
    );
  });

  it('interval_days — безопасное целое > 0', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expectValidationError(
        () => validateNewMaintenanceRuleInput({
          equipment_id: EQUIPMENT_ID,
          rule_type: 'interval_days',
          interval_days: bad,
        }),
        'MAINTENANCE_INTERVAL_INVALID',
      );
    }
  });
});

describe('maintenance — validation изменения правила (EQ-12)', () => {
  it('equipment_id во входе отклоняется (неизменяем)', () => {
    expectValidationError(
      () => validateMaintenanceRuleUpdateInput({
        equipment_id: EQUIPMENT_ID,
        interval_days: 30,
      } as Parameters<typeof validateMaintenanceRuleUpdateInput>[0]),
      'MAINTENANCE_RULE_EQUIPMENT_ID_INVALID',
    );
  });

  it('rule_type во входе отклоняется (неизменяем)', () => {
    expectValidationError(
      () => validateMaintenanceRuleUpdateInput({
        rule_type: 'interval_days',
        interval_days: 30,
      } as Parameters<typeof validateMaintenanceRuleUpdateInput>[0]),
      'MAINTENANCE_RULE_TYPE_INVALID',
    );
  });

  it('interval_days валидируется, если задан', () => {
    expectValidationError(
      () => validateMaintenanceRuleUpdateInput({ interval_days: 0 }),
      'MAINTENANCE_INTERVAL_INVALID',
    );
    expect(() => validateMaintenanceRuleUpdateInput({ interval_days: 14 })).not.toThrow();
  });
});

describe('maintenance — validation гидратации агрегатов', () => {
  it('MaintenanceRule: id/equipment_id UUIDv7, timestamps И-14, deleted_at null', () => {
    expect(() => validateMaintenanceRule(makeRule())).not.toThrow();
    expectValidationError(
      () => validateMaintenanceRule(makeRule({ id: 'bad-id' })),
      'MAINTENANCE_RULE_ID_INVALID',
    );
    expectValidationError(
      () => validateMaintenanceRule(makeRule({ created_at: '2026-12-26T10:00:00+03:00' })),
      'MAINTENANCE_RULE_TIMESTAMP_INVALID',
    );
    expectValidationError(
      () => validateMaintenanceRule(makeRule({ deleted_at: 'не дата' })),
      'MAINTENANCE_RULE_TIMESTAMP_INVALID',
    );
    expectValidationError(
      () => validateMaintenanceRule(makeRule({ interval_days: 0 })),
      'MAINTENANCE_INTERVAL_INVALID',
    );
  });

  it('MaintenanceEvent: UUIDv7-идентификаторы, performed_at/created_at И-14', () => {
    expect(() => validateMaintenanceEvent(makeEvent())).not.toThrow();
    expectValidationError(
      () => validateMaintenanceEvent(makeEvent({ notes: 42 as unknown as string })),
      'MAINTENANCE_EVENT_NOTES_INVALID',
    );
    expectValidationError(
      () => validateMaintenanceEvent(makeEvent({ performed_at: '2026-12-26' })),
      'MAINTENANCE_EVENT_TIMESTAMP_INVALID',
    );
  });

  it('MaintenanceVoid: op_id/correction_of/event_id UUIDv7, device_id B-11', () => {
    expect(() => validateMaintenanceVoid(makeVoid())).not.toThrow();
    expectValidationError(
      () => validateMaintenanceVoid(makeVoid({ device_id: '' })),
      'MAINTENANCE_VOID_DEVICE_ID_INVALID',
    );
    expectValidationError(
      () => validateMaintenanceVoid(makeVoid({ device_id: ' device ' })),
      'MAINTENANCE_VOID_DEVICE_ID_INVALID',
    );
  });

  it('входы событий и отмены валидируются', () => {
    expect(() => validateNewMaintenanceEventInput({
      maintenance_rule_id: RULE_ID,
      performed_at: TS,
      notes: 'заметка',
    })).not.toThrow();
    expectValidationError(
      () => validateNewMaintenanceEventInput({
        maintenance_rule_id: RULE_ID,
        performed_at: '2026-12-26 10:00:00',
      }),
      'MAINTENANCE_EVENT_TIMESTAMP_INVALID',
    );
    expect(() => validateNewMaintenanceVoidInput({
      occurred_at: TS,
      device_id: DEVICE_ID,
    })).not.toThrow();
    expectValidationError(
      () => validateNewMaintenanceVoidInput({ occurred_at: TS, device_id: '  ' }),
      'MAINTENANCE_VOID_DEVICE_ID_INVALID',
    );
  });
});

describe('maintenance — schedule.nextDueAt', () => {
  it('null-история → null (правило никогда не выполнялось)', () => {
    expect(nextDueAt(null, 30, TS)).toBeNull();
  });

  it('performed_at + interval_days: арифметика суток в UTC', () => {
    expect(nextDueAt('2026-12-01T10:00:00.000Z', 30, TS)).toBe('2026-12-31T10:00:00.000Z');
    expect(nextDueAt('2026-01-15T08:00:00.000Z', 30, TS)).toBe('2026-02-14T08:00:00.000Z');
    expect(nextDueAt('2026-12-20T12:00:00.000Z', 15, TS)).toBe('2027-01-04T12:00:00.000Z');
  });

  it('високосный год: 2028-02-01 + 28 = 2028-02-29', () => {
    expect(nextDueAt('2028-02-01T00:00:00.000Z', 28, TS)).toBe('2028-02-29T00:00:00.000Z');
  });

  it('DST-безопасность: UTC-сутки — точное прибавление 86 400 000 мс', () => {
    // Переход летнего времени в США — 08.03.2026; UTC не имеет DST.
    const last = '2026-03-05T12:00:00.000Z';
    const next = nextDueAt(last, 7, TS);
    expect(next).toBe('2026-03-12T12:00:00.000Z');
    expect(Date.parse(next as string) - Date.parse(last)).toBe(7 * 86_400_000);
  });

  it('nowIso не влияет на результат (injected clock — только валидация)', () => {
    expect(nextDueAt('2026-12-01T10:00:00.000Z', 30, '2027-06-01T00:00:00.000Z'))
      .toBe('2026-12-31T10:00:00.000Z');
  });

  it('невалидные параметры → типизированные ошибки', () => {
    expectValidationError(
      () => nextDueAt('2026-12-01T10:00:00.000Z', 0, TS),
      'MAINTENANCE_INTERVAL_INVALID',
    );
    expectValidationError(
      () => nextDueAt('2026-12-01T10:00:00.000Z', 30, '2026-12-26T10:00:00+03:00'),
      'MAINTENANCE_RULE_TIMESTAMP_INVALID',
    );
  });
});

describe('maintenance — schedule.ruleStatus', () => {
  it('MAINTENANCE_DUE_SOON_DAYS = 7 (finding F-2)', () => {
    expect(MAINTENANCE_DUE_SOON_DAYS).toBe(7);
  });

  it('null-история → \'never\'', () => {
    expect(ruleStatus(null, 30, TS)).toBe('never');
  });

  it('до next_due больше dueSoonDays → \'ok\'', () => {
    // last 2026-12-16 + 30 = 2027-01-15; от 2026-12-26 — 20 дней.
    expect(ruleStatus('2026-12-16T10:00:00.000Z', 30, TS)).toBe('ok');
    // last 2026-12-24 + 10 = 2027-01-03; от 2026-12-26 — 8 дней > 7.
    expect(ruleStatus('2026-12-24T10:00:00.000Z', 10, TS)).toBe('ok');
  });

  it('до next_due <= dueSoonDays → \'due_soon\' (граница включительно)', () => {
    // last 2026-12-20 + 10 = 2026-12-30; от 2026-12-26 — 4 дня.
    expect(ruleStatus('2026-12-20T10:00:00.000Z', 10, TS)).toBe('due_soon');
    // Ровно 7 дней: last 2026-12-23 + 10 = 2027-01-02.
    expect(ruleStatus('2026-12-23T10:00:00.000Z', 10, TS)).toBe('due_soon');
  });

  it('now >= next_due → \'overdue\' (граница: равенство — тоже overdue)', () => {
    // last 2026-11-26 + 30 = 2026-12-26 = now.
    expect(ruleStatus('2026-11-26T10:00:00.000Z', 30, TS)).toBe('overdue');
    // last 2026-11-25 + 30 = 2026-12-25 < now.
    expect(ruleStatus('2026-11-25T10:00:00.000Z', 30, TS)).toBe('overdue');
  });

  it('внедрённый dueSoonDays работает (тесты/UI могут задавать своё)', () => {
    // last 2026-12-10 + 20 = 2026-12-30; от 2026-12-26 — 4 дня.
    expect(ruleStatus('2026-12-10T10:00:00.000Z', 20, TS, 3)).toBe('ok');
    expect(ruleStatus('2026-12-10T10:00:00.000Z', 20, TS, 7)).toBe('due_soon');
  });

  it('невалидные параметры → типизированные ошибки', () => {
    expectValidationError(
      () => ruleStatus(null, 0, TS),
      'MAINTENANCE_INTERVAL_INVALID',
    );
    expectValidationError(
      () => ruleStatus(null, 30, TS, 0),
      'MAINTENANCE_INTERVAL_INVALID',
    );
  });
});