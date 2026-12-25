/**
 * Тесты SerialMutex — механизма сериализации доступа к соединению (Stage 4.1 §6.4).
 */
import { SerialMutex } from '../src/db/mutex';

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

describe('SerialMutex', () => {
  it('выполняет захваты строго по FIFO и не допускает параллелизма', async () => {
    const mutex = new SerialMutex();
    const order: string[] = [];

    const first = mutex.acquire(async () => {
      order.push('first:start');
      await delay(30);
      order.push('first:end');
      return 'A';
    });
    const second = mutex.acquire(async () => {
      order.push('second:start');
      order.push('second:end');
      return 'B';
    });
    const third = mutex.acquire(async () => {
      order.push('third:start');
      order.push('third:end');
      return 'C';
    });

    expect(await first).toBe('A');
    expect(await second).toBe('B');
    expect(await third).toBe('C');

    expect(order).toEqual([
      'first:start',
      'first:end',
      'second:start',
      'second:end',
      'third:start',
      'third:end',
    ]);
  });

  it('освобождает захват при ошибке и обрабатывает очередь дальше', async () => {
    const mutex = new SerialMutex();
    const order: string[] = [];

    const failing = mutex.acquire(async () => {
      order.push('failing:start');
      throw new Error('deliberate');
    });
    const next = mutex.acquire(async () => {
      order.push('next:start');
      return 'ok';
    });

    await expect(failing).rejects.toThrow('deliberate');
    expect(await next).toBe('ok');
    expect(order).toEqual(['failing:start', 'next:start']);
    expect(mutex.isLocked).toBe(false);
    expect(mutex.pendingCount).toBe(0);
  });

  it('отклоняет ожидающий захват по таймауту и не ломает очередь', async () => {
    const mutex = new SerialMutex();
    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const holder = mutex.acquire(async () => {
      await gate;
      return 'held';
    });

    await expect(
      mutex.acquire(async () => 'never-runs', {
        timeoutMs: 20,
        makeTimeoutError: () => new Error('acquire timeout'),
      }),
    ).rejects.toThrow('acquire timeout');

    // Отклонённый по таймауту вызов не остался в очереди.
    expect(mutex.pendingCount).toBe(0);

    releaseGate?.();
    expect(await holder).toBe('held');
    expect(mutex.isLocked).toBe(false);
  });

  it('отвечает на состояние захвата и очереди', async () => {
    const mutex = new SerialMutex();
    expect(mutex.isLocked).toBe(false);
    expect(mutex.pendingCount).toBe(0);

    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const holder = mutex.acquire(async () => {
      await gate;
    });
    // Даём мьютексу войти в захват.
    await delay(5);
    expect(mutex.isLocked).toBe(true);

    const waiter = mutex.acquire(async () => 'later');
    await delay(5);
    expect(mutex.pendingCount).toBe(1);

    releaseGate?.();
    await holder;
    expect(await waiter).toBe('later');
    expect(mutex.isLocked).toBe(false);
    expect(mutex.pendingCount).toBe(0);
  });
});