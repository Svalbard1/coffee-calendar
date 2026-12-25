/**
 * Детерминированный fake CSPRNG для тестов.
 *
 * НЕ является криптостойким генератором и не предназначен для продакшена:
 * используется только для проверки логики key provider (длина, сохранение,
 * повторное использование, поведение при сбоях). Реальный CSPRNG подключается
 * в runtime-сборке (src/db/runtime.ts): expo-crypto `getRandomBytesAsync`
 * (решение владельца 2026-12-24).
 */
import type { Csprng } from '../../src/db/csprng';

/** Режимы работы fake-генератора для проверки отказов key provider'а. */
export interface FakeCsprngOptions {
  /**
   * Если задан — каждый вызов `getRandomBytes` отклоняется этой ошибкой
   * (имитация сбоя генерации, например недоступности нативного модуля).
   */
  failWith?: Error;
  /**
   * Если задан — возвращается массив этой длины вместо запрошенной
   * (имитация неверного вывода генератора: не 32 байта).
   */
  overrideLength?: number;
}

export class FakeCsprng implements Csprng {
  private counter = 0;

  /** Длины, которые key provider запрашивал у генератора (для проверок). */
  readonly requestedLengths: number[] = [];

  private readonly options: FakeCsprngOptions;

  constructor(options: FakeCsprngOptions = {}) {
    this.options = options;
  }

  async getRandomBytes(length: number): Promise<Uint8Array> {
    this.requestedLengths.push(length);
    if (this.options.failWith !== undefined) {
      throw this.options.failWith;
    }
    const effectiveLength = this.options.overrideLength ?? length;
    const bytes = new Uint8Array(effectiveLength);
    for (let i = 0; i < effectiveLength; i += 1) {
      this.counter += 1;
      bytes[i] = (this.counter * (i + 1)) & 0xff;
    }
    return bytes;
  }
}