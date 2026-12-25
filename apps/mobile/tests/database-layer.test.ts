/**
 * Тесты обработки ошибок Database Layer (Stage 4.1 §6.3, §6.5, §8).
 *
 * Проверяются fail-closed сценарии: отсутствие SQLCipher, критический
 * сценарий «БД существует, ключа нет», несовпадение ключа, повторное
 * открытие, статусы диагностики. Реальная SQL-семантика — node:sqlite;
 * поведение SQLCipher задаётся scripted-адаптером (настоящее шифрование
 * проверяется только на Development Build — блокер в отчёте).
 */
import {
  CsprngGenerationError,
  DatabaseKeyMissingError,
  DatabaseKeyMismatchError,
  DatabaseOpenFailedError,
  SqlCipherUnavailableError,
  isDatabaseInfrastructureError,
} from '../src/db/errors';
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import type { DatabaseLayerOptions } from '../src/db/database-layer';
import { DATABASE_KEY_STORE_ITEM } from '../src/db/key-provider';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import { infrastructureMetaMigration } from '../src/db/migrations/001-infrastructure-meta';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';

interface TestContext {
  db: CoffeeCalendarDatabase;
  scripted: ScriptedExecutor;
  store: FakeSecureStore;
}

async function createTestDb(
  scriptedOptions: { cipherVersion?: string | null; probes?: ('readable' | 'not-database' | 'other-error')[] },
  overrides: Partial<DatabaseLayerOptions> = {},
): Promise<TestContext> {
  const store = new FakeSecureStore();
  const keyProvider = new SecureStoreKeyProvider(store, new FakeCsprng());
  const scripted = new ScriptedExecutor(new NodeSqliteExecutor(), scriptedOptions);
  const db = new CoffeeCalendarDatabase({
    databaseName: 'test.db',
    keyProvider,
    migrations: [infrastructureMetaMigration],
    createExecutor: async () => scripted,
    lockTimeoutMs: 200,
    ...overrides,
  });
  return { db, scripted, store };
}

async function expectErrorCode(
  promise: Promise<unknown>,
  expectedCode: string,
): Promise<void> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(isDatabaseInfrastructureError(error)).toBe(true);
  if (isDatabaseInfrastructureError(error)) {
    expect(error.code).toBe(expectedCode);
  }
}

describe('Database Layer: обработка ошибок (fail-closed)', () => {
  it('отсутствие SQLCipher запрещает открытие БД (guard до ключа)', async () => {
    const { db, scripted, store } = await createTestDb({ cipherVersion: null });

    await expectErrorCode(db.initialize(), 'SQLCIPHER_UNAVAILABLE');

    const status = db.getStatus();
    expect(status.state).toBe('failed');
    // Guard не пройден: версия шифрования не зафиксирована.
    expect(status.sqlCipherVersion).toBeNull();
    expect(status.lastError?.code).toBe('SQLCIPHER_UNAVAILABLE');
    // До ключа дело не дошло: ключ не генерировался, PRAGMA key не выполнялась.
    expect(store.size).toBe(0);
    expect(scripted.executed.some((sql) => sql.startsWith('PRAGMA key'))).toBe(false);
  });

  it('успешная инициализация: guard, ключ, PRAGMA, миграции — в правильном порядке', async () => {
    const { db, scripted } = await createTestDb({
      cipherVersion: '4.5.7',
      probes: ['readable', 'readable'],
    });

    const status = await db.initialize();

    expect(status.state).toBe('open');
    expect(status.sqlCipherVersion).toBe('4.5.7');
    expect(status.userVersion).toBe(1);
    expect(status.keyCreatedOnInitialize).toBe(true);
    expect(status.lastError).toBeNull();

    // Порядок операторов: ключ ДО первого чтения данных, затем per-connection
    // PRAGMA, затем миграции (BEGIN IMMEDIATE ... user_version ... COMMIT).
    const keyIndex = scripted.executed.findIndex((sql) => sql.startsWith('PRAGMA key'));
    const fkIndex = scripted.executed.indexOf('PRAGMA foreign_keys = ON');
    const walIndex = scripted.executed.indexOf('PRAGMA journal_mode = WAL');
    const beginIndex = scripted.executed.indexOf('BEGIN IMMEDIATE');
    const commitIndex = scripted.executed.indexOf('COMMIT');
    expect(keyIndex).toBeGreaterThanOrEqual(0);
    expect(fkIndex).toBeGreaterThan(keyIndex);
    expect(walIndex).toBeGreaterThan(fkIndex);
    expect(beginIndex).toBeGreaterThan(walIndex);
    expect(commitIndex).toBeGreaterThan(beginIndex);
    expect(scripted.executed).toContain('PRAGMA user_version = 1');

    // Ключ установлен в формате raw key SQLCipher: x'<64 hex>' (32 байта).
    const keyStatement = scripted.executed[keyIndex];
    expect(keyStatement).toMatch(/^PRAGMA key = "x'[0-9a-f]{64}'";$/);

    // Миграция применена: служебная таблица и baseline-строка на месте.
    const meta = await db.getAll<{ meta_key: string; meta_value: string }>(
      'SELECT meta_key, meta_value FROM infrastructure_meta',
    );
    expect(meta).toEqual([{ meta_key: 'schema_baseline', meta_value: 'stage-4.1-foundation' }]);
  });

  it('критический сценарий: существующая зашифрованная БД без ключа — открытие прекращено', async () => {
    const { db, scripted, store } = await createTestDb({
      cipherVersion: '4.5.7',
      probes: ['not-database', 'readable'],
    });

    // Probe до ключа показал зашифрованный файл; ключа в SecureStore нет.
    await expectErrorCode(db.initialize(), 'DATABASE_KEY_MISSING');

    const status = db.getStatus();
    expect(status.state).toBe('failed');
    expect(status.sqlCipherVersion).toBe('4.5.7'); // guard пройден и зафиксирован
    expect(status.lastError?.code).toBe('DATABASE_KEY_MISSING');

    // Автогенерация запрещена: ключ не создан, БД не перезаписана.
    expect(store.size).toBe(0);
    expect(store.has(DATABASE_KEY_STORE_ITEM)).toBe(false);
    // PRAGMA key не выполнялась — существующий файл БД не тронут.
    expect(scripted.executed.some((sql) => sql.startsWith('PRAGMA key'))).toBe(false);
  });

  it('ключ не подошёл к существующей БД — явная ошибка после проверочного чтения', async () => {
    const store = new FakeSecureStore();
    // Ключ есть в хранилище, но не подходит к файлу (probe после ключа — not-database).
    await store.setItemAsync(DATABASE_KEY_STORE_ITEM, '00'.repeat(32));
    const scripted = new ScriptedExecutor(new NodeSqliteExecutor(), {
      cipherVersion: '4.5.7',
      probes: ['readable', 'not-database'],
    });
    const db = new CoffeeCalendarDatabase({
      databaseName: 'test.db',
      keyProvider: new SecureStoreKeyProvider(store, new FakeCsprng()),
      migrations: [infrastructureMetaMigration],
      createExecutor: async () => scripted,
    });

    const error = await db.initialize().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DatabaseKeyMismatchError);
    expect(isDatabaseInfrastructureError(error)).toBe(true);
    if (isDatabaseInfrastructureError(error)) {
      expect(error.code).toBe('DATABASE_KEY_MISMATCH');
    }
    expect(db.getStatus().state).toBe('failed');
  });

  it('иная ошибка probe-чтения до ключа — DATABASE_OPEN_FAILED', async () => {
    const { db } = await createTestDb({
      cipherVersion: '4.5.7',
      probes: ['other-error', 'readable'],
    });

    const error = await db.initialize().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DatabaseOpenFailedError);
    expect(isDatabaseInfrastructureError(error)).toBe(true);
    if (isDatabaseInfrastructureError(error)) {
      expect(error.code).toBe('DATABASE_OPEN_FAILED');
    }
  });

  it('повторная инициализация открытой БД — DATABASE_ALREADY_OPEN', async () => {
    const { db } = await createTestDb({ cipherVersion: '4.5.7' });
    await db.initialize();

    await expectErrorCode(db.initialize(), 'DATABASE_ALREADY_OPEN');
    // Состояние не испорчено: БД остаётся открытой.
    expect(db.getStatus().state).toBe('open');
  });

  it('после close() инициализация повторна (жизненный цикл приложения)', async () => {
    const store = new FakeSecureStore();
    const scriptedOptions = { cipherVersion: '4.5.7' as string | null };
    // В runtime новое соединение создаётся на каждое открытие
    // (openExpoSqliteDatabase), поэтому и здесь executor создаётся заново.
    const db = new CoffeeCalendarDatabase({
      databaseName: 'test.db',
      keyProvider: new SecureStoreKeyProvider(store, new FakeCsprng()),
      migrations: [infrastructureMetaMigration],
      createExecutor: async () =>
        new ScriptedExecutor(new NodeSqliteExecutor(), scriptedOptions),
    });

    await db.initialize();
    await db.close();
    expect(db.getStatus().state).toBe('closed');

    const status = await db.initialize();
    expect(status.state).toBe('open');
    // Ключ уже существует: новый ключ не генерировался.
    expect(status.keyCreatedOnInitialize).toBe(false);
  });

  it('ошибка инициализации не содержит секретов в сообщении статуса', async () => {
    const { db } = await createTestDb({ cipherVersion: null });
    await db.initialize().catch(() => undefined);

    const lastError = db.getStatus().lastError;
    expect(lastError).not.toBeNull();
    // Сообщение описывает причину (отсутствие SQLCipher) и не содержит
    // ключевых материалов: ни значения PRAGMA key, ни длинной hex-строки.
    expect(lastError?.message).not.toMatch(/x'[0-9a-f]/);
    expect(lastError?.message).not.toMatch(/[0-9a-f]{32,}/);
  });

  it('ошибка createExecutor: sentinel и SQL-подобный текст не попадают в lastError.message', async () => {
    // Требование 4: текст ошибки этапа открытия содержит чувствительный
    // sentinel и SQL-подобный фрагмент с «персональными данными».
    const sentinel =
      "SENTINEL_OPEN_8k2m: сбой открытия соединения: UPDATE user_profiles SET email = 'ivan.petrov@example.com' WHERE id = 7";
    const db = new CoffeeCalendarDatabase({
      databaseName: 'test.db',
      keyProvider: new SecureStoreKeyProvider(new FakeSecureStore(), new FakeCsprng()),
      migrations: [infrastructureMetaMigration],
      createExecutor: async () => {
        throw new Error(sentinel);
      },
    });

    const error = await db.initialize().catch((caught: unknown) => caught);
    // Требование 3: вызывающий код по-прежнему получает исходное исключение
    // без изменений (тип и объект не подменяются).
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('SENTINEL_OPEN_8k2m');

    const status = db.getStatus();
    expect(status.state).toBe('failed');
    // Обычное Error — не инфраструктурная ошибка: категория UNEXPECTED_ERROR.
    expect(status.lastError).not.toBeNull();
    expect(status.lastError?.code).toBe('UNEXPECTED_ERROR');
    // Требование 1: безопасное обобщённое сообщение; сырые детали отсутствуют.
    expect(status.lastError?.message).toContain('Инициализация БД не выполнена');
    expect(status.lastError?.message).toContain('UNEXPECTED_ERROR');
    expect(status.lastError?.message).not.toContain('SENTINEL_OPEN_8k2m');
    expect(status.lastError?.message).not.toContain('UPDATE user_profiles');
    expect(status.lastError?.message).not.toContain('ivan.petrov@example.com');
  });

  it('известная инфраструктурная ошибка: тип и код CSPRNG-ошибки сохраняются, сырое сообщение генератора отсутствует', async () => {
    // Требование 5 (follow-up safe CSPRNG errors): сбой генератора содержит
    // sentinel и SQL-подобные данные. Тип и код CSPRNG_GENERATION_FAILED
    // сохраняются; сырое сообщение генератора не попадает ни в публичные
    // свойства самой ошибки (message/cause), ни в статус инициализации.
    const sentinel = 'SENTINEL_CSPRNG_4t9v: сбой генератора: SELECT token FROM app_secrets';
    const db = new CoffeeCalendarDatabase({
      databaseName: 'test.db',
      keyProvider: new SecureStoreKeyProvider(new FakeSecureStore(), new FakeCsprng({ failWith: new Error(sentinel) })),
      migrations: [infrastructureMetaMigration],
      createExecutor: async () =>
        new ScriptedExecutor(new NodeSqliteExecutor(), {
          cipherVersion: '4.5.7',
          probes: ['readable'],
        }),
    });

    const error = await db.initialize().catch((caught: unknown) => caught);
    // Тип и код CSPRNG-ошибки сохранены: сбой по-прежнему различим.
    expect(error).toBeInstanceOf(CsprngGenerationError);
    expect((error as Error).name).toBe('CsprngGenerationError');
    expect((error as Error).message).not.toContain('SENTINEL_CSPRNG_4t9v');
    expect((error as Error).message).not.toContain('SELECT token FROM app_secrets');
    expect((error as Error).cause).toBeUndefined();
    if (isDatabaseInfrastructureError(error)) {
      expect(error.code).toBe('CSPRNG_GENERATION_FAILED');
    }

    const status = db.getStatus();
    expect(status.state).toBe('failed');
    // Guard пройден и зафиксирован до сбоя генерации ключа.
    expect(status.sqlCipherVersion).toBe('4.5.7');
    // Код известной инфраструктурной ошибки сохранён в статусе.
    expect(status.lastError).not.toBeNull();
    expect(status.lastError?.code).toBe('CSPRNG_GENERATION_FAILED');
    // Безопасное сообщение статуса (follow-up safe initialization): сырые
    // детали CSPRNG-сбоя отсутствуют.
    expect(status.lastError?.message).toContain('Инициализация БД не выполнена');
    expect(status.lastError?.message).toContain('CSPRNG_GENERATION_FAILED');
    expect(status.lastError?.message).not.toContain('SENTINEL_CSPRNG_4t9v');
    expect(status.lastError?.message).not.toContain('SELECT token FROM app_secrets');
  });
});