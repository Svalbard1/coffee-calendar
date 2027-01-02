/**
 * SHA-256 (FIPS 180-4) — чистая JS-реализация (RB-CSM1, решение
 * владельца Q2=(a)): без зависимостей, синхронный API, детерминированный.
 * Используется для контрольных сумм CSV-артефактов Full Backup в
 * manifest (backup-manifest.ts, формат 7) и для их верификации при
 * restore (restore-validation.ts).
 *
 * Соответствие FIPS 180-4:
 * - padding (§5.1): байт 0x80, нули, длина сообщения в битах как
 *   64-битное big-endian число; итог кратен 64 байтам (512 бит);
 * - message schedule (§6.2.2): W[0..15] — big-endian слова блока,
 *   W[16..63] — расширение через sigma-функции;
 * - сжатие (§6.2.2): 64 раунда над 8 переменными состояния, все
 *   сложения модуль 2^32 (беззнаковый сдвиг >>> 0);
 * - вывод (§6.2.3): 8 слов состояния big-endian → 64 символа нижнего
 *   регистра hex.
 *
 * Длины > 2^32 байт не требуются (артефакты заведомо малы), но
 * старшие 32 бита битовой длины вычисляются корректно.
 */

/** Round-константы K[0..63]: дробные части кубических корней первых 64 простых (§4.2.2). */
const ROUND_CONSTANTS: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/** Начальное состояние H[0..7]: дробные части квадратных корней первых 8 простых (§5.3.1). */
const INITIAL_STATE: readonly number[] = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

const HEX_DIGITS = '0123456789abcdef';

/** Циклический сдвиг вправо для uint32. */
function rotateRight(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

/**
 * Вычисляет SHA-256 байтов; возвращает 64 символа нижнего регистра hex.
 * Синхронно, без зависимостей, без мутации входного массива.
 */
export function sha256Hex(bytes: Uint8Array): string {
  // Padding (§5.1): 0x80, нули, 64-битная длина в битах (big-endian).
  const bitLengthHigh = Math.floor(bytes.length / 0x20000000); // (длина * 8) / 2^32
  const bitLengthLow = (bytes.length * 8) >>> 0;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, bitLengthHigh);
  view.setUint32(paddedLength - 4, bitLengthLow);

  const state: number[] = [...INITIAL_STATE];
  const words = new Uint32Array(64);

  for (let blockStart = 0; blockStart < paddedLength; blockStart += 64) {
    // W[0..15]: big-endian слова блока.
    for (let t = 0; t < 16; t += 1) {
      const offset = blockStart + t * 4;
      words[t] = ((padded[offset] << 24) | (padded[offset + 1] << 16)
        | (padded[offset + 2] << 8) | padded[offset + 3]) >>> 0;
    }
    // W[16..63]: расширение message schedule.
    for (let t = 16; t < 64; t += 1) {
      const previous15 = words[t - 15];
      const previous2 = words[t - 2];
      const sigma0 = rotateRight(previous15, 7) ^ rotateRight(previous15, 18)
        ^ (previous15 >>> 3);
      const sigma1 = rotateRight(previous2, 17) ^ rotateRight(previous2, 19)
        ^ (previous2 >>> 10);
      words[t] = (words[t - 16] + sigma0 + words[t - 7] + sigma1) >>> 0;
    }

    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    let e = state[4];
    let f = state[5];
    let g = state[6];
    let h = state[7];

    for (let t = 0; t < 64; t += 1) {
      const sigmaE = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choose = (e & f) ^ (~e & g);
      const temporary1 = (h + sigmaE + choose + ROUND_CONSTANTS[t] + words[t]) >>> 0;
      const sigmaA = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temporary2 = (sigmaA + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temporary1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temporary1 + temporary2) >>> 0;
    }

    state[0] = (state[0] + a) >>> 0;
    state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0;
    state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0;
    state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0;
    state[7] = (state[7] + h) >>> 0;
  }

  // Вывод (§6.2.3): 8 слов состояния big-endian → нижний регистр hex.
  let hex = '';
  for (let i = 0; i < 8; i += 1) {
    const value = state[i];
    for (let shift = 28; shift >= 0; shift -= 4) {
      hex += HEX_DIGITS[(value >>> shift) & 0x0f];
    }
  }
  return hex;
}