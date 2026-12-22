/**
 * @fileoverview When a publisher is asked, and when a copy answers instead: fresh, renewed, stale,
 * evicted, or on its way for several callers at once. Over the service's real worker thread and a
 * fake network.
 * @module tests/integration/feed-copies.int.test
 */

import { describe, expect, it, vi } from 'vitest';
import type { FeedReference } from '@/services/feeds/feed-operations.js';
import type { FeedService } from '@/services/feeds/feed-service.js';
import {
  feedXml,
  queueMarker,
  readDetails,
  serveFeeds,
  show,
  staying,
} from '../helpers/feed-service.js';
import { feedWorkers } from '../helpers/feed-workers.js';
import { NO_CONNECTION, notModified } from '../helpers/publisher-host.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/feed-workers.js')).withFeedWorkers(await original()),
);

const URL_A = 'https://a.example/feed';
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** The status of one feed, when it was read, and how many episodes it has. */
async function copyOf(service: FeedService, feed: FeedReference, call = staying()) {
  const { feeds } = await service.listEpisodes(
    { feeds: [feed], limit: 1, offset: 0, order: 'newest' },
    call,
  );
  const [report] = feeds;
  if (!report) throw new Error('No report');
  return 'readAtMs' in report
    ? { episodes: report.episodesInFeed, readAtMs: report.readAtMs, status: report.status }
    : { status: report.status };
}

/** The version a request says it has. */
const versionOf = (request: Request | undefined) => ({
  etag: request?.headers.get('if-none-match'),
  modified: request?.headers.get('if-modified-since'),
});

describe('a copy of a feed', () => {
  it('answers for 15 minutes, then only once the publisher says it is current', async () => {
    const { clock, host, service } = serveFeeds();
    const modified = 'Tue, 05 Mar 2024 10:00:00 GMT';
    host.serve(
      URL_A,
      { body: feedXml('A', { episodes: 3 }), headers: { etag: '"1"', 'last-modified': modified } },
      notModified('"2"'),
    );
    const feed = show(1, URL_A);
    const readAtMs = clock.nowMs;
    await expect(copyOf(service, feed)).resolves.toEqual({ episodes: 3, readAtMs, status: 'ok' });

    clock.nowMs = readAtMs + 15 * MINUTE_MS;
    await expect(copyOf(service, feed)).resolves.toEqual({ episodes: 3, readAtMs, status: 'ok' });
    expect(host.count).toBe(1);

    clock.nowMs++;
    const renewed = { episodes: 3, readAtMs: clock.nowMs, status: 'ok' };
    await expect(copyOf(service, feed)).resolves.toEqual(renewed);
    clock.nowMs += 15 * MINUTE_MS;
    await expect(copyOf(service, feed)).resolves.toEqual(renewed);
    clock.nowMs++;
    await copyOf(service, feed);

    // The 304 brought a new version of the one validator, and the other stays.
    expect(host.requests(URL_A).map(versionOf)).toEqual([
      { etag: null, modified: null },
      { etag: '"1"', modified },
      { etag: '"2"', modified },
    ]);
  });

  it('is replaced when the publisher has a newer version', async () => {
    const { clock, host, service } = serveFeeds();
    const old = {
      body: feedXml('A'),
      headers: { 'last-modified': 'Mon, 04 Mar 2024 10:00:00 GMT' },
    };
    host.serve(URL_A, old, feedXml('A', { episodes: 2 }));
    await copyOf(service, show(1, URL_A));
    clock.nowMs += HOUR_MS;
    await expect(copyOf(service, show(1, URL_A))).resolves.toEqual({
      episodes: 2,
      readAtMs: clock.nowMs,
      status: 'ok',
    });
    expect(versionOf(host.requests(URL_A)[1])).toEqual({
      etag: null,
      modified: 'Mon, 04 Mar 2024 10:00:00 GMT',
    });
  });

  it.each([
    ['cannot be reached', NO_CONNECTION, 'unreachable'],
    ['has the feed no more', { body: 'Gone.', status: 410 }, 'unreachable'],
    ['sends a page instead', '<!doctype html><title>Closed</title>', 'not_a_feed'],
    ['sends a feed that is cut off', feedXml('A').slice(0, -10), 'truncated'],
    ['confirms a version nobody named', notModified('"1"'), 'unreachable'],
  ])('stands in for a day, marked stale, when the publisher %s', async (_what, failure, reason) => {
    const { clock, host, service } = serveFeeds();
    host.serve(URL_A, feedXml('A', { episodes: 3 }), failure);
    const readAtMs = clock.nowMs;
    await copyOf(service, show(1, URL_A));

    clock.nowMs = readAtMs + 24 * HOUR_MS;
    await expect(copyOf(service, show(1, URL_A))).resolves.toEqual({
      episodes: 3,
      readAtMs,
      status: 'stale',
    });
    clock.nowMs++;
    await expect(copyOf(service, show(1, URL_A))).resolves.toEqual({ status: reason });

    // The publisher is asked again by the next call, and its answer counts at once.
    host.serve(URL_A, feedXml('A', { episodes: 4 }));
    await expect(copyOf(service, show(1, URL_A))).resolves.toEqual({
      episodes: 4,
      readAtMs: clock.nowMs,
      status: 'ok',
    });
  });
});

describe('space for copies', () => {
  /**
   * 2.8 million characters. A character outside Latin-1 makes a document count two bytes for each,
   * so 25 of these take 140 MB of the 128 there are.
   */
  const large = (name: string) => feedXml(name, { rest: `<!-- 蜂${' '.repeat(2_800_000)} -->` });
  const largeFeeds = Array.from({ length: 25 }, (_, index) =>
    show(index + 1, `https://host${index}.example/large`),
  );

  it('need not hold all the feeds of a call', async () => {
    const { host, service } = serveFeeds();
    for (const { feedId, feedUrl } of largeFeeds) host.serve(feedUrl, large(`show${feedId}`));
    const listing = await service.listEpisodes(
      { feeds: largeFeeds, limit: 100, offset: 0, order: 'newest' },
      staying(),
    );
    expect(listing.feeds.map(({ status }) => status)).toEqual(Array(25).fill('ok'));
    expect(listing.episodes.map(({ id }) => id)).toEqual(
      largeFeeds.map(({ feedId }) => `show${feedId}-1`),
    );
    expect(host.count).toBe(25);

    // They were indeed too large: some have to be read again.
    await readDetails(service, largeFeeds);
    expect(host.count).toBeGreaterThan(25);
  });

  it('may run out while the publisher confirms a version, and then the feed is read whole', async () => {
    const { clock, host, service } = serveFeeds();
    const version = { body: feedXml('A', { episodes: 3 }), headers: { etag: '"1"' } };
    host.serve(URL_A, version, notModified('"1"'), version);
    await copyOf(service, show(99, URL_A));
    clock.nowMs += HOUR_MS;

    host.hold(URL_A);
    const reading = copyOf(service, show(99, URL_A));
    await host.arrived(2, URL_A);
    for (const { feedId, feedUrl } of largeFeeds) host.serve(feedUrl, large(`show${feedId}`));
    await readDetails(service, largeFeeds);
    host.release(URL_A);

    await expect(reading).resolves.toEqual({ episodes: 3, readAtMs: clock.nowMs, status: 'ok' });
    expect(host.requests(URL_A).map((request) => versionOf(request).etag)).toEqual([
      null,
      '"1"',
      null,
    ]);
  });
});

describe('callers who want one feed at the same time', () => {
  /** What each of these pages of one episode holds. */
  const page = (service: FeedService, offset: number, call = staying()) =>
    service
      .listEpisodes({ feeds: [show(1, URL_A)], limit: 1, offset, order: 'newest' }, call)
      .then(({ episodes }) => episodes.map(({ id }) => id));

  it('share one request, and one who leaves takes nothing from the others', async () => {
    const feeds = serveFeeds();
    const { host, service } = feeds;
    const allAsked = await queueMarker(feeds);
    host.serve(URL_A, feedXml('A', { episodes: 3 }));
    host.hold(URL_A);
    const leaving = new AbortController();
    const first = page(service, 0, leaving);
    const others = [page(service, 1), page(service, 2)];
    await host.arrived(1, URL_A);
    await allAsked();

    const reason = new Error('The first caller left.');
    leaving.abort(reason);
    await expect(first).rejects.toBe(reason);
    expect(host.requests(URL_A)[0]?.signal.aborted).toBe(false);
    host.release(URL_A);
    await expect(Promise.all(others)).resolves.toEqual([['A-2'], ['A-1']]);
    expect(host.requests(URL_A)).toHaveLength(1);
  });

  it('end the request when the last of them leaves, and the next one starts afresh', async () => {
    const feeds = serveFeeds();
    const { host, service } = feeds;
    const allAsked = await queueMarker(feeds);
    host.serve(URL_A, feedXml('A'));
    host.hold(URL_A);
    const callers = [new AbortController(), new AbortController()];
    const calls = callers.map((caller) => page(service, 0, caller));
    await host.arrived(1, URL_A);
    await allAsked();
    for (const [index, caller] of callers.entries()) {
      expect(host.requests(URL_A)[0]?.signal.aborted).toBe(false);
      const reason = new Error(`Caller ${index} left.`);
      caller.abort(reason);
      await expect(calls[index]).rejects.toBe(reason);
    }
    expect(host.requests(URL_A)[0]?.signal.aborted).toBe(true);
    expect(host.active()).toBe(0);

    host.release(URL_A);
    await expect(page(service, 0)).resolves.toEqual(['A-1']);
    expect(host.requests(URL_A)).toHaveLength(2);
  });

  it('get their own answers when one leaves while the worker has the feed', async () => {
    const feeds = serveFeeds();
    const { host, service } = feeds;
    const allAsked = await queueMarker(feeds);
    host.serve(URL_A, feedXml('A', { episodes: 3 }));
    host.hold(URL_A);
    const leaving = new AbortController();
    const calls = [page(service, 0), page(service, 1, leaving), page(service, 2)];
    await host.arrived(1, URL_A);
    await allAsked();
    feedWorkers.hold('load');
    host.release(URL_A);
    await feedWorkers.held();
    leaving.abort(new Error('Left.'));
    feedWorkers.release();
    await expect(Promise.allSettled(calls)).resolves.toMatchObject([
      { status: 'fulfilled', value: ['A-3'] },
      { status: 'rejected', reason: { message: 'Left.' } },
      { status: 'fulfilled', value: ['A-1'] },
    ]);
    expect(host.requests(URL_A)).toHaveLength(1);
  });

  it('are served by the copy when they come after the feed went to the worker', async () => {
    const { host, service } = serveFeeds();
    host.serve(URL_A, feedXml('A', { episodes: 2 }));
    host.hold(URL_A);
    const first = page(service, 0);
    await host.arrived(1);
    // The second caller's question is taken before the feed is, and answered after it was sent.
    feedWorkers.hold('ask');
    const second = page(service, 1);
    await feedWorkers.held();
    host.release(URL_A);
    await host.idle();
    feedWorkers.release();
    await expect(Promise.all([first, second])).resolves.toEqual([['A-2'], ['A-1']]);
    expect(host.count).toBe(1);
  });
});

describe('a caller who has already left', () => {
  it('starts no request', async () => {
    const { host, service } = serveFeeds();
    host.serve(URL_A, feedXml('A'));
    const reason = new Error('Never mind.');
    const call = { signal: AbortSignal.abort(reason) };
    await expect(service.getDetails([show(1, URL_A)], call)).rejects.toBe(reason);
    expect(host.count).toBe(0);
  });
});

describe('closing', () => {
  it('ends what is being read, and refuses more', async () => {
    const { host, service } = serveFeeds();
    host.serve(URL_A, feedXml('A'));
    host.hold(URL_A);
    const reading = service.getDetails([show(1, URL_A)], staying());
    const settled = expect(reading).rejects.toThrow('The server is shutting down.');
    await host.arrived(1);
    await service.close();
    await settled;
    expect(host.requests(URL_A)[0]?.signal.aborted).toBe(true);
    await expect(service.getDetails([show(1, URL_A)], staying())).rejects.toThrow(
      'The worker client is closed.',
    );
    expect(host.count).toBe(1);
  });
});
