/**
 * Интерфейс криптографически стойкого генератора случайных чисел (CSPRNG)
 * для генерации ключа базы данных (Stage 4.1 §6.5; follow-up 2026-12-24).
 *
 * Требования:
 * - размер ключа: 32 байта (256 бит);
 * - `Math.random()` запрещён (не криптостойкий);
 * - утверждённый владельцем источник (решение 2026-12-24): пакет
 *   expo-crypto ~58.0.9 (SDK 58), метод `Crypto.getRandomBytesAsync`.
 *   Синхронный `getRandomBytes` НЕ используется: Expo документирует его
 *   fallback на `Math.random` в development-режиме (expo-crypto
 *   build/Crypto.d.ts: "Falls back to `Math.random` during development"),
 *   что нарушает требование криптостойкости.
 *
 * Интерфейс асинхронный: `getRandomBytes` возвращает Promise<Uint8Array> —
 * нативная генерация не блокирует поток, а сбой вырабатывается через reject.
 * key-provider.ts трактует и reject, и неверную длину как явную ошибку
 * `CsprngGenerationError` без сохранения некорректного ключа.
 *
 * Для тестов используется детерминированный fake (tests/test-utils/fake-csprng.ts),
 * который не является криптостойким и не предназначен для продакшена.
 */
export interface Csprng {
  /**
   * Возвращает `length` криптостойких случайных байтов (async).
   * Реализация обязана гарантировать unpredictability; при сбое — reject.
   */
  getRandomBytes(length: number): Promise<Uint8Array>;
}