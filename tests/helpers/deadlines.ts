/**
 * @fileoverview Deadlines that pass when a test says so. `AbortSignal.timeout()` runs on a clock
 * that fake timers do not reach.
 * @module tests/helpers/deadlines
 */

import { vi } from 'vitest';

export interface Deadline {
  ms: number;
  /** Aborts the signal as the platform does. */
  pass(): void;
}

/** Fakes `AbortSignal.timeout()` until mocks are restored. Returns the deadlines set since, in order. */
export function fakeDeadlines(): Deadline[] {
  const deadlines: Deadline[] = [];
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    const pass = () => {
      controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    };
    deadlines.push({ ms, pass });
    return controller.signal;
  });
  return deadlines;
}
