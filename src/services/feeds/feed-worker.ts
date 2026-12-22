/**
 * @fileoverview The worker thread that parses publishers' files, keeps the results, and
 * answers questions about them. The serving thread fetches and never parses.
 * @module services/feeds/feed-worker
 */

import { type Checkpoint, serveWorker } from '@/services/worker-client.js';
import {
  type CachedAnswer,
  FeedIndex,
  type FileQuestion,
  type LoadRequest,
  type LoadResult,
  type PublisherFile,
  type RenewRequest,
} from './feed-index.js';

/** A request for the worker. */
export type FeedWorkerRequest =
  | { action: 'ask'; file: PublisherFile; question: FileQuestion; sinceMs: number }
  | ({ action: 'load' } & LoadRequest)
  | ({ action: 'renew' } & RenewRequest);

const index = new FeedIndex();

function handle(
  request: FeedWorkerRequest,
  checkpoint: Checkpoint,
): CachedAnswer | LoadResult | undefined {
  switch (request.action) {
    case 'ask':
      return index.ask(request.file, request.question, request.sinceMs, checkpoint);
    case 'load':
      return index.load(request, checkpoint);
    case 'renew':
      return index.renew(request, checkpoint);
  }
}

serveWorker({ handle: (payload, checkpoint) => handle(payload as FeedWorkerRequest, checkpoint) });
