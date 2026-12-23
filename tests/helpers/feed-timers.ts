/**
 * @fileoverview The timers of a read, on a clock the test moves: ten seconds pass when it says so,
 * however slow the machine, and the pause before a second attempt takes no time.
 * @module tests/helpers/feed-timers
 */

import { onTestFinished } from 'vitest';

/** How long a host may be silent, and how long the worker may take for one job. */
const LIMIT_MS = 10_000;
/** What bounds a whole request, in the framework. */
const REQUEST_MS = 25_000;
/** What a read waits before it tries again. */
const PAUSE_MS = 500;
/** Far longer than any test. */
const NEVER_MS = 2 ** 31 - 1;

export interface FeedTimers {
  /** Moves the clock. Returns how many limits ended. */
  pass(ms: number): number;
  /** Lets ten seconds pass, which end every silence and every job of the worker. Returns how many limits ended. */
  passLimit(): number;
  /** Every pause before a second attempt so far, in milliseconds. */
  readonly pauses: readonly number[];
  /** How many limits are running. */
  readonly running: number;
}

/** Takes over these timers until the test ends. All others run as usual. */
export function holdFeedTimers(): FeedTimers {
  let nowMs = 0;
  const pauses: number[] = [];
  const limits = new Map<unknown, { endsMs: number; run: () => void }>();
  const { clearTimeout: originalClear, setTimeout: original } = globalThis;

  const set = (run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    if (ms === PAUSE_MS) {
      pauses.push(ms);
      return original(run, 0, ...args);
    }
    if (ms !== LIMIT_MS && ms !== REQUEST_MS) return original(run, ms, ...args);
    /** A real timer, for its `ref()` and `unref()`. */
    const timer = original(() => {}, NEVER_MS).unref();
    const limit = { endsMs: nowMs + ms, run: () => run(...args) };
    limits.set(timer, limit);
    timer.refresh = () => {
      limit.endsMs = nowMs + ms;
      return timer;
    };
    return timer;
  };
  const clear = (timer: Parameters<typeof clearTimeout>[0]) => {
    limits.delete(timer);
    originalClear(timer);
  };
  const pass = (ms: number) => {
    nowMs += ms;
    const due = [...limits].filter(([, { endsMs }]) => endsMs <= nowMs);
    for (const [timer, { run }] of due) {
      clear(timer as NodeJS.Timeout);
      run();
    }
    return due.length;
  };

  globalThis.setTimeout = Object.assign(set, original) as typeof setTimeout;
  globalThis.clearTimeout = clear as typeof clearTimeout;
  onTestFinished(() => {
    globalThis.setTimeout = original;
    globalThis.clearTimeout = originalClear;
    for (const timer of limits.keys()) originalClear(timer as NodeJS.Timeout);
  });

  return {
    pass,
    passLimit: () => pass(LIMIT_MS),
    pauses,
    get running() {
      return limits.size;
    },
  };
}
