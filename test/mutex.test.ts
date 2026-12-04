import { describe, expect, it } from 'vitest';
import { AsyncMutex } from '../src/util/mutex.ts';

describe('AsyncMutex', () => {
  it('serializes concurrent operations strictly', async () => {
    const mutex = new AsyncMutex();
    const order: number[] = [];
    let concurrentCount = 0;
    let maxConcurrency = 0;

    const runTask = async (id: number, delayMs: number) => {
      return mutex.runExclusive(async () => {
        concurrentCount++;
        if (concurrentCount > maxConcurrency) {
          maxConcurrency = concurrentCount;
        }
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        order.push(id);
        concurrentCount--;
      });
    };

    await Promise.all([
      runTask(1, 50),
      runTask(2, 20),
      runTask(3, 10),
    ]);

    expect(maxConcurrency).toBe(1);
    expect(order).toEqual([1, 2, 3]);
    expect(mutex.isLocked()).toBe(false);
  });
});
