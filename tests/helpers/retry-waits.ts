/**
 * @fileoverview Lets a retried request be tried again at once.
 * @module tests/helpers/retry-waits
 */

import { onTestFinished } from 'vitest';

/** The framework's retries wait between these. The timers of a request itself run for a minute or more. */
const SHORTEST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 30_000;

/**
 * For the rest of the test, ends every wait between two attempts as soon as it begins.
 * @returns The waits asked for so far, in milliseconds.
 */
export function skipRetryWaits(): readonly number[] {
  const waits: number[] = [];
  const { setTimeout: original } = globalThis;
  const replacement = (run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const isWait = ms >= SHORTEST_WAIT_MS && ms <= LONGEST_WAIT_MS;
    if (isWait) waits.push(ms);
    return original(run, isWait ? 0 : ms, ...args);
  };
  globalThis.setTimeout = Object.assign(replacement, original) as typeof setTimeout;
  onTestFinished(() => {
    globalThis.setTimeout = original;
  });
  return waits;
}
