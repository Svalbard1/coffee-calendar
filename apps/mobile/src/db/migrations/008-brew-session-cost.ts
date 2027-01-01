/**
 * Миграция 008 «BrewSessionCost» (RB-FIN1; решение владельца 2027-01-02,
 * Q1–Q4 = вариант (a); бриф /tmp/coffee-calendar-rb-fin-brief.md §3.1).
 *
 * ALTER TABLE brew_session ADD COLUMN calculated_cost INTEGER — nullable,
 * без CHECK в DDL (Q3=(a): SQLite ALTER ADD COLUMN с CHECK — источник
 * грамматической неопределённости; инвариант «NULL ИЛИ integer >= 0»
 * гарантируется прикладным слоем — validateBrewSession — и тестами).
 *
 * Семантика (RD-B2): calculated_cost замораживается при создании сессии —
 * BrewSessionRepository.create() пишет колонку в той же транзакции, что и
 * вставка сессии и строк brew_log_coffee_consumption; отмена
 * (voidBrewSession) колонку не трогает; никаких UPDATE этой колонки в коде
 * быть не должно. У строк, созданных до миграции (в т.ч. VOIDED и
 * сессий без строк расхода), calculated_cost IS NULL.
 *
 * Идемпотентность обеспечивает runner по user_version (7 → 8): миграция
 * применяется строго один раз на версию. Прецедента ALTER ADD COLUMN в
 * проекте ранее не было (007 — rebuild/RENAME), однако для ALTER ADD
 * COLUMN с nullable-колонкой без CHECK rebuild не требуется.
 */
import type { RawSqlExecutor } from '../types';
import type { Migration } from './runner';

export const brewSessionCostMigration: Migration = {
  version: 8,

  async up(executor: RawSqlExecutor) {
    await executor.execAsync(
      'ALTER TABLE brew_session ADD COLUMN calculated_cost INTEGER',
    );
  },
};