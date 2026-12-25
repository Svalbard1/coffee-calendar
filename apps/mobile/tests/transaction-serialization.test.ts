/**
 * Тесты транзакционной сериализации Database Layer (Stage 4.1 §6.4).
 *
 * Ключевое требование брифа: «Добавь тест, демонстрирующий, что независимый
 * запрос не вмешивается в критическую транзакцию».
 *
 * Реальная SQL-семантика обеспечивается node:sqlite; поведение SQLCipher
 * (guard + probe) задаётся scripted-адаптером — настоящее шифрование
 * проверяется только на Development Build (блокер зафиксирован в отчёте).
 */
import { DatabaseNotOpenError, isDatabaseInfrastructureError } from '../src/db/errors';
import { CoffeeCalendarDatabase } from '../src/db/database-layer';
import type { DatabaseLayerOptions } from '../src/db/database-layer';
import { infrastructureMetaMigration } from '../src/db/migrations/001-infrastructure-meta';
import { SecureStoreKeyProvider } from '../src/db/key-provider';
import { FakeCsprng } from './test-utils/fake-csprng';
import { FakeSecureStore } from './test-utils/fake-secure-store';
import { NodeSqliteExecutor } from './test-utils/node-sqlite-executor';
import { ScriptedExecutor } from './test-utils/scripted-executor';

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

interface TestContext {
  db: CoffeeCalendarDatabase;
  scripted: ScriptedExecutor;
  store: FakeSecureStore;
}

async function createTestDb(overrides: Partial<DatabaseLayerOptions> = {}): Promise<TestContext> {
  const store = new FakeSecureStore();
  const keyProvider = new SecureStoreKeyProvider(store, new FakeCsprng());
  const delegate = new NodeSqliteExecutor();
  const scripted = new ScriptedExecutor(delegate, {
    cipherVersion: '4.5.7',
    probes: ['readable', 'readable'],
  });
  const db = new CoffeeCalendarDatabase({
    databaseName: 'test.db',
    keyProvider,
    migrations: [infrastructureMetaMigration],
    createExecutor: async () => scripted,
    lockTimeoutMs: 200,
    ...overrides,
  });
  await db.initialize();
  return { db, scripted, store };
}

describe('Транзакционная сериализация (Stage 4.1 §6.4)', () => {
  it('независимый запрос не вмешивается в критическую транзакцию', async () => {
    const { db } = await createTestDb();
    await db.run('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
    await db.run('INSERT INTO notes (body) VALUES (?)', ['pre-existing']);

    const order: string[] = [];

    // Критическая транзакция: долгая работа внутри BEGIN...COMMIT.
    const txPromise = db.transaction(async (scope) => {
      order.push('tx:begin');
      await scope.runAsync('INSERT INTO notes (body) VALUES (?)', ['inside-transaction']);
      order.push('tx:before-wait');
      await delay(40);
      order.push('tx:after-wait');
      const rows = await scope.getAllAsync<{ body: string }>('SELECT body FROM notes');
      order.push(`tx:rows:${rows.length}`);
      return rows.length;
    });

    // Независимый запрос, выпущенный ДО завершения транзакции.
    const queryPromise = db
      .getAll<{ body: string }>('SELECT body FROM notes')
      .then((rows) => {
        order.push(`query:rows:${rows.length}`);
        return rows;
      });

    const txRows = await txPromise;
    const queryRows = await queryPromise;

    // Независимый запрос выполнился ПОСЛЕ завершения транзакции (FIFO-мьютекс):
    // он не попал в активную транзакцию и не был выполнен параллельно с ней.
    expect(order).toEqual([
      'tx:begin',
      'tx:before-wait',
      'tx:after-wait',
      'tx:rows:2',
      'query:rows:2',
    ]);
    expect(txRows).toBe(2);
    // Запрос увидел закоммиченное состояние (обе строки), а не промежуточное.
    expect(queryRows.map((row) => row.body)).toEqual(['pre-existing', 'inside-transaction']);
  });

  it('две конкурентные транзакции сериализуются в порядке FIFO', async () => {
    const { db } = await createTestDb();
    await db.run('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');

    const order: string[] = [];
    const tx1 = db.transaction(async (scope) => {
      order.push('tx1:begin');
      await scope.runAsync('INSERT INTO notes (body) VALUES (?)', ['tx1']);
      await delay(30);
      order.push('tx1:end');
    });
    const tx2 = db.transaction(async (scope) => {
      order.push('tx2:begin');
      await scope.runAsync('INSERT INTO notes (body) VALUES (?)', ['tx2']);
      order.push('tx2:end');
    });

    await Promise.all([tx1, tx2]);

    expect(order).toEqual(['tx1:begin', 'tx1:end', 'tx2:begin', 'tx2:end']);
    const rows = await db.getAll<{ body: string }>('SELECT body FROM notes ORDER BY id');
    expect(rows.map((row) => row.body)).toEqual(['tx1', 'tx2']);
  });

  it('ошибка внутри транзакции откатывает её изменения и оставляет соединение рабочим', async () => {
    const { db } = await createTestDb();
    await db.run('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');

    await expect(
      db.transaction(async (scope) => {
        await scope.runAsync('INSERT INTO notes (body) VALUES (?)', ['doomed']);
        throw new Error('deliberate failure');
      }),
    ).rejects.toThrow('deliberate failure');

    // ROLLBACK выполнен: незакоммиченная запись отсутствует.
    expect(await db.getAll('SELECT body FROM notes')).toEqual([]);

    // Соединение пригодно для дальнейшей работы.
    await db.run('INSERT INTO notes (body) VALUES (?)', ['after-rollback']);
    const rows = await db.getAll<{ body: string }>('SELECT body FROM notes');
    expect(rows.map((row) => row.body)).toEqual(['after-rollback']);
  });

  it('вложенная транзакция отклоняется явной ошибкой TRANSACTION_BUSY', async () => {
    const { db } = await createTestDb({ lockTimeoutMs: 50 });
    await db.run('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');

    // db.getAll внутри транзакции требует повторного захвата мьютекса:
    // вместо тихой вложенной транзакции — ожидание и явный таймаут.
    const error = await db
      .transaction(async (scope) => {
        await scope.runAsync('INSERT INTO notes (body) VALUES (?)', ['nested-attempt']);
        await db.getAll('SELECT body FROM notes');
      })
      .catch((caught: unknown) => caught);

    expect(isDatabaseInfrastructureError(error)).toBe(true);
    if (isDatabaseInfrastructureError(error)) {
      expect(error.code).toBe('TRANSACTION_BUSY');
    }

    // Внешняя транзакция откатана: вложенная попытка не оставила следов.
    expect(await db.getAll('SELECT body FROM notes')).toEqual([]);
  });

  it('операции до открытия и после закрытия БД завершаются DATABASE_NOT_OPEN', async () => {
    const store = new FakeSecureStore();
    const db = new CoffeeCalendarDatabase({
      databaseName: 'test.db',
      keyProvider: new SecureStoreKeyProvider(store, new FakeCsprng()),
      migrations: [infrastructureMetaMigration],
      createExecutor: async () => new ScriptedExecutor(new NodeSqliteExecutor(), { cipherVersion: '4.5.7' }),
    });

    const beforeOpen = await db.getAll('SELECT 1').catch((caught: unknown) => caught);
    expect(beforeOpen).toBeInstanceOf(DatabaseNotOpenError);
    expect(isDatabaseInfrastructureError(beforeOpen)).toBe(true);
    if (isDatabaseInfrastructureError(beforeOpen)) {
      expect(beforeOpen.code).toBe('DATABASE_NOT_OPEN');
    }

    const txBeforeOpen = await db
      .transaction(async (scope) => scope.runAsync('INSERT INTO t VALUES (1)'))
      .catch((caught: unknown) => caught);
    expect(txBeforeOpen).toBeInstanceOf(DatabaseNotOpenError);

    await db.initialize();
    await db.close();

    const afterClose = await db.run('SELECT 1').catch((caught: unknown) => caught);
    expect(afterClose).toBeInstanceOf(DatabaseNotOpenError);
    expect(isDatabaseInfrastructureError(afterClose)).toBe(true);
    if (isDatabaseInfrastructureError(afterClose)) {
      expect(afterClose.code).toBe('DATABASE_NOT_OPEN');
    }
  });
});