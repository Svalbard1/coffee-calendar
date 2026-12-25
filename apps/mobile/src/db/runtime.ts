/**
 * Runtime-сборка Database Layer для Expo-приложения (Stage 4.1).
 *
 * Здесь подключаются реальные нативные реализации:
 * - expo-sqlite (через openExpoSqliteDatabase) — соединение БД;
 * - expo-secure-store — хранилище ключа (Android Keystore / iOS Keychain);
 * - expo-crypto — CSPRNG для генерации 32-байтового ключа
 *   (решение владельца 2026-12-24: `Crypto.getRandomBytesAsync`, пакет
 *   ~58.0.9, SDK 58). Синхронный `getRandomBytes` НЕ используется:
 *   Expo документирует его fallback на `Math.random` в development-режиме,
 *   что нарушает требование криптостойкости (§6.5, §8).
 *
 * Генерация ключа асинхронная: интерфейс `Csprng` возвращает Promise,
 * сбой генерации или неверная длина выводятся в явную ошибку
 * `CsprngGenerationError` без сохранения некорректного ключа (key-provider.ts).
 */
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';

import type { Csprng } from './csprng';
import { openExpoSqliteDatabase } from './connection';
import { CoffeeCalendarDatabase } from './database-layer';
import { SecureStoreKeyProvider } from './key-provider';
import type { SecureStoreLike } from './key-provider';
import { BUILT_IN_MIGRATIONS } from './migrations';

/** Адаптер expo-secure-store -> SecureStoreLike (биометрия не включается). */
const secureStoreAdapter: SecureStoreLike = {
  getItemAsync: (key: string) => SecureStore.getItemAsync(key),
  setItemAsync: (key: string, value: string) => SecureStore.setItemAsync(key, value),
  deleteItemAsync: (key: string) => SecureStore.deleteItemAsync(key),
};

/**
 * Адаптер expo-crypto -> Csprng (решение владельца 2026-12-24).
 * `Crypto.getRandomBytesAsync` — асинхронная генерация через нативный модуль;
 * длина запрашивается key-provider'ом (ровно 32 байта для ключа БД).
 */
const expoCryptoCsprng: Csprng = {
  getRandomBytes: (length: number) => Crypto.getRandomBytesAsync(length),
};

/**
 * Создаёт настроенный экземпляр приложения БД.
 *
 * Вызывается один раз на жизненный цикл приложения (стартовый экран, §6.7);
 * соединение единое и сериализованное (Database Layer, §6.4).
 */
export function createApplicationDatabase(): CoffeeCalendarDatabase {
  const keyProvider = new SecureStoreKeyProvider(secureStoreAdapter, expoCryptoCsprng);
  return new CoffeeCalendarDatabase({
    databaseName: 'coffee-calendar.db',
    keyProvider,
    migrations: BUILT_IN_MIGRATIONS,
    createExecutor: openExpoSqliteDatabase,
  });
}