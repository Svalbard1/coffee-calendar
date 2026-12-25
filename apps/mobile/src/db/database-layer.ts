/**
 * Централизованный Database Layer (Stage 4.1 §6.3, §6.4).
 *
 * Архитектура:
 * - единое соединение БД на весь жизненный цикл приложения;
 * - доступ к соединению сериализован через `SerialMutex` (FIFO-очередь):
 *   запрос из другого участка приложения не может попасть в уже активную
 *   транзакцию и не может выполняться параллельно с ней на одном соединении;
 * - `withTransactionAsync` из expo-sqlite намеренно НЕ используется: по
 *   документации он «не эксклюзивен, может быть прерван другими асинхронными
 *   запросами», то есть запросы из других участков могли бы попасть в чужую
 *   транзакцию. Собственная сериализация через мьютекс закрывает эту проблему
 *   программно, а не соглашением разработчиков (§6.4);
 * - порядок инициализации (fail-closed):
 *   1) SQLCipher guard (`PRAGMA cipher_version`) — ДО установки ключа;
 *   2) probe-чтение до ключа: новая БД / существующая зашифрованная БД;
 *   3) резолвинг ключа через SecureStoreKeyProvider (критический сценарий §6.5);
 *   4) установка ключа `PRAGMA key` ДО первого чтения данных;
 *   5) проверка ключа реальным чтением;
 *   6) per-connection PRAGMA: `foreign_keys = ON`, `journal_mode = WAL`;
 *   7) миграции (`PRAGMA user_version`, транзакционно).
 *
 * Модуль не импортирует expo-sqlite (runtime-зависимость изолирована в
 * connection.ts / runtime.ts), поэтому ядро тестируемо без нативного модуля.
 */
import {
  DatabaseAlreadyOpenError,
  DatabaseNotOpenError,
  DatabaseOpenFailedError,
  DatabaseKeyMismatchError,
  SqlCipherUnavailableError,
  TransactionBusyError,
  TransactionRollbackFailedError,
  codeOf,
} from './errors';
import type { SecureStoreKeyProvider } from './key-provider';
import type { Migration } from './migrations/runner';
import { MigrationRunner } from './migrations/runner';
import { SerialMutex } from './mutex';
import {
  applySqlCipherKey,
  probeDatabaseReadability,
  readCipherVersion,
} from './sqlcipher-guard';
import type { RawSqlExecutor, SQLiteBindParams, SQLiteRunResult } from './types';

/** Состояние жизненного цикла Database Layer. */
export type DatabaseState = 'closed' | 'opening' | 'open' | 'failed';

/** Снимок состояния для стартового экрана и диагностики (§6.7). */
export interface DatabaseLayerStatus {
  state: DatabaseState;
  /** Результат SQLCipher guard (`PRAGMA cipher_version`); null — guard не пройден. */
  sqlCipherVersion: string | null;
  /** Текущая версия схемы (`PRAGMA user_version`); null — БД не открыта. */
  userVersion: number | null;
  /** true, если ключ БД был сгенерирован при этой инициализации (первый запуск). */
  keyCreatedOnInitialize: boolean;
  /**
   * Последняя ошибка инициализации/операции.
   *
   * `message` — безопасная диагностика: код/категория через `codeOf`, без
   * произвольных текстов ошибок, которые могут содержать пользовательские
   * данные или SQL-параметры (§8).
   */
  lastError: { code: string; message: string } | null;
}

/**
 * Интерфейс scope-операций внутри активной транзакции.
 *
 * Операции намеренно обходят мьютекс: захват уже удерживается вызывающей
 * стороной, поэтому вложение транзакции через `db.transaction()` внутри
 * `fn` приведёт к ожиданию освобождения мьютекса и явной ошибке
 * `TransactionBusyError` по таймауту — а не к тихой вложенной транзакции.
 */
export interface TransactionScope {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, params?: SQLiteBindParams): Promise<SQLiteRunResult>;
  getFirstAsync<T>(sql: string, params?: SQLiteBindParams): Promise<T | null>;
  getAllAsync<T>(sql: string, params?: SQLiteBindParams): Promise<T[]>;
}

export interface DatabaseLayerOptions {
  /** Имя файла БД (expo-sqlite databaseName). */
  databaseName: string;
  /** Provider ключа (expo-secure-store + CSPRNG). */
  keyProvider: SecureStoreKeyProvider;
  /** Реестр миграций (непрерывная последовательность версий). */
  migrations: readonly Migration[];
  /**
   * Фабрика соединения: боевая реализация — openExpoSqliteDatabase;
   * в тестах — адаптер реального SQLite (node:sqlite) или scripted-адаптер.
   */
  createExecutor: (databaseName: string) => Promise<RawSqlExecutor>;
  /**
   * Время ожидания захвата мьютекса соединения, мс (для запросов и транзакций).
   * По умолчанию 10 000 мс; после таймаута — явная ошибка TRANSACTION_BUSY.
   */
  lockTimeoutMs?: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 10_000;

export class CoffeeCalendarDatabase {
  private readonly options: DatabaseLayerOptions;

  private readonly mutex = new SerialMutex();

  private executor: RawSqlExecutor | null = null;

  private state: DatabaseState = 'closed';

  private sqlCipherVersion: string | null = null;

  private userVersion: number | null = null;

  private keyCreatedOnInitialize = false;

  private lastError: { code: string; message: string } | null = null;

  constructor(options: DatabaseLayerOptions) {
    this.options = options;
  }

  /** Снимок текущего состояния (без побочных эффектов). */
  getStatus(): DatabaseLayerStatus {
    return {
      state: this.state,
      sqlCipherVersion: this.sqlCipherVersion,
      userVersion: this.userVersion,
      keyCreatedOnInitialize: this.keyCreatedOnInitialize,
      lastError: this.lastError,
    };
  }

  /**
   * Открывает и подготавливает соединение БД.
   *
   * Все шаги §6.3 выполняются в порядке fail-closed; при любой ошибке
   * соединение закрывается, состояние переходит в 'failed', в статус
   * сохраняется безопасная диагностика (§8: только код/категория через
   * codeOf, произвольные тексты ошибок не копируются), а исходное
   * исключение пробрасывается вызывающему коду без изменений.
   */
  async initialize(): Promise<DatabaseLayerStatus> {
    return this.mutex.acquire(async () => {
      if (this.state === 'open') {
        throw new DatabaseAlreadyOpenError();
      }
      this.state = 'opening';
      let executor: RawSqlExecutor | null = null;
      try {
        executor = await this.options.createExecutor(this.options.databaseName);
        const prepared = await this.openAndPrepare(executor);
        this.executor = executor;
        this.state = 'open';
        this.userVersion = prepared.userVersion;
        this.keyCreatedOnInitialize = prepared.keyCreated;
        this.lastError = null;
        return this.getStatus();
      } catch (error) {
        if (executor !== null) {
          await safeClose(executor);
        }
        this.executor = null;
        this.state = 'failed';
        // Безопасная диагностика (follow-up safe initialization): в статус
        // попадает только обобщённое сообщение с кодом/категорией (codeOf) —
        // произвольные .message/.name/String(error) ошибок createExecutor/
        // openAndPrepare могут содержать пользовательские данные и SQL-подобные
        // фрагменты и не копируются. Исходное исключение для вызывающего кода
        // выбрасывается без изменений (тип и объект не изменяются).
        const initializationCode = codeOf(error);
        this.lastError = {
          code: initializationCode,
          message: `Инициализация БД не выполнена; категория ошибки: ${initializationCode}`,
        };
        throw error;
      }
    });
  }

  /**
   * Последовательность подготовки соединения (§6.3).
   *
   * Побочный эффект: при успешном прохождении SQLCipher guard записывает
   * результат guard'а в this.sqlCipherVersion сразу — даже если один из
   * последующих шагов завершится ошибкой, стартовый экран сможет показать
   * результат проверки наличия SQLCipher.
   */
  private async openAndPrepare(
    executor: RawSqlExecutor,
  ): Promise<{ userVersion: number; keyCreated: boolean }> {
    // 1. SQLCipher guard — ДО установки ключа. PRAGMA key сам по себе не
    //    подтверждает шифрование; отсутствие SQLCipher запрещает открытие (§6.3).
    const cipherVersion = await readCipherVersion(executor);
    if (cipherVersion === null) {
      throw new SqlCipherUnavailableError();
    }
    this.sqlCipherVersion = cipherVersion;

    // 2. Probe-чтение до ключа: новая БД либо существующая зашифрованная БД.
    const preProbe = await probeDatabaseReadability(executor);
    if (preProbe === 'other-error') {
      throw new DatabaseOpenFailedError('чтение sqlite_master до установки ключа завершилось ошибкой');
    }

    // 3. Резолвинг ключа. Критический сценарий §6.5: существующая зашифрованная
    //    БД без ключа в SecureStore — ошибка DATABASE_KEY_MISSING, автогенерация
    //    запрещена, БД не перезаписывается и не пересоздаётся.
    const keyResolution = await this.options.keyProvider.ensureKey({
      databaseFileExistsEncrypted: preProbe === 'not-database',
    });

    // 4. Установка ключа ДО первого чтения данных (§6.3, п.6).
    await applySqlCipherKey(executor, keyResolution.key);

    // 5. Проверка ключа реальным чтением (§6.3, п.7).
    const postProbe = await probeDatabaseReadability(executor);
    if (postProbe === 'not-database') {
      throw new DatabaseKeyMismatchError('чтение вернуло "file is not a database"');
    }
    if (postProbe === 'other-error') {
      throw new DatabaseKeyMismatchError('проверочное чтение после установки ключа завершилось ошибкой');
    }

    // 6. Per-connection PRAGMA при каждом открытии соединения (§6.3, п.8-9).
    await executor.execAsync('PRAGMA foreign_keys = ON');
    await executor.execAsync('PRAGMA journal_mode = WAL');

    // 7. Миграции: последовательные, транзакционные, user_version в той же транзакции.
    const runner = new MigrationRunner(executor, this.options.migrations);
    const migrationResult = await runner.runAll();

    return { userVersion: migrationResult.userVersion, keyCreated: keyResolution.createdNow };
  }

  /**
   * Критическая транзакция (§6.4): BEGIN IMMEDIATE -> fn(scope) -> COMMIT,
   * при ошибке — ROLLBACK. Все операции fn выполняются на том же соединении
   * внутри одной транзакции; захват мьютекса гарантирует, что никакой другой
   * запрос приложения не попадёт в эту транзакцию и не выполнится параллельно.
   *
   * Повторный вызов db.transaction() внутри fn (вложенная транзакция)
   * приведёт к ожиданию освобождения мьютекса и явной ошибке TRANSACTION_BUSY
   * по таймауту — вложенные транзакции на одном соединении не допускаются.
   */
  async transaction<T>(fn: (scope: TransactionScope) => Promise<T>): Promise<T> {
    return this.mutex.acquire(
      async () => {
        const executor = this.requireOpenExecutor();
        await executor.execAsync('BEGIN IMMEDIATE');
        try {
          const result = await fn(this.createScope(executor));
          await executor.execAsync('COMMIT');
          return result;
        } catch (error) {
          await this.rollbackOrThrow(executor, error);
          throw error;
        }
      },
      {
        timeoutMs: this.lockTimeoutMs(),
        makeTimeoutError: () => new TransactionBusyError(this.lockTimeoutMs()),
      },
    );
  }

  /** Запрос на чтение: все строки результата (Repository Layer, §6.3 п.10-12). */
  async getAll<T>(sql: string, params?: SQLiteBindParams): Promise<T[]> {
    return this.withConnectionLock((executor) => executor.getAllAsync<T>(sql, params));
  }

  /** Запрос на чтение: первая строка или null. */
  async getFirst<T>(sql: string, params?: SQLiteBindParams): Promise<T | null> {
    return this.withConnectionLock((executor) => executor.getFirstAsync<T>(sql, params));
  }

  /** Запись с параметрами (INSERT/UPDATE/DELETE/DDL). */
  async run(sql: string, params?: SQLiteBindParams): Promise<SQLiteRunResult> {
    return this.withConnectionLock((executor) => executor.runAsync(sql, params));
  }

  /** Выполнение операторов без результата (служебные PRAGMA и т.п.). */
  async exec(sql: string): Promise<void> {
    return this.withConnectionLock((executor) => executor.execAsync(sql));
  }

  /**
   * Закрывает соединение. Повторный вызов идемпотентен.
   * Операции после close() завершаются ошибкой DATABASE_NOT_OPEN.
   */
  async close(): Promise<void> {
    await this.mutex.acquire(async () => {
      const executor = this.executor;
      this.executor = null;
      this.state = 'closed';
      this.userVersion = null;
      if (executor !== null) {
        await safeClose(executor);
      }
    });
  }

  /** Scope-операции внутри активной транзакции (обходят мьютекс — захват удерживается). */
  private createScope(executor: RawSqlExecutor): TransactionScope {
    return {
      execAsync: (sql: string) => executor.execAsync(sql),
      runAsync: (sql: string, params?: SQLiteBindParams) => executor.runAsync(sql, params),
      getFirstAsync: <T>(sql: string, params?: SQLiteBindParams) =>
        executor.getFirstAsync<T>(sql, params),
      getAllAsync: <T>(sql: string, params?: SQLiteBindParams) =>
        executor.getAllAsync<T>(sql, params),
    };
  }

  /** Обычная операция под захватом мьютекса (серIALIZация доступа к соединению). */
  private async withConnectionLock<T>(
    operation: (executor: RawSqlExecutor) => Promise<T>,
  ): Promise<T> {
    return this.mutex.acquire(
      async () => operation(this.requireOpenExecutor()),
      {
        timeoutMs: this.lockTimeoutMs(),
        makeTimeoutError: () => new TransactionBusyError(this.lockTimeoutMs()),
      },
    );
  }

  private requireOpenExecutor(): RawSqlExecutor {
    if (this.state !== 'open' || this.executor === null) {
      throw new DatabaseNotOpenError();
    }
    return this.executor;
  }

  /**
   * Пытается откатить активную транзакцию. Если ROLLBACK не удался,
   * соединение считается повреждённым (состояние транзакции неопределённо)
   * и выводится из эксплуатации:
   * 1. состояние переводится в 'failed', повреждённый executor отсоединяется —
   *    всё до освобождения мьютекса, поэтому операции, ожидающие в очереди,
   *    получат явную DATABASE_NOT_OPEN и не выполнят SQL на повреждённом
   *    соединении;
   * 2. причина фиксируется в lastError (безопасная диагностика, §6.7);
   * 3. соединение закрывается best-effort (safeClose не бросает);
   * 4. выбрасывается явная TransactionRollbackFailedError (§8: тихий
   *    «успех» недопустим); диагностика безопасна (§8): в сообщение и
   *    lastError попадают только коды известных инфраструктурных ошибок
   *    (codeOf) либо стабильная категория UNEXPECTED_ERROR — произвольные
   *    .message/.name/String(error) ошибок ROLLBACK и транзакции могут
   *    содержать пользовательские данные и SQL-параметры и не копируются.
   */
  private async rollbackOrThrow(executor: RawSqlExecutor, originalError: unknown): Promise<void> {
    try {
      await executor.execAsync('ROLLBACK');
    } catch (rollbackError) {
      const diagnostic =
        `ROLLBACK не выполнен; категория ошибки ROLLBACK: ${codeOf(rollbackError)}; `
        + `категория исходной ошибки: ${codeOf(originalError)}`;
      const failure = new TransactionRollbackFailedError(diagnostic);
      // Карантин повреждённого соединения: до освобождения мьютекса.
      this.executor = null;
      this.state = 'failed';
      this.lastError = { code: failure.code, message: failure.message };
      // Best-effort закрытие: ошибка закрытия не заменяет основную ошибку.
      await safeClose(executor);
      throw failure;
    }
  }

  private lockTimeoutMs(): number {
    return this.options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  }
}

/** Best-effort закрытие соединения при ошибке инициализации. */
async function safeClose(executor: RawSqlExecutor): Promise<void> {
  try {
    await executor.closeAsync();
  } catch {
    // Соединение уже не пригодно; исходная ошибка инициализации важнее.
  }
}