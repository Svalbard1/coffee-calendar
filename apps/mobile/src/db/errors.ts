/**
 * Коды ошибок инфраструктурного слоя БД (Stage 4.1).
 *
 * Требования к сообщениям об ошибках (Stage 4.1 §8):
 * - никаких секретов: ключ БД, содержимое SecureStore, полные тексты SQL с параметрами;
 * - сообщение должно позволять диагностику без раскрытия данных пользователя.
 */

export type DatabaseInfrastructureErrorCode =
  /** SQLCipher отсутствует в собранном SQLite; открытие БД запрещено (fail-closed). */
  | 'SQLCIPHER_UNAVAILABLE'
  /** Файл БД существует (зашифрован), но ключ в SecureStore отсутствует. Автогенация запрещена. */
  | 'DATABASE_KEY_MISSING'
  /** Ключ не подошёл к существующей БД: первое проверочное чтение не удалось. */
  | 'DATABASE_KEY_MISMATCH'
  /** Сохранённые данные ключа повреждены или имеют неверный формат. */
  | 'DATABASE_KEY_CORRUPTED'
  /** CSPRNG-провайдер не подключён к runtime-сборке; генерация ключа невозможна. */
  | 'CSPRNG_NOT_CONFIGURED'
  /** CSPRNG-генератор не вернул корректный результат: сбой вызова или длина, отличная от 32 байт. */
  | 'CSPRNG_GENERATION_FAILED'
  /** Соединение удерживается другой транзакцией дольше дозволенного времени ожидания. */
  | 'TRANSACTION_BUSY'
  /** Операция запросена к закрытой или ещё не открытой БД. */
  | 'DATABASE_NOT_OPEN'
  /** initialize() вызван для уже открытой БД. */
  | 'DATABASE_ALREADY_OPEN'
  /** Миграция не применена: изменения откатаны в транзакции. */
  | 'MIGRATION_FAILED'
  /** Пропуск версий миграций запрещён: последовательность должна быть непрерывной. */
  | 'MIGRATION_VERSION_SKIP'
  /** Версия миграции из user_version не найдена в реестре. */
  | 'MIGRATION_UNKNOWN_VERSION'
  /** Открытие БД невозможно по внутренней ошибке (probe-чтение до ключа). */
  | 'DATABASE_OPEN_FAILED'
  /** ROLLBACK активной транзакции не выполнен: соединение считается повреждённым. */
  | 'TRANSACTION_ROLLBACK_FAILED';

/** Базовая ошибка инфраструктурного слоя БД. */
export class DatabaseInfrastructureError extends Error {
  readonly code: DatabaseInfrastructureErrorCode;

  constructor(code: DatabaseInfrastructureErrorCode, message: string) {
    super(message);
    this.name = 'DatabaseInfrastructureError';
    this.code = code;
  }
}

/**
 * SQLCipher guard: `PRAGMA cipher_version` не вернул значение до установки ключа.
 * Открытие БД прекращается; переход к работе с незашифрованной БД недопустим.
 */
export class SqlCipherUnavailableError extends DatabaseInfrastructureError {
  constructor() {
    super(
      'SQLCIPHER_UNAVAILABLE',
      'SQLCipher недоступен в собранном SQLite: открытие базы данных прекращено (fail-closed). '
        + 'Требуется Development Build с config plugin expo-sqlite (useSQLCipher: true). '
        + 'Работа с незашифрованной базой данных не допускается.',
    );
    this.name = 'SqlCipherUnavailableError';
  }
}

/**
 * Критический сценарий (Stage 4.1 §6.5): файл БД уже существует,
 * но ключ в SecureStore отсутствует.
 *
 * Открытие прекращается; БД не перезаписывается; новая БД поверх существующей не создаётся.
 * Ошибка предназначена для явной диагностики и последующего предложения Full Restore.
 */
export class DatabaseKeyMissingError extends DatabaseInfrastructureError {
  constructor() {
    super(
      'DATABASE_KEY_MISSING',
      'Файл базы данных существует, но ключ отсутствует в SecureStore. '
        + 'Открытие прекращено: существующая база не перезаписывается и новая база поверх неё не создаётся. '
        + 'Автоматическая генерация нового ключа запрещена. '
        + 'Состояние предназначено для явной диагностики и последующего предложения Full Restore.',
    );
    this.name = 'DatabaseKeyMissingError';
  }
}

/** Ключ не подошёл к существующей базе: проверочное чтение не удалось. */
export class DatabaseKeyMismatchError extends DatabaseInfrastructureError {
  constructor(detail?: string) {
    super(
      'DATABASE_KEY_MISMATCH',
      'Ключ базы данных не подошёл к существующей базе: первое проверочное чтение не удалось. '
        + 'Открытие прекращено, база не изменялась.'
        + (detail ? ` Детали: ${detail}` : ''),
    );
    this.name = 'DatabaseKeyMismatchError';
  }
}

/** Сохранённые в SecureStore данные ключа повреждены или имеют неверный формат. */
export class DatabaseKeyCorruptedError extends DatabaseInfrastructureError {
  constructor() {
    super(
      'DATABASE_KEY_CORRUPTED',
      'Сохранённые данные ключа базы в SecureStore повреждены или имеют неверный формат. '
        + 'Открытие прекращено; ключ не перезаписывался.',
    );
    this.name = 'DatabaseKeyCorruptedError';
  }
}

/**
 * CSPRNG-провайдер не подключён к runtime-сборке.
 *
 * Генерация 32-байтового ключа требует криптографически стойкого генератора.
 * `Math.random()` не используется и не будет использоваться.
 * Источник утверждён владельцем 2026-12-24 (expo-crypto ~58.0.9,
 * `Crypto.getRandomBytesAsync`; runtime-сборка src/db/runtime.ts) —
 * наличие этого состояния означает ошибку подключения, а не отсутствие решения.
 */
export class CsprngNotConfiguredError extends DatabaseInfrastructureError {
  constructor() {
    super(
      'CSPRNG_NOT_CONFIGURED',
      'CSPRNG-провайдер не подключён: генерация 32-байтового ключа базы невозможна. '
        + 'Использование Math.random() запрещено. '
        + 'Источник утверждён владельцем 2026-12-24 (expo-crypto getRandomBytesAsync): '
        + 'состояние указывает на ошибку подключения CSPRNG в runtime-сборке.',
    );
    this.name = 'CsprngNotConfiguredError';
  }
}

/**
 * Безопасная структурная причина сбоя генерации CSPRNG (§8).
 *
 * Не содержит произвольного текста ошибки генератора: при reject — только
 * факт сбоя вызова; при неверной длине — ожидаемая и фактическая длины
 * (числа). Это исключает пользовательские данные, SQL-подобные фрагменты и
 * ключевые материалы из диагностики ошибки.
 */
export type CsprngGenerationFailure =
  | { kind: 'generator-rejected' }
  | { kind: 'invalid-length'; expectedBytes: number; receivedBytes: number | null };

/**
 * Генерация ключа через CSPRNG не удалась: вызов генератора завершился
 * ошибкой (reject) либо вернул результат, отличный от ожидаемых 32 байт.
 *
 * Диагностика безопасна (§8): сообщение строится только из безопасной
 * структурной причины (факт сбоя либо ожидаемая/фактическая длина).
 * Произвольный текст ошибки генератора (.message/.name/String(error)) не
 * копируется и не передаётся как `cause`.
 *
 * Некорректный ключ НЕ сохраняется в SecureStore и не используется:
 * открытие базы данных прекращается явной ошибкой (§8: без заглушек
 * и без некорректных секретов).
 */
export class CsprngGenerationError extends DatabaseInfrastructureError {
  constructor(failure: CsprngGenerationFailure) {
    super(
      'CSPRNG_GENERATION_FAILED',
      'Генерация ключа базы данных через CSPRNG не удалась: '
        + `${describeCsprngGenerationFailure(failure)}. `
        + 'Некорректный ключ не сохранён; открытие базы данных прекращено.',
    );
    this.name = 'CsprngGenerationError';
  }
}

/** Безопасное структурное описание причины сбоя генерации CSPRNG. */
function describeCsprngGenerationFailure(failure: CsprngGenerationFailure): string {
  if (failure.kind === 'generator-rejected') {
    return 'вызов CSPRNG-генератора завершился ошибкой (текст ошибки генератора не копируется)';
  }
  if (failure.receivedBytes === null) {
    return `генератор вернул null/undefined вместо ожидаемых ${failure.expectedBytes} байт`;
  }
  return `генератор вернул ${failure.receivedBytes} байт вместо ожидаемых ${failure.expectedBytes} байт`;
}

/** Соединение занято другой транзакцией дольше отведённого времени ожидания. */
export class TransactionBusyError extends DatabaseInfrastructureError {
  constructor(timeoutMs: number) {
    super(
      'TRANSACTION_BUSY',
      `Другая операция удерживает соединение БД дольше отведённого ожидания (${timeoutMs} мс); `
        + 'операция отклонена во избежание неконтролируемого параллелизма.',
    );
    this.name = 'TransactionBusyError';
  }
}

/** Операция запросена к закрытой или ещё не открытой БД. */
export class DatabaseNotOpenError extends DatabaseInfrastructureError {
  constructor() {
    super(
      'DATABASE_NOT_OPEN',
      'База данных не открыта: операция недоступна до успешной инициализации Database Layer.',
    );
    this.name = 'DatabaseNotOpenError';
  }
}

/** initialize() вызван для уже открытой базы. */
export class DatabaseAlreadyOpenError extends DatabaseInfrastructureError {
  constructor() {
    super(
      'DATABASE_ALREADY_OPEN',
      'База данных уже открыта: повторная инициализация недоступна. '
        + 'Сначала выполните close().',
    );
    this.name = 'DatabaseAlreadyOpenError';
  }
}

/** Миграция не применена: изменения откатаны. */
export class MigrationFailedError extends DatabaseInfrastructureError {
  constructor(version: number, detail?: string) {
    super(
      'MIGRATION_FAILED',
      `Миграция v${version} не применена: транзакция откатана, user_version не изменён.`
        + (detail ? ` Детали: ${detail}` : ''),
    );
    this.name = 'MigrationFailedError';
  }
}

/** Пропуск версий миграций запрещён. */
export class MigrationVersionSkipError extends DatabaseInfrastructureError {
  constructor(fromVersion: number, toVersion: number) {
    super(
      'MIGRATION_VERSION_SKIP',
      `Пропуск версий миграций запрещён: текущая версия ${fromVersion}, `
        + 'следующая доступная миграция имеет другую версию. '
        + 'Последовательность миграций должна быть непрерывной.',
    );
    this.name = 'MigrationVersionSkipError';
  }
}

/** Версия из user_version не найдена в реестре миграций. */
export class MigrationUnknownVersionError extends DatabaseInfrastructureError {
  constructor(version: number) {
    super(
      'MIGRATION_UNKNOWN_VERSION',
      `Версия схемы БД (${version}) отсутствует в реестре миграций: `
        + 'база была создана приложением с другой схемой миграций. Открытие остановлено.',
    );
    this.name = 'MigrationUnknownVersionError';
  }
}

/** Открытие БД невозможно по внутренней ошибке до установки ключа. */
export class DatabaseOpenFailedError extends DatabaseInfrastructureError {
  constructor(detail: string) {
    super(
      'DATABASE_OPEN_FAILED',
      'Открытие базы данных невозможно: проверочное чтение до установки ключа '
        + `завершилось внутренней ошибкой. Детали: ${detail}`,
    );
    this.name = 'DatabaseOpenFailedError';
  }
}

/** ROLLBACK активной транзакции не выполнен. */
export class TransactionRollbackFailedError extends DatabaseInfrastructureError {
  constructor(detail: string) {
    super(
      'TRANSACTION_ROLLBACK_FAILED',
      `Откат транзакции не выполнен: соединение БД считается повреждённым. ${detail}`,
    );
    this.name = 'TransactionRollbackFailedError';
  }
}

/**
 * Проверка типа ошибки инфраструктурного слоя.
 * Используется вместо `instanceof` в местах, где возможно дублирование класса
 * (например, после сериализации/десериализации ошибок между контекстами).
 */
export function isDatabaseInfrastructureError(
  error: unknown,
): error is DatabaseInfrastructureError {
  return error instanceof DatabaseInfrastructureError;
}

/**
 * Извлечение кода ошибки инфраструктурного слоя для статусов и диагностики.
 * Для посторонних ошибок возвращается 'UNEXPECTED_ERROR'.
 */
export function codeOf(error: unknown): string {
  if (isDatabaseInfrastructureError(error)) {
    return error.code;
  }
  return 'UNEXPECTED_ERROR';
}

/** Извлечение текста ошибки для диагностики без раскрытия секретов. */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}