/**
 * @fileoverview The feed service's worker thread as a test sees it: a real thread running the real
 * worker, which can be held as it receives a request, counted and killed. A test file asks for it with
 *
 * ```ts
 * vi.mock('node:worker_threads', async (original) =>
 *   (await import('../helpers/feed-workers.js')).withFeedWorkers(await original()),
 * );
 * ```
 *
 * or with `withCatalogAndFeedWorkers` when it reads the catalog too.
 * @module tests/helpers/feed-workers
 */

import type { FeedWorkerRequest } from '@/services/feeds/feed-worker.js';
import { catalogWorkers } from './catalog-workers.js';
import { HeldWorkers, withHeldWorkers } from './held-workers.js';

type Threads = typeof import('node:worker_threads');

/**
 * The one set of a test file. A worker is held at a request it has taken and not begun: a question
 * about a copy it may have (`ask`), a file with the questions on it (`load`), or a copy the
 * publisher called current (`renew`). `counted` is the number of files it was sent.
 */
export const feedWorkers = new HeldWorkers<FeedWorkerRequest['action']>({
  fixture: 'feed-worker.ts',
  module: '/services/feeds/feed-worker.ts',
  places: { ask: 1, load: 2, renew: 3 },
});

/** `node:worker_threads` with a `Worker` that starts the feed worker by way of the fixture. */
export function withFeedWorkers(threads: Threads): Threads {
  return withHeldWorkers(threads, feedWorkers);
}

/** The same for a test that needs the catalog's workers and the feed worker together. */
export function withCatalogAndFeedWorkers(threads: Threads): Threads {
  return withHeldWorkers(threads, catalogWorkers, feedWorkers);
}
