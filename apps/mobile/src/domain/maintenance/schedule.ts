/**
 * Расписание обслуживания (RB-MNT1, бриф §5): чистые функции без
 * доступа к БД и часам — момент передачи вызывающий слой
 * (injected clock, прецедент domain/brew-session/analytics.ts).
 *
 * Дневная арифметика — строго UTC (Date.UTC): UTC не имеет летнего
 * времени, поэтому «+ N календарных дней» — точное прибавление N суток
 * к моменту; локальные часовые пояса и переходы DST на результат не
 * влияют (бриф §5, требование DST-безопасности).
 *
 * Статусы (бриф §5):
 * - 'never' — правило ни разу не выполнялось (срочно к выполнению);
 * - 'ok' — до next_due_at больше dueSoonDays дней;
 * - 'due_soon' — до next_due_at осталось <= dueSoonDays дней;
 * - 'overdue' — текущий момент >= next_due_at.
 */
import { isUtcIsoTimestamp } from '../recipe/validation';
import { MaintenanceValidationError } from './validation';
import type { MaintenanceRuleStatus } from './types';

/** Сутки в миллисекундах (целое; дневная арифметика — целые сутки). */
const MS_PER_DAY = 86_400_000;

/**
 * Порог «скоро» (dueSoonDays), дней — константа домена (бриф §5:
 * значение предложить и зафиксировать в отчёте). 7 дней: недельный
 * горизонт предупреждения покрывает типичный недельный ритм
 * обслуживания и даёт пользователю неделю на планирование.
 */
export const MAINTENANCE_DUE_SOON_DAYS = 7;

/** Целое > 0 для параметров расписания (interval_days, dueSoonDays). */
function assertPositiveInteger(value: number, field: string, code: 'MAINTENANCE_INTERVAL_INVALID'): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new MaintenanceValidationError(
      code,
      `${field}: требуется целое число > 0`,
      { field, value },
    );
  }
}

/** UTC ISO-8601 момент или типизированная ошибка (И-14). */
function assertMomentIso(value: string, field: string): void {
  if (!isUtcIsoTimestamp(value)) {
    throw new MaintenanceValidationError(
      'MAINTENANCE_RULE_TIMESTAMP_INVALID',
      `${field}: требуется UTC ISO 8601 (И-14)`,
      { field },
    );
  }
}

/**
 * Следующий срок выполнения (UTC ISO-8601) или null.
 *
 * - lastPerformedAtIso === null → null: правило «никогда не
 *   выполнялось» — срока из истории нет; срочность передаёт статус
 *   'never' (бриф §5: «при null — правило никогда не выполнялось
 *   (срочно к выполнению)»).
 * - иначе: performed_at + interval_days календарных суток в UTC
 *   (Date.UTC-арифметика; время суток сохраняется).
 *
 * nowIso — внедрённые часы вызывающего слоя (контракт injected
 * clock); на результат не влияет — next_due выводится только из
 * истории и интервала. Валидируется как UTC ISO-8601.
 */
export function nextDueAt(
  lastPerformedAtIso: string | null,
  intervalDays: number,
  nowIso: string,
): string | null {
  assertPositiveInteger(intervalDays, 'intervalDays', 'MAINTENANCE_INTERVAL_INVALID');
  assertMomentIso(nowIso, 'nowIso');
  if (lastPerformedAtIso === null) {
    return null;
  }
  assertMomentIso(lastPerformedAtIso, 'lastPerformedAtIso');

  // Разложение validated ISO-момента на UTC-компоненты и прибавление
  // интервала днями: Date.UTC переносит день через конец месяца/года
  // (календарно корректно), UTC-время сохраняется.
  const base = new Date(Date.parse(lastPerformedAtIso));
  const nextMs = Date.UTC(
    base.getUTCFullYear(),
    base.getUTCMonth(),
    base.getUTCDate() + intervalDays,
    base.getUTCHours(),
    base.getUTCMinutes(),
    base.getUTCSeconds(),
    base.getUTCMilliseconds(),
  );
  return new Date(nextMs).toISOString();
}

/**
 * Статус правила (бриф §5): 'never' | 'ok' | 'due_soon' | 'overdue'.
 *
 * Границы (зафиксированы в отчёте): now == next_due_at → 'overdue'
 * (срок наступил); ровно dueSoonDays до next_due_at → 'due_soon'
 * (включительно). Если интервал короче порога dueSoonDays, правило
 * находится в 'due_soon' сразу после выполнения — поведение
 * допустимо для частых интервалов.
 *
 * dueSoonDays — по умолчанию MAINTENANCE_DUE_SOON_DAYS (7); внедрять
 * своё значение можно тестами и UI-слоем.
 */
export function ruleStatus(
  lastPerformedAtIso: string | null,
  intervalDays: number,
  nowIso: string,
  dueSoonDays: number = MAINTENANCE_DUE_SOON_DAYS,
): MaintenanceRuleStatus {
  assertPositiveInteger(intervalDays, 'intervalDays', 'MAINTENANCE_INTERVAL_INVALID');
  assertMomentIso(nowIso, 'nowIso');
  if (!Number.isSafeInteger(dueSoonDays) || dueSoonDays <= 0) {
    throw new MaintenanceValidationError(
      'MAINTENANCE_INTERVAL_INVALID',
      'dueSoonDays: требуется целое число > 0',
      { field: 'dueSoonDays', value: dueSoonDays },
    );
  }
  if (lastPerformedAtIso === null) {
    return 'never';
  }
  const nextDue = nextDueAt(lastPerformedAtIso, intervalDays, nowIso);
  // nextDueAt уже провалидирован и вернул валидный ISO-момент.
  const nextDueMs = Date.parse(nextDue as string);
  const nowMs = Date.parse(nowIso);
  if (nowMs >= nextDueMs) {
    return 'overdue';
  }
  if (nextDueMs - nowMs <= dueSoonDays * MS_PER_DAY) {
    return 'due_soon';
  }
  return 'ok';
}