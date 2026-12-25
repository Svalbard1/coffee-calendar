/**
 * Мьютекс с очередью ожидания и опциональным таймаутом (Stage 4.1 §6.4).
 *
 * Назначение: программная сериализация доступа к единому соединению БД.
 * Все операции Database Layer (запросы и транзакции) проходят через один
 * экземпляр мьютекса, поэтому запрос из другого участка приложения не может
 * попасть в уже активную транзакцию и не может выполняться параллельно
 * с ней на одном соединении.
 *
 * Свойства:
 * - строгая FIFO-очередь: захваты выполняются в порядке постановки в очередь;
 * - один захват одновременно (единственное owning-состояние);
 * - `timeoutMs` ограничивает время ожидания в очереди: если захват не был
 *   получен за отведённое время, вызывающая сторона отклоняется явной ошибкой
 *   (защита от тихой deadlock-ситуации при ошибочном вложенном захвате);
 * - таймер очищается при извлечении из очереди или отклонении, утечек таймеров нет.
 */

interface QueueEntry {
  fn: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export interface MutexAcquireOptions {
  /** Максимальное время ожидания захвата в очереди, мс. Без лимита — undefined. */
  timeoutMs?: number;
  /** Фабрика ошибки таймаута (позволяет вызвать специфичный тип ошибки слоя). */
  makeTimeoutError?: () => Error;
}

export class SerialMutex {
  private locked = false;

  private readonly queue: QueueEntry[] = [];

  /**
   * Выполняет `fn` под захватом мьютекса.
   * `fn` гарантированно не выполняется параллельно с другим захватом того же мьютекса.
   */
  acquire<T>(fn: () => Promise<T>, options: MutexAcquireOptions = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const entry: QueueEntry = {
        fn,
        resolve: (value: unknown) => {
          resolve(value as T);
        },
        reject,
        timer: undefined,
      };

      const timeoutMs = options.timeoutMs;
      if (timeoutMs !== undefined && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          const index = this.queue.indexOf(entry);
          if (index !== -1) {
            // Всё ещё в очереди — можно безопасно отменить ожидание.
            this.queue.splice(index, 1);
            reject(
              options.makeTimeoutError !== undefined
                ? options.makeTimeoutError()
                : new Error('Mutex acquire timeout'),
            );
          }
          // Если entry уже извлечён из очереди и fn выполняется — отменить нельзя;
          // результат будет разрешён/отклонён по завершении fn.
        }, timeoutMs);
      }

      this.queue.push(entry);
      this.pump();
    });
  }

  /** Захват следующий entry из очереди, если мьютекс свободен. */
  private pump(): void {
    if (this.locked) {
      return;
    }
    const entry = this.queue.shift();
    if (entry === undefined) {
      return;
    }
    this.locked = true;
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    Promise.resolve()
      .then(entry.fn)
      .then(
        (value: unknown) => {
          entry.resolve(value);
          this.locked = false;
          this.pump();
        },
        (error: unknown) => {
          entry.reject(error);
          this.locked = false;
          this.pump();
        },
      );
  }

  /** true, если мьютекс удерживается (для диагностики и тестов). */
  get isLocked(): boolean {
    return this.locked;
  }

  /** Количество ожидающих захватов (для диагностики и тестов). */
  get pendingCount(): number {
    return this.queue.length;
  }
}