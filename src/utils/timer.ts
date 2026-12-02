/**
 * Maximum single setTimeout delay in JS/Bun (2^31 - 1 ms, ~24.85 days).
 * Delays beyond this overflow to 1ms if passed directly to setTimeout.
 */
export const MAX_TIMEOUT_MS = 2_147_483_647;

export type TimerHandle = ReturnType<typeof globalThis.setTimeout>;

export interface TimerClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export const defaultClock: TimerClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

export class AbortError extends Error {
  constructor(message = "The operation was aborted") {
    super(message);
    this.name = "AbortError";
  }
}

/**
 * Wait until `targetMs` (Unix epoch ms), chunking sleeps to avoid 32-bit setTimeout overflow.
 * Rejects with AbortError if `signal` aborts.
 */
export function waitUntil(
  targetMs: number,
  signal?: AbortSignal,
  clock: TimerClock = defaultClock,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new AbortError());
  }

  const initialRemaining = targetMs - clock.now();
  if (initialRemaining <= 0) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    let timer: TimerHandle | undefined;
    let settled = false;

    const cleanup = () => {
      if (timer !== undefined) {
        clock.clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new AbortError());
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    const scheduleNext = () => {
      if (settled) return;
      if (signal?.aborted) {
        onAbort();
        return;
      }

      const remaining = targetMs - clock.now();
      if (remaining <= 0) {
        settled = true;
        cleanup();
        resolve();
        return;
      }

      const chunk = Math.min(remaining, MAX_TIMEOUT_MS);
      timer = clock.setTimeout(() => {
        timer = undefined;
        scheduleNext();
      }, chunk);
    };

    scheduleNext();
  });
}

/**
 * Sleep for `ms` milliseconds, safely handling >24.8-day delays and AbortSignal.
 */
export function delay(
  ms: number,
  signal?: AbortSignal,
  clock: TimerClock = defaultClock,
): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) {
      return Promise.reject(new AbortError());
    }
    return Promise.resolve();
  }
  return waitUntil(clock.now() + ms, signal, clock);
}
