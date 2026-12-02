/**
 * Promise-queue mutex ensuring sequential async execution per key (e.g., per guild).
 */
export class AsyncLock {
  private locked = false;
  private readonly waiters: Array<() => void> = [];

  isLocked(): boolean {
    return this.locked;
  }

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.locked) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    this.locked = true;
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) {
        next();
      } else {
        this.locked = false;
      }
    }
  }
}
