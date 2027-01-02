/**
 * Тесты SHA-256 (RB-CSM1, решение владельца Q2=(a)): векторы FIPS 180-4
 * (§5.1 padding, §6.2.2 message schedule, §6.2.3 вывод) + кросс-сверка
 * с node:crypto createHash('sha256') на длинах, граничных для padding
 * (0, 1, 55, 56, 64, 1000 байт). createHash используется ТОЛЬКО здесь,
 * в тестах; src не зависит от node:crypto.
 */
import { createHash } from 'node:crypto';
import { sha256Hex } from '../src/backup/sha256';

const ENCODER = new TextEncoder();

function bytesOf(text: string): Uint8Array {
  return ENCODER.encode(text);
}

/** Детерминированные псевдослучайные байты заданной длины. */
function pseudoBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    bytes[i] = (i * 31 + 7) % 256;
  }
  return bytes;
}

describe('sha256Hex: векторы FIPS 180-4', () => {
  it('пустая строка → e3b0c442…b855', () => {
    expect(sha256Hex(bytesOf(''))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });

  it("'abc' → ba7816bf…015ad", () => {
    expect(sha256Hex(bytesOf('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('многоблочный вектор (56 байт → 2 блока после padding)', () => {
    expect(sha256Hex(
      bytesOf('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
    )).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
  });

  it('граница блока: 55 байт (1 блок) и 56 байт (2 блока после padding)', () => {
    // 55 символов: padding 0x80 + нули + длина влезают в один блок.
    expect(sha256Hex(bytesOf('a'.repeat(55)))).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256Hex(bytesOf('a'.repeat(56)))).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256Hex(bytesOf('a'.repeat(55)))).not.toBe(sha256Hex(bytesOf('a'.repeat(56))));
  });
});

describe('sha256Hex: кросс-сверка с node:crypto createHash', () => {
  it.each([0, 1, 55, 56, 64, 1000])('длина %d байт', (length) => {
    const bytes = pseudoBytes(length);
    expect(sha256Hex(bytes)).toBe(createHash('sha256').update(bytes).digest('hex'));
  });
});

describe('sha256Hex: контракт API', () => {
  it('вывод — 64 символа нижнего регистра hex', () => {
    expect(sha256Hex(bytesOf('coffee'))).toMatch(/^[0-9a-f]{64}$/);
  });

  it('детерминированность: один вход → один вывод; вход не мутируется', () => {
    const bytes = bytesOf('determinism');
    const copy = Uint8Array.from(bytes);
    expect(sha256Hex(bytes)).toBe(sha256Hex(bytes));
    expect(bytes).toEqual(copy);
  });

  it('лавина: изменение одного байта полностью меняет даджест', () => {
    const a = sha256Hex(bytesOf('coffee'));
    const b = sha256Hex(bytesOf('coffeE'));
    expect(a).not.toBe(b);
  });
});