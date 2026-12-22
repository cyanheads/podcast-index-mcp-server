/**
 * @fileoverview The feed service as the tools share it, over its real worker thread, a fake
 * network, a clock set by hand and timers fired by hand. The test file mocks `node:worker_threads`
 * as `feed-workers.ts` says.
 * @module tests/helpers/feed-service
 */

import { inspect } from 'node:util';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { onTestFinished, vi } from 'vitest';
import type { FeedReference } from '@/services/feeds/feed-operations.js';
import {
  type FeedCall,
  type FeedService,
  getFeedService,
  initFeedService,
} from '@/services/feeds/feed-service.js';
import { createPublicFetch } from '@/services/public-fetch.js';
import { type FeedTimers, holdFeedTimers } from './feed-timers.js';
import { feedWorkers } from './feed-workers.js';
import { rss } from './feeds.js';
import { type PublisherHost, publisherHost } from './publisher-host.js';

/** Noon on 5 March 2024, UTC. */
const START_MS = 1_709_640_000_000;

export interface ServedFeeds {
  /** What the service takes for the time. */
  clock: { nowMs: number };
  host: PublisherHost;
  /** The same instance `getFeedService()` gives the tools. */
  service: FeedService;
  timers: FeedTimers;
}

/** Starts the shared service with an empty cache, until the test ends. Private addresses are not looked up. */
export function serveFeeds(): ServedFeeds {
  feedWorkers.reset();
  const clock = { nowMs: START_MS };
  const host = publisherHost();
  const timers = holdFeedTimers();
  initFeedService({
    fetch: createPublicFetch({ rejectPrivateIPs: false }),
    now: () => clock.nowMs,
  });
  const service = getFeedService();
  onTestFinished(async () => {
    await service.close();
    feedWorkers.reset();
  });
  return { clock, host, service, timers };
}

export type LogLevel = 'debug' | 'error' | 'info' | 'warning';

export interface LogRecord {
  level: LogLevel;
  message: string;
  /** Everything passed to the logger, written out in full: an error with its message, stack and cause. */
  text: string;
}

/** Records what is logged until the test ends, by the framework's own `fetch` too. None of it is written. */
export function recordLogs(): readonly LogRecord[] {
  const records: LogRecord[] = [];
  const everything = {
    breakLength: Number.POSITIVE_INFINITY,
    depth: Number.POSITIVE_INFINITY,
    maxArrayLength: Number.POSITIVE_INFINITY,
    maxStringLength: Number.POSITIVE_INFINITY,
  };
  for (const level of ['debug', 'error', 'info', 'warning'] as const) {
    const spy = vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
      records.push({ level, message: String(args[0]), text: inspect(args, everything) });
    });
    onTestFinished(() => spy.mockRestore());
  }
  return records;
}

/** A call whose caller stays until it is answered. */
export const staying = (): FeedCall => ({ signal: new AbortController().signal });

/** A feed as the catalog refers to it. */
export const show = (
  feedId: number,
  feedUrl: string,
  catalog: Pick<FeedReference, 'language' | 'title'> = {},
): FeedReference => ({ feedId, feedUrl, ...catalog });

/** A feed whose episodes have the IDs `<name>-1`, `<name>-2` and so on, a day apart, the newest first. */
export function feedXml(name: string, { episodes = 1, rest = '' } = {}): string {
  const items = Array.from({ length: episodes }, (_, index) => {
    const day = episodes - index;
    const date = new Date(Date.UTC(2024, 0, day)).toUTCString();
    return `<item><guid>${name}-${day}</guid><title>${name} ${day}</title><pubDate>${date}</pubDate></item>`;
  });
  return rss(`<title>${name}</title>${items.join('')}${rest}`);
}

/** Each feed's ID and status, and the number of its episodes when it was read. */
export async function readDetails(
  service: FeedService,
  feeds: readonly FeedReference[],
  call = staying(),
): Promise<[feedId: number, status: string, episodes?: number][]> {
  const results = await service.getDetails(feeds, call);
  return results.map((result) =>
    'episodesInFeed' in result
      ? [result.feedId, result.status, result.episodesInFeed]
      : [result.feedId, result.status],
  );
}

/**
 * Reads one feed, and returns a function that asks for it again. The copy answers that, so it takes
 * no request, and it comes after everything asked before it: there is one worker with one queue.
 */
export async function queueMarker({ host, service }: ServedFeeds): Promise<() => Promise<void>> {
  const feed = show(0, host.serve('https://marker.example/feed', feedXml('Marker')));
  const ask = async () => {
    await readDetails(service, [feed]);
  };
  await ask();
  return ask;
}
