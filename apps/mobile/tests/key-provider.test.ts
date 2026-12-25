/**
 * Тесты SecureStoreKeyProvider (Stage 4.1 §6.5; follow-up CSPRNG 2026-12-24).
 *
 * Проверяются: генерация 32-байтового ключа только при первом запуске новой БД,
 * повторное использование существующего ключа, критический сценарий
 * (существующая зашифрованная БД без ключа — автогенерация запрещена),
 * повреждённые данные ключа, отсутствие CSPRNG-провайдера, запрошенная у
 * генератора длина (ровно 32 байта), сбой генерации и неверная длина вывода
 * (явная ошибка без сохранения некорректного ключа; безопасная диагностика —
 * текст ошибки генератора в публичные свойства ошибки не копируется).
 */
import {
  CsprngGenerationError,
  CsprngNotConfiguredError,
  DatabaseKeyCorruptedError,
  DatabaseKeyMissingError,
  isDatabaseInfrastructureError,
} from '../src/db/errors';
import {
  DATABASE_KEY_LENGTH_BYTES,
  DATABASE_KEY_STORE_ITEM,
  SecureStoreKeyProvider,
  bytesToHex,
  hexToBytes,
} from '../src/db/key-provider';
import { FakeCsprng } from './test-utils/fake-csprng';
import type { Csprng } from '../src/db/csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';

describe('SecureStoreKeyProvider', () => {
  it('создаёт 32-байтовый ключ только при первом запуске новой БД', async () => {
    const store = new FakeSecureStore();
    const provider = new SecureStoreKeyProvider(store, new FakeCsprng());

    const result = await provider.ensureKey({ databaseFileExistsEncrypted: false });

    expect(result.createdNow).toBe(true);
    expect(result.key).toBeInstanceOf(Uint8Array);
    expect(result.key.length).toBe(DATABASE_KEY_LENGTH_BYTES);
    expect(result.key.length).toBe(32);
    // Ключ сохранён в hex (64 символа для 32 байт) под именем записи v1.
    const raw = store.raw(DATABASE_KEY_STORE_ITEM);
    expect(raw).toBeDefined();
    expect(raw).toHaveLength(64);
    expect(raw).toMatch(/^[0-9a-f]+$/);
    expect(hexToBytes(raw as string)).toEqual(result.key);
  });

  it('запрашивает у CSPRNG-генератора ровно 32 байта при создании ключа', async () => {
    const store = new FakeSecureStore();
    const csprng = new FakeCsprng();
    const provider = new SecureStoreKeyProvider(store, csprng);

    await provider.ensureKey({ databaseFileExistsEncrypted: false });

    // Ключ создаётся один раз: ровно один запрос длиной, равной размеру ключа.
    expect(csprng.requestedLengths).toEqual([DATABASE_KEY_LENGTH_BYTES]);
    expect(csprng.requestedLengths).toEqual([32]);
  });

  it('отказ CSPRNG: тип и код сохраняются, sentinel/SQL генератора отсутствуют, ключ не сохранён', async () => {
    // Требования 1, 3 и 4: ошибка генератора содержит чувствительный
    // sentinel и SQL-подобный фрагмент с «персональными данными». В
    // публичные свойства CsprngGenerationError (message, cause, name,
    // stack) эти строки попадать не должны; в SecureStore — ничего.
    const sentinel =
      "SENTINEL_CSPRNG_9x4p: сбой генератора: SELECT token FROM app_secrets WHERE user_id = 'ivan.petrov@example.com'";
    const store = new FakeSecureStore();
    const provider = new SecureStoreKeyProvider(
      store,
      new FakeCsprng({ failWith: new Error(sentinel) }),
    );

    const error = await provider
      .ensureKey({ databaseFileExistsEncrypted: false })
      .catch((caught: unknown) => caught);

    // Требование 1: сбой остаётся различимым по типу и коду.
    expect(error).toBeInstanceOf(CsprngGenerationError);
    expect(isDatabaseInfrastructureError(error)).toBe(true);
    if (isDatabaseInfrastructureError(error)) {
      expect(error.code).toBe('CSPRNG_GENERATION_FAILED');
    }

    // Требование 4: фиксированное безопасное сообщение — без sentinel,
    // SQL-фрагмента и «персональных данных» генераторской ошибки.
    const thrown = error as Error;
    expect(thrown.message).toContain('Генерация ключа базы данных через CSPRNG не удалась');
    expect(thrown.message).toContain('вызов CSPRNG-генератора завершился ошибкой');
    expect(thrown.message).not.toContain('SENTINEL_CSPRNG_9x4p');
    expect(thrown.message).not.toContain('SELECT token FROM app_secrets');
    expect(thrown.message).not.toContain('ivan.petrov@example.com');
    expect(thrown.message).not.toMatch(/[0-9a-f]{32,}/);

    // Сырой cause отсутствует: объект ошибки генератора не прикреплён.
    expect(thrown.cause).toBeUndefined();

    // Иные публичные свойства чисты: name фиксирован, stack не содержит
    // текст генераторской ошибки, JSON-сериализация — без sentinel.
    expect(thrown.name).toBe('CsprngGenerationError');
    expect(thrown.stack ?? '').not.toContain('SENTINEL_CSPRNG_9x4p');
    expect(JSON.stringify(thrown)).not.toContain('SENTINEL_CSPRNG_9x4p');

    // Требование 3: при сбое генерации в SecureStore не записано ничего.
    expect(store.size).toBe(0);
    expect(store.has(DATABASE_KEY_STORE_ITEM)).toBe(false);
  });

  it('отказ CSPRNG: фиксированное сообщение не зависит от текста ошибки генератора', async () => {
    // Требования 1 и 4: сообщение — фиксированное и безопасное: разные
    // ошибки генератора дают одинаковое сообщение; ни одна из
    // sentinel-строк не попадает ни в message, ни в cause.
    const sentinelA = 'SENTINEL_A_7q2x: UPDATE app_settings SET value = 1';
    const sentinelB = 'SENTINEL_B_5m8z: DELETE FROM sessions';
    const messages: string[] = [];
    for (const sentinel of [sentinelA, sentinelB]) {
      const provider = new SecureStoreKeyProvider(
        new FakeSecureStore(),
        new FakeCsprng({ failWith: new Error(sentinel) }),
      );
      const error = await provider
        .ensureKey({ databaseFileExistsEncrypted: false })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CsprngGenerationError);
      const thrown = error as Error;
      messages.push(thrown.message);
      expect(thrown.message).not.toContain(sentinel);
      expect(thrown.cause).toBeUndefined();
    }
    expect(messages[0]).toBe(messages[1]);
  });

  it('CSPRNG вернул null/undefined: безопасная диагностика (ожидаемая длина, факт null/undefined), ключ не сохранён', async () => {
    // Требования 2 и 3: генератор вернул null вместо массива — безопасная
    // структурная диагностика (ожидаемые 32 байта, факт null/undefined);
    // в SecureStore ничего не записано.
    const store = new FakeSecureStore();
    const nullCsprng: Csprng = {
      getRandomBytes: async () => null as unknown as Uint8Array,
    };
    const provider = new SecureStoreKeyProvider(store, nullCsprng);

    const error = await provider
      .ensureKey({ databaseFileExistsEncrypted: false })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CsprngGenerationError);
    const thrown = error as Error;
    expect(thrown.message).toContain('null/undefined');
    expect(thrown.message).toContain('вместо ожидаемых 32 байт');
    expect(thrown.message).not.toMatch(/[0-9a-f]{32,}/);
    expect(thrown.cause).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it('неверная длина вывода CSPRNG — безопасная диагностика (ожидаемая/фактическая длина), ключ не сохраняется', async () => {
    // 31 и 33 байта — любые длины, отличные от требуемых 32.
    for (const wrongLength of [31, 33]) {
      const store = new FakeSecureStore();
      const provider = new SecureStoreKeyProvider(
        store,
        new FakeCsprng({ overrideLength: wrongLength }),
      );

      const error = await provider
        .ensureKey({ databaseFileExistsEncrypted: false })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CsprngGenerationError);
      expect(isDatabaseInfrastructureError(error)).toBe(true);
      if (isDatabaseInfrastructureError(error)) {
        expect(error.code).toBe('CSPRNG_GENERATION_FAILED');
      }

      // Требование 2: безопасная структурная диагностика — ожидаемая (32)
      // и фактическая длины; материалов ключа и сырых текстов нет;
      // cause отсутствует.
      const thrown = error as Error;
      expect(thrown.message).toContain(`вернул ${wrongLength} байт`);
      expect(thrown.message).toContain('вместо ожидаемых 32 байт');
      expect(thrown.message).not.toMatch(/[0-9a-f]{32,}/);
      expect(thrown.cause).toBeUndefined();

      // Требование 3: некорректный ключ не сохранён — хранилище пусто.
      expect(store.size).toBe(0);
      expect(store.has(DATABASE_KEY_STORE_ITEM)).toBe(false);
    }
  });

  it('при последующих запусках использует существующий ключ', async () => {
    const store = new FakeSecureStore();
    const provider = new SecureStoreKeyProvider(store, new FakeCsprng());

    const first = await provider.ensureKey({ databaseFileExistsEncrypted: false });
    const second = await provider.ensureKey({ databaseFileExistsEncrypted: true });
    const third = await provider.ensureKey({ databaseFileExistsEncrypted: true });

    expect(second.createdNow).toBe(false);
    expect(third.createdNow).toBe(false);
    expect(bytesToHex(second.key)).toBe(bytesToHex(first.key));
    expect(bytesToHex(third.key)).toBe(bytesToHex(first.key));
    // Ключ не перезаписывался.
    expect(store.size).toBe(1);
  });

  it('критический сценарий: существующая БД без ключа — автогенерация запрещена', async () => {
    const store = new FakeSecureStore();
    const provider = new SecureStoreKeyProvider(store, new FakeCsprng());

    // Файл БД существует и зашифрован, ключа в SecureStore нет.
    const error = await provider
      .ensureKey({ databaseFileExistsEncrypted: true })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DatabaseKeyMissingError);
    expect(isDatabaseInfrastructureError(error)).toBe(true);
    if (isDatabaseInfrastructureError(error)) {
      expect(error.code).toBe('DATABASE_KEY_MISSING');
    }

    // Ключ НЕ был сгенерирован и сохранён: хранилище пусто, БД не тронута.
    expect(store.size).toBe(0);
    expect(store.has(DATABASE_KEY_STORE_ITEM)).toBe(false);
  });

  it('повреждённые данные ключа в хранилище — явная ошибка формата', async () => {
    // 'zz' — не-hex символы; 'abcd' — валидный hex, но не 32 байта; 'abc' — нечётная длина.
    const cases: string[] = ['zz', 'abcd', 'abc'];
    for (const raw of cases) {
      const store = new FakeSecureStore();
      await store.setItemAsync(DATABASE_KEY_STORE_ITEM, raw);
      const provider = new SecureStoreKeyProvider(store, new FakeCsprng());
      const error = await provider
        .ensureKey({ databaseFileExistsEncrypted: false })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(DatabaseKeyCorruptedError);
      expect(isDatabaseInfrastructureError(error)).toBe(true);
      if (isDatabaseInfrastructureError(error)) {
        expect(error.code).toBe('DATABASE_KEY_CORRUPTED');
      }
    }
  });

  it('без CSPRNG-провайдера генерация новой БД завершается явной ошибкой', async () => {
    const store = new FakeSecureStore();
    const provider = new SecureStoreKeyProvider(store, null);

    const error = await provider
      .ensureKey({ databaseFileExistsEncrypted: false })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CsprngNotConfiguredError);
    expect(isDatabaseInfrastructureError(error)).toBe(true);
    if (isDatabaseInfrastructureError(error)) {
      expect(error.code).toBe('CSPRNG_NOT_CONFIGURED');
    }
    expect(store.size).toBe(0);
  });

  it('существующий ключ работает даже без CSPRNG-провайдера', async () => {
    const store = new FakeSecureStore();
    const withCsprng = new SecureStoreKeyProvider(store, new FakeCsprng());
    const created = await withCsprng.ensureKey({ databaseFileExistsEncrypted: false });

    // "Приложение перезапущено": CSPRNG не настроен, но ключ уже в хранилище.
    const withoutCsprng = new SecureStoreKeyProvider(store, null);
    const reused = await withoutCsprng.ensureKey({ databaseFileExistsEncrypted: true });

    expect(reused.createdNow).toBe(false);
    expect(bytesToHex(reused.key)).toBe(bytesToHex(created.key));
  });

  it('hex-кодирование: round-trip и валидация длины ключа', () => {
    const bytes = new Uint8Array([0x00, 0x0f, 0xff, 0xa5]);
    expect(bytesToHex(bytes)).toBe('000fffa5');
    expect(hexToBytes('000fffa5')).toEqual(bytes);
    expect(() => hexToBytes('abc')).toThrow(DatabaseKeyCorruptedError);
    expect(() => hexToBytes('gg')).toThrow(DatabaseKeyCorruptedError);
  });
});