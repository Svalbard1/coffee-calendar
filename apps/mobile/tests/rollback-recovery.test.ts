/**
 * Тесты восстановления после сбоя ROLLBACK (Stage 4.1 follow-up).
 *
 * Дефект: при сбое ROLLBACK активная транзакция оставляет состояние
 * соединения неопределённым. Database Layer обязан вывести такое соединение
 * из эксплуатации: пометить слой неработоспособным, отсоединить повреждённый
 * executor, best-effort закрыть соединение и отклонить последующие операции
 * явной ошибкой — без выполнения SQL на повреждённом соединении.
 *
 * Executor для сценария определён локально: ScriptedExecutor не умеет
 * сценарировать сбой ROLLBACK, а менять общую тест-обвязку Stage 4.1 вне
 * scope этого follow-up.
 *
 * Follow-up (safe rollback diagnostics): диагностика TransactionRollbackFailedError
 * и lastError не копирует произвольные тексты ошибок — в message попадают только
 * коды инфраструктурных ошибок (codeOf) либо категория UNEXPECTED_ERROR. Тесты
 * проверяют отсутствие sentinel-строк и SQL-подобных текстов в диагностике.
 */
import {
  DatabaseKeyMismatchError,
  DatabaseNotOpenError,
  TransactionRollbackFailedError,
  isDatabaseInfrastructureError,
} from '../src/db/errors';
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import type { DatabaseLayerOptions } from '../src/db/database-layer';
import { infrastructureMetaMigration } from '../src/db/migrations/001-infrastructure-meta';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import type { RawSqlExecutor, SQLiteBindParams, SQLiteRunResult } from '../src/db/types';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';
import type { ScriptedExecutorOptions } from './test-utils/scripted-executor';

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Executor сценария сбоя ROLLBACK: делегирует всю реальную SQL-работу
 * внутреннему ScriptedExecutor (поведение SQLCipher задаётся сценарием),
 * но ROLLBACK всегда завершается ошибкой.
 *
 * Фиксирует:
 * - число попыток закрытия соединения (best-effort close, требование 2);
 * - любой SQL, достигший executor'а ПОСЛЕ сбоя ROLLBACK (требование 3:
 *   после карантина слой не должен выполнять SQL на повреждённом соединении;
 *   массив обязан остаться пустым).
 */
class RollbackFailingExecutor implements RawSqlExecutor {
  readonly inner: ScriptedExecutor;

  /** Число вызовов closeAsync (best-effort закрытие после карантина). */
  closeAttempts = 0;

  /** SQL, достигший executor'а после сбоя ROLLBACK (ожидается пустота). */
  readonly sqlAfterRollbackFailure: string[] = [];

  /** Установлен после первого сбоя ROLLBACK. */
  rollbackFailed = false;

  private closeError: Error | null = null;

  /** Настраиваемая ошибка ROLLBACK (по умолчанию — фиксированный текст). */
  private rollbackError: Error | null = null;

  constructor(delegate: RawSqlExecutor, options: ScriptedExecutorOptions = {}) {
    this.inner = new ScriptedExecutor(delegate, options);
  }

  /** Делаем closeAsync завершающимся ошибкой (проверка best-effort). */
  failCloseWith(error: Error): void {
    this.closeError = error;
  }

  /**
   * Делаем ROLLBACK завершающимся ошибкой с настраиваемым текстом
   * (сценарий sentinel-строк: произвольный текст не должен попасть
   * в диагностику Database Layer).
   */
  failRollbackWith(error: Error): void {
    this.rollbackError = error;
  }

  private recordSqlAfterFailure(sql: string): void {
    if (this.rollbackFailed) {
      this.sqlAfterRollbackFailure.push(sql);
    }
  }

  async execAsync(sql: string): Promise<void> {
    this.recordSqlAfterFailure(sql);
    if (sql === 'ROLLBACK') {
      this.rollbackFailed = true;
      throw this.rollbackError ?? new Error('scripted ROLLBACK failure');
    }
    return this.inner.execAsync(sql);
  }

  async runAsync(sql: string, params?: SQLiteBindParams): Promise<SQLiteRunResult> {
    this.recordSqlAfterFailure(sql);
    return this.inner.runAsync(sql, params);
  }

  async getFirstAsync<T>(sql: string, params?: SQLiteBindParams): Promise<T | null> {
    this.recordSqlAfterFailure(sql);
    return this.inner.getFirstAsync<T>(sql, params);
  }

  async getAllAsync<T>(sql: string, params?: SQLiteBindParams): Promise<T[]> {
    this.recordSqlAfterFailure(sql);
    return this.inner.getAllAsync<T>(sql, params);
  }

  async closeAsync(): Promise<void> {
    this.closeAttempts += 1;
    if (this.closeError !== null) {
      throw this.closeError;
    }
    return this.inner.closeAsync();
  }
}

interface TestContext {
  db: CoffeeCalendarDatabase;
  executor: RollbackFailingExecutor;
}

async function createTestDb(
  overrides: Partial<DatabaseLayerOptions> = {},
): Promise<TestContext> {
  const store = new FakeSecureStore();
  const keyProvider = new SecureStoreKeyProvider(store, new FakeCsprng());
  const executor = new RollbackFailingExecutor(new NodeSqliteExecutor(), {
    cipherVersion: '4.5.7',
    probes: ['readable', 'readable'],
  });
  const db = new CoffeeCalendarDatabase({
    databaseName: 'test.db',
    keyProvider,
    migrations: [infrastructureMetaMigration],
    createExecutor: async () => executor,
    lockTimeoutMs: 200,
    ...overrides,
  });
  await db.initialize();
  return { db, executor };
}

describe('Сбой ROLLBACK: вывод соединения из эксплуатации (Stage 4.1 follow-up)', () => {
  it('сбой ROLLBACK выбрасывает TransactionRollbackFailedError и выводит соединение из эксплуатации', async () => {
    const { db, executor } = await createTestDb();
    await db.run('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');

    const error = await db
      .transaction(async (scope) => {
        await scope.runAsync('INSERT INTO notes (body) VALUES (?)', ['doomed']);
        throw new Error('deliberate failure');
      })
      .catch((caught: unknown) => caught);

    // Требование 1: явная TransactionRollbackFailedError (тихий «успех» недопустим, §8).
    expect(error).toBeInstanceOf(TransactionRollbackFailedError);
    expect(isDatabaseInfrastructureError(error)).toBe(true);
    if (isDatabaseInfrastructureError(error)) {
      expect(error.code).toBe('TRANSACTION_ROLLBACK_FAILED');
    }

    // Безопасная диагностика: произвольные тексты ошибок ('scripted ROLLBACK
    // failure', 'deliberate failure') НЕ копируются; сохраняются только
    // указание на сбой ROLLBACK и стабильные категории (обе ошибки — обычные
    // Error, категория UNEXPECTED_ERROR).
    const message = (error as Error).message;
    expect(message).toContain('ROLLBACK не выполнен');
    expect(message).toContain('UNEXPECTED_ERROR');
    expect(message).not.toContain('scripted ROLLBACK failure');
    expect(message).not.toContain('deliberate failure');
    // Без секретов: ни материалов ключа, ни длинных hex-строк (§8).
    expect(message).not.toMatch(/x'[0-9a-f]/);
    expect(message).not.toMatch(/[0-9a-f]{32,}/);

    // Требование 2: слой помечен неработоспособным, executor отсоединён.
    const status = db.getStatus();
    expect(status.state).toBe('failed');
    expect(status.lastError?.code).toBe('TRANSACTION_ROLLBACK_FAILED');
    expect(status.lastError?.message).toContain('ROLLBACK не выполнен');
    expect(status.lastError?.message).toContain('UNEXPECTED_ERROR');
    expect(status.lastError?.message).not.toContain('scripted ROLLBACK failure');
    expect(status.lastError?.message).not.toContain('deliberate failure');

    // Требование 2: best-effort попытка закрытия повреждённого соединения.
    expect(executor.rollbackFailed).toBe(true);
    expect(executor.closeAttempts).toBeGreaterThanOrEqual(1);
  });

  it('операции, ожидающие в очереди, получают DATABASE_NOT_OPEN и не выполняют SQL', async () => {
    const { db, executor } = await createTestDb();
    await db.run('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');

    // Транзакция удерживает мьютекс и завершается сбоя ROLLBACK.
    const txPromise = db
      .transaction(async (scope) => {
        await scope.runAsync('INSERT INTO notes (body) VALUES (?)', ['doomed']);
        await delay(40);
        throw new Error('deliberate failure');
      })
      .catch((caught: unknown) => caught);

    // Операция, поставленная в очередь МЬЮТЕКС во время активной транзакции.
    const queuedPromise = db.getAll('SELECT body FROM notes').catch((caught: unknown) => caught);

    const txError = await txPromise;
    const queuedError = await queuedPromise;

    // Транзакция — явная ошибка сбоя ROLLBACK.
    expect(txError).toBeInstanceOf(TransactionRollbackFailedError);

    // Требование 3: ожидающая в очереди операция получает явную ошибку
    // закрытой/недоступной БД после карантина соединения.
    expect(queuedError).toBeInstanceOf(DatabaseNotOpenError);
    expect(isDatabaseInfrastructureError(queuedError)).toBe(true);
    if (isDatabaseInfrastructureError(queuedError)) {
      expect(queuedError.code).toBe('DATABASE_NOT_OPEN');
    }

    // Требование 3: ни один SQL не выполнен на повреждённом соединении.
    expect(executor.sqlAfterRollbackFailure).toEqual([]);
  });

  it('последующие операции отклоняются DATABASE_NOT_OPEN без выполнения SQL', async () => {
    const { db, executor } = await createTestDb();
    await db.run('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');

    await db
      .transaction(async (scope) => {
        await scope.runAsync('INSERT INTO notes (body) VALUES (?)', ['doomed']);
        throw new Error('deliberate failure');
      })
      .catch(() => undefined);

    expect(db.getStatus().state).toBe('failed');

    // Все типы операций после карантина отклоняются явной ошибкой.
    for (const attempt of [
      () => db.run('INSERT INTO notes (body) VALUES (?)', ['after-failure']),
      () => db.getAll('SELECT body FROM notes'),
      () => db.getFirst('SELECT body FROM notes'),
      () => db.exec('PRAGMA foreign_keys = ON'),
      () => db.transaction((scope) => scope.runAsync('INSERT INTO notes (body) VALUES (?)', ['tx-after-failure'])),
    ]) {
      const error = await attempt().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(DatabaseNotOpenError);
      expect(isDatabaseInfrastructureError(error)).toBe(true);
      if (isDatabaseInfrastructureError(error)) {
        expect(error.code).toBe('DATABASE_NOT_OPEN');
      }
    }

    // Ни один SQL не достиг executor'а после сбоя ROLLBACK.
    expect(executor.sqlAfterRollbackFailure).toEqual([]);
  });

  it('ошибка best-effort закрытия не заменяет основную ошибку TransactionRollbackFailedError', async () => {
    const { db, executor } = await createTestDb();
    await db.run('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');

    // CloseAsync повреждённого соединения тоже завершается ошибкой.
    executor.failCloseWith(new Error('scripted close failure'));

    const error = await db
      .transaction(async (scope) => {
        await scope.runAsync('INSERT INTO notes (body) VALUES (?)', ['doomed']);
        throw new Error('deliberate failure');
      })
      .catch((caught: unknown) => caught);

    // Основная ошибка (сбой ROLLBACK) сохраняется; ошибка закрытия не маскирует её.
    expect(error).toBeInstanceOf(TransactionRollbackFailedError);
    expect((error as Error).message).toContain('ROLLBACK не выполнен');
    expect((error as Error).message).not.toContain('scripted close failure');
    expect((error as Error).message).not.toContain('scripted ROLLBACK failure');

    // Попытка закрытия состоялась, слой неработоспособен.
    expect(executor.closeAttempts).toBeGreaterThanOrEqual(1);
    expect(db.getStatus().state).toBe('failed');
    expect(executor.sqlAfterRollbackFailure).toEqual([]);
  });

  it('безопасная диагностика: sentinel-строки и SQL-подобный текст ошибок не попадают в message и lastError', async () => {
    const { db, executor } = await createTestDb();
    await db.run('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');

    // Различные чувствительные sentinel-строки в исходной ошибке и ошибке
    // ROLLBACK; ошибка ROLLBACK дополнительно содержит SQL-подобный текст.
    const sentinelOriginal = 'SENTINEL_ORIGINAL_9f3k: персональные данные "Иван Петров" ivan.petrov@example.com';
    const sentinelRollback =
      "SENTINEL_ROLLBACK_2x7q: SQL: UPDATE notes SET body = 'личный текст' WHERE id = 42";
    executor.failRollbackWith(new Error(sentinelRollback));

    const error = await db
      .transaction(async (scope) => {
        await scope.runAsync('INSERT INTO notes (body) VALUES (?)', ['личный текст']);
        throw new Error(sentinelOriginal);
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TransactionRollbackFailedError);
    const message = (error as Error).message;

    // Требование 1: ни sentinel-строка, ни SQL-подобный текст, ни SQL-параметр
    // не попали в выброшенную ошибку.
    expect(message).not.toContain('SENTINEL_ORIGINAL_9f3k');
    expect(message).not.toContain('SENTINEL_ROLLBACK_2x7q');
    expect(message).not.toContain('Иван Петров');
    expect(message).not.toContain('ivan.petrov@example.com');
    expect(message).not.toContain('UPDATE notes');
    expect(message).not.toContain('личный текст');

    // Требование 2: безопасная диагностика сохранена — указание на сбой ROLLBACK
    // и стабильные категории (обе ошибки — обычные Error → UNEXPECTED_ERROR).
    expect(message).toContain('ROLLBACK не выполнен');
    expect(message).toContain('UNEXPECTED_ERROR');

    // Требование 1: lastError.message — та же безопасная диагностика.
    const status = db.getStatus();
    expect(status.state).toBe('failed');
    expect(status.lastError?.code).toBe('TRANSACTION_ROLLBACK_FAILED');
    expect(status.lastError?.message).not.toContain('SENTINEL_ORIGINAL_9f3k');
    expect(status.lastError?.message).not.toContain('SENTINEL_ROLLBACK_2x7q');
    expect(status.lastError?.message).not.toContain('Иван Петров');
    expect(status.lastError?.message).not.toContain('ivan.petrov@example.com');
    expect(status.lastError?.message).not.toContain('UPDATE notes');
    expect(status.lastError?.message).not.toContain('личный текст');
    expect(status.lastError?.message).toContain('ROLLBACK не выполнен');
    expect(status.lastError?.message).toContain('UNEXPECTED_ERROR');

    // Требование 3: карантин сохранён — SQL на повреждённом соединении не выполнялся.
    expect(executor.sqlAfterRollbackFailure).toEqual([]);
    expect(executor.closeAttempts).toBeGreaterThanOrEqual(1);
  });

  it('диагностика сохраняет код известной инфраструктурной ошибки, но не её сырой текст', async () => {
    const { db } = await createTestDb();
    await db.run('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');

    const error = await db
      .transaction(async (scope) => {
        await scope.runAsync('INSERT INTO notes (body) VALUES (?)', ['doomed']);
        throw new DatabaseKeyMismatchError('сырые детали: SENTINEL_INFRA_5w2p');
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TransactionRollbackFailedError);
    const message = (error as Error).message;

    // Требование 2: код известной инфраструктурной ошибки сохранён (codeOf);
    // категория сбоя ROLLBACK (обычный Error) — UNEXPECTED_ERROR.
    expect(message).toContain('DATABASE_KEY_MISMATCH');
    expect(message).toContain('UNEXPECTED_ERROR');
    expect(message).toContain('ROLLBACK не выполнен');

    // Требование 1: сырой текст (.message/.name/String(error)) исходной ошибки
    // не скопирован ни в ошибку, ни в lastError.
    expect(message).not.toContain('SENTINEL_INFRA_5w2p');
    expect(message).not.toContain('сырые детали');
    const status = db.getStatus();
    expect(status.lastError?.message).toContain('DATABASE_KEY_MISMATCH');
    expect(status.lastError?.message).not.toContain('SENTINEL_INFRA_5w2p');
    expect(status.lastError?.message).not.toContain('сырые детали');
  });

  it('успешный ROLLBACK оставляет соединение рабочим (регрессия §6.4)', async () => {
    // Контроль: обычный откат (ROLLBACK succeeds) НЕ переводит слой в карантин.
    const store = new FakeSecureStore();
    const scripted = new ScriptedExecutor(new NodeSqliteExecutor(), {
      cipherVersion: '4.5.7',
    });
    const db = new CoffeeCalendarDatabase({
      databaseName: 'test.db',
      keyProvider: new SecureStoreKeyProvider(store, new FakeCsprng()),
      migrations: [infrastructureMetaMigration],
      createExecutor: async () => scripted,
      lockTimeoutMs: 200,
    });
    await db.initialize();
    await db.run('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');

    await expect(
      db.transaction(async (scope) => {
        await scope.runAsync('INSERT INTO notes (body) VALUES (?)', ['doomed']);
        throw new Error('deliberate failure');
      }),
    ).rejects.toThrow('deliberate failure');

    // Соединение пригодно: ROLLBACK succeeded, слой остаётся 'open'.
    expect(db.getStatus().state).toBe('open');
    expect(await db.getAll('SELECT body FROM notes')).toEqual([]);
    await db.run('INSERT INTO notes (body) VALUES (?)', ['after-rollback']);
    expect(await db.getAll('SELECT body FROM notes')).toEqual([{ body: 'after-rollback' }]);
  });
});