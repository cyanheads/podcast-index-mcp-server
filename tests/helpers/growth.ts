/**
 * @fileoverview Checks what a function costs, against the size of its input or another function.
 * @module tests/helpers/growth
 */

import { expect } from 'vitest';

/** How many short inputs hold as much as the long one. */
const PIECES = 128;

/**
 * How much more the long input may cost than the same text in short ones. Linear work costs
 * the same either way, plus a few times that for memory; quadratic work costs up to 128 times
 * as much.
 */
const LIMIT = 8;

const ATTEMPTS = 5;

/** CPU time in milliseconds, which leaves out the time spent waiting for a busy machine. */
function cpuMs(run: () => void): number {
  const before = process.cpuUsage();
  run();
  const { system, user } = process.cpuUsage(before);
  return (system + user) / 1_000;
}

/**
 * Fails when one long input costs far more than the same amount of short ones. The least of
 * several measurements counts, since anything else on the machine can only add to one.
 * @param make Builds the input from a number of repeats.
 * @param size Repeats in a short input. The long one has 128 times as many. Few are
 *   enough, and a test cannot be interrupted, so a slow algorithm should still finish.
 */
export function expectLinearCost<Input>(
  make: (size: number) => Input,
  run: (input: Input) => unknown,
  size: number,
): void {
  const short = make(size);
  const long = make(size * PIECES);
  const runShort = () => {
    for (let i = 0; i < PIECES; i++) run(short);
  };
  // Compiles the code under test, which would otherwise count as the cost of short inputs.
  runShort();

  let shortMs = Number.POSITIVE_INFINITY;
  let longMs = Number.POSITIVE_INFINITY;
  for (let i = 0; i < ATTEMPTS; i++) {
    shortMs = Math.min(shortMs, cpuMs(runShort));
    longMs = Math.min(
      longMs,
      cpuMs(() => run(long)),
    );
    if (longMs < shortMs * LIMIT) return;
    // Twice this far off is no accident, and each further attempt would be slow.
    if (i > 0 && longMs > shortMs * LIMIT * 4) break;
  }
  expect.fail(
    `One input ${PIECES} times as long cost ${longMs} ms, and ${PIECES} short ones ${shortMs} ms.`,
  );
}

/**
 * Fails when `run` costs more than `times` what `reference` does. The least of several
 * measurements counts, as above.
 */
export function expectCostWithin(times: number, run: () => void, reference: () => void): void {
  let runMs = Number.POSITIVE_INFINITY;
  let referenceMs = Number.POSITIVE_INFINITY;
  for (let i = 0; i < ATTEMPTS; i++) {
    referenceMs = Math.min(referenceMs, cpuMs(reference));
    runMs = Math.min(runMs, cpuMs(run));
    if (i > 0 && runMs < referenceMs * times) return;
  }
  expect.fail(`It cost ${runMs} ms, over ${times} times the ${referenceMs} ms to compare with.`);
}
