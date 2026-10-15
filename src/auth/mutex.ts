/**
 * Asynchronous mutex lock to strictly serialize token refresh requests
 * and prevent concurrent token rotation leading to token reuse invalidation.
 */
export class AsyncMutex {
  private locked = false;
  private readonly waitingQueue: Array<() => void> = [];

  async acquire(): Promise<() => void> {
    if (!this.locked) {
      this.locked = true;
      return () => this.release();
    }
    return new Promise((resolve) => {
      this.waitingQueue.push(() => {
        resolve(() => this.release());
      });
    });
  }

  private release(): void {
    const next = this.waitingQueue.shift();
    if (next) {
      next();
    } else {
      this.locked = false;
    }
  }

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  isLocked(): boolean {
    return this.locked;
  }
}
