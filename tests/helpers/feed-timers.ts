/**
 * @fileoverview The timers of a read, fired by the test: ten seconds pass when it says so, however
 * slow the machine, and the pause before a second attempt takes no time.
 * @module tests/helpers/feed-timers
 */

import { onTestFinished } from 'vitest';

/** What bounds a request here, the same request in the framework, and one job of the worker. */
const LIMIT_MS = 10_000;
/** What a read waits before it tries again. */
const PAUSE_MS = 500;
/** Far longer than any test. */
const NEVER_MS = 2 ** 31 - 1;

export interface FeedTimers {
  /** Lets ten seconds pass for everything being timed right now. Returns how many timers that was. */
  passLimit(): number;
  /** Every pause before a second attempt so far, in milliseconds. */
  readonly pauses: readonly number[];
  /** How many limits are running. */
  readonly running: number;
}

/** Takes over these timers until the test ends. All others run as usual. */
export function holdFeedTimers(): FeedTimers {
  const pauses: number[] = [];
  const limits = new Map<unknown, () => void>();
  const { clearTimeout: originalClear, setTimeout: original } = globalThis;

  const set = (run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    if (ms === PAUSE_MS) {
      pauses.push(ms);
      return original(run, 0, ...args);
    }
    if (ms !== LIMIT_MS) return original(run, ms, ...args);
    /** A real timer, for its `ref()` and `unref()`. */
    const timer = original(() => {}, NEVER_MS).unref();
    limits.set(timer, () => run(...args));
    return timer;
  };
  const clear = (timer: Parameters<typeof clearTimeout>[0]) => {
    limits.delete(timer);
    originalClear(timer);
  };

  globalThis.setTimeout = Object.assign(set, original) as typeof setTimeout;
  globalThis.clearTimeout = clear as typeof clearTimeout;
  onTestFinished(() => {
    globalThis.setTimeout = original;
    globalThis.clearTimeout = originalClear;
    for (const timer of limits.keys()) originalClear(timer as NodeJS.Timeout);
  });

  return {
    passLimit() {
      const due = [...limits];
      for (const [timer, run] of due) {
        clear(timer as NodeJS.Timeout);
        run();
      }
      return due.length;
    },
    pauses,
    get running() {
      return limits.size;
    },
  };
}
