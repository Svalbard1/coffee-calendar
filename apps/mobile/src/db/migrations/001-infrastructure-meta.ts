/**
 * Демонстрационная инфраструктурная миграция (Stage 4.1 §6.6).
 *
 * Создаёт служебную таблицу `infrastructure_meta` (ключ/значение) и записывает
 * в неё базовую метку схемы. Таблица не относится к предметным доменам
 * (Inventory / Recipe / BrewSession / Equipment — запрещены на этом этапе)
 * и нужна только для демонстрации реального применения Migration Runner:
 * DDL + параметризованный INSERT в одной транзакции с обновлением user_version.
 */
import type { Migration } from './runner';

export const infrastructureMetaMigration: Migration = {
  version: 1,

  async up(executor): Promise<void> {
    await executor.execAsync(
      'CREATE TABLE IF NOT EXISTS infrastructure_meta ('
        + 'meta_key TEXT PRIMARY KEY,'
        + 'meta_value TEXT NOT NULL'
        + ')',
    );

    // Параметризованный INSERT: данные передаются только через bind-параметры (§8).
    await executor.runAsync(
      'INSERT INTO infrastructure_meta (meta_key, meta_value) VALUES (?, ?)',
      ['schema_baseline', 'stage-4.1-foundation'],
    );
  },
};