/**
 * @fileoverview The catalog's worker threads as a test sees them: real threads running the real
 * worker, which can be held at a known place, counted and killed. A test file asks for them with
 *
 * ```ts
 * vi.mock('node:worker_threads', async (original) =>
 *   (await import('../../helpers/catalog-workers.js')).withCatalogWorkers(await original()),
 * );
 * ```
 * @module tests/helpers/catalog-workers
 */

import { HeldWorkers, withHeldWorkers } from './held-workers.js';

/** Where a worker can be held: on receiving a request, or between two counts of a search that found nothing. */
export type HoldPlace = 'clock' | 'request';

class CatalogWorkers extends HeldWorkers<HoldPlace> {
  constructor() {
    super({
      fixture: 'catalog-worker.ts',
      module: '/services/catalog/catalog-worker.ts',
      places: { request: 1, clock: 2 },
    });
  }

  /** How often the workers have read the clock, which a search does before each count that explains a zero. */
  get clockReadings(): number {
    return this.counted;
  }
}

/** The one set of a test file. */
export const catalogWorkers = new CatalogWorkers();

/** `node:worker_threads` with a `Worker` that starts the catalog's worker by way of the fixture. */
export function withCatalogWorkers(
  threads: typeof import('node:worker_threads'),
): typeof import('node:worker_threads') {
  return withHeldWorkers(threads, catalogWorkers);
}
