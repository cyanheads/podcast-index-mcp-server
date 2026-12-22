/**
 * @fileoverview The catalog's own worker, run from source on either runtime, which a test can
 * hold at a known place through shared memory: see `tests/helpers/catalog-workers.ts`.
 * @module tests/fixtures/catalog-worker
 */

/** Imported by URL: Node runs this file as it is, and would not find `held-thread.js`. */
const { count, pass, passOnMessage, runSource } = (await import(
  new URL('./held-thread.ts', import.meta.url).href
)) as typeof import('./held-thread.js');

passOnMessage(() => 'request');
await runSource('services/catalog/catalog-worker.ts');

/** From here on only a search reads the clock: loading the modules above does too. */
const readClock = Date.now;
Date.now = () => {
  count();
  pass('clock');
  return readClock();
};
