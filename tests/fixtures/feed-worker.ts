/**
 * @fileoverview The feed service's own worker, run from source on either runtime, which a test can
 * hold as it receives a request: see `tests/helpers/feed-workers.ts`.
 * @module tests/fixtures/feed-worker
 */

import type { FeedWorkerRequest } from '@/services/feeds/feed-worker.js';

/** Imported by URL: Node runs this file as it is, and would not find `held-thread.js`. */
const { count, passOnMessage } = (await import(
  new URL('./held-thread.ts', import.meta.url).href
)) as typeof import('./held-thread.js');
const { importSource } = (await import(
  new URL('./source.ts', import.meta.url).href
)) as typeof import('./source.js');

passOnMessage((message) => {
  const { payload } = message as { payload: FeedWorkerRequest };
  if (payload.action === 'load') count();
  return payload.action;
});
await importSource('services/feeds/feed-worker.ts');
