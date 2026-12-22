/**
 * @fileoverview The thread's half of `tests/helpers/held-workers.ts`: stands still where the test
 * says, through shared memory.
 * @module tests/fixtures/held-thread
 */

import { parentPort, workerData } from 'node:worker_threads';
import type { HeldThreadData } from '../helpers/held-workers.js';

const HOLD = 0;
const ARRIVALS = 1;
const COUNT = 2;
const { control, places } = workerData as HeldThreadData;
const cells = new Int32Array(control);

/** Adds one to what the test can read as `counted`. */
export function count(): void {
  Atomics.add(cells, COUNT, 1);
}

/** Stands still here for as long as the test holds workers at this place. */
export function pass(place: string): void {
  const number = places[place];
  if (number === undefined || Atomics.load(cells, HOLD) !== number) return;
  Atomics.add(cells, ARRIVALS, 1);
  Atomics.wait(cells, HOLD, number);
}

/** Passes a place before each message reaches the worker. */
export function passOnMessage(placeOf: (message: unknown) => string): void {
  if (!parentPort) throw new Error('This module runs only as a worker thread.');
  const port = parentPort;
  const listen = port.on.bind(port) as (event: string, listener: (value: unknown) => void) => void;
  port.on = ((event: string, listener: (value: unknown) => void) => {
    listen(event, (value) => {
      if (event === 'message') pass(placeOf(value));
      listener(value);
    });
    return port;
  }) as typeof port.on;
}
