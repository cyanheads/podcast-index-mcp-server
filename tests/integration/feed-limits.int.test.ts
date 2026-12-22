/**
 * @fileoverview How many requests to publishers go at once: five for a call and ten for the
 * process, two and four of them to one host, each until its body has been parsed, and none lost
 * when a read fails. Over the service's real worker thread and a fake network.
 * @module tests/integration/feed-limits.int.test
 */

import { describe, expect, it, vi } from 'vitest';
import type { FeedReference } from '@/services/feeds/feed-operations.js';
import {
  feedXml,
  queueMarker,
  readDetails,
  type ServedFeeds,
  serveFeeds,
  show,
} from '../helpers/feed-service.js';
import { feedWorkers } from '../helpers/feed-workers.js';
import { NO_CONNECTION, type PublisherHost } from '../helpers/publisher-host.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/feed-workers.js')).withFeedWorkers(await original()),
);

let lastId = 0;

/** This many feeds that read well: all on one host, or each on its own. */
function feedsOn(host: PublisherHost, count: number, hostname?: string): FeedReference[] {
  return Array.from({ length: count }, () => {
    const id = ++lastId;
    const url = `https://${hostname ?? `host${id}.example`}/${id}`;
    return show(id, host.serve(url, feedXml(`Show ${id}`)));
  });
}

const statusesOf = (details: [number, string, number?][]) => details.map(([, status]) => status);
const oks = (count: number) => Array(count).fill('ok');

/** Holds every request and starts these calls. `going` is how many requests came once no further one can. */
async function start(feeds: ServedFeeds, calls: FeedReference[][], expected: number) {
  const { host, service } = feeds;
  const allAsked = await queueMarker(feeds);
  const before = host.count;
  host.hold();
  const readings = calls.map((call) => readDetails(service, call));
  await host.arrived(before + expected);
  await allAsked();
  return { going: host.count - before, readings };
}

describe('one call', () => {
  it('has five requests going at most, and reads the rest as those end', async () => {
    const feeds = serveFeeds();
    const { host } = feeds;
    const { going, readings } = await start(feeds, [feedsOn(host, 12)], 5);
    expect(going).toBe(5);
    expect(host.active()).toBe(5);
    host.release();
    expect(statusesOf((await readings[0]) ?? [])).toEqual(oks(12));
    expect(host.peak()).toBe(5);
    expect(host.active()).toBe(0);
  });

  it('has two to one host at most, which hold up no other host', async () => {
    const feeds = serveFeeds();
    const { host } = feeds;
    const call = [...feedsOn(host, 4, 'busy.example'), ...feedsOn(host, 2)];
    const { going, readings } = await start(feeds, [call], 4);
    expect(going).toBe(4);
    expect(host.active('busy.example')).toBe(2);
    host.release();
    expect(statusesOf((await readings[0]) ?? [])).toEqual(oks(6));
    expect(host.peak('busy.example')).toBe(2);
  });
});

describe('the process', () => {
  it('has ten requests going at most, over all calls', async () => {
    const feeds = serveFeeds();
    const { host } = feeds;
    const calls = [feedsOn(host, 5), feedsOn(host, 5), feedsOn(host, 5)];
    const { going, readings } = await start(feeds, calls, 10);
    expect(going).toBe(10);
    host.release();
    expect((await Promise.all(readings)).map(statusesOf)).toEqual([oks(5), oks(5), oks(5)]);
    expect(host.peak()).toBe(10);
  });

  it('has four to one host at most, over all calls', async () => {
    const feeds = serveFeeds();
    const { host } = feeds;
    const calls = Array.from({ length: 3 }, () => feedsOn(host, 2, 'busy.example'));
    const { going, readings } = await start(feeds, calls, 4);
    expect(going).toBe(4);
    host.release();
    expect((await Promise.all(readings)).map(statusesOf)).toEqual([oks(2), oks(2), oks(2)]);
    expect(host.peak('busy.example')).toBe(4);
  });
});

describe('a feed that waits its turn in a busy call', () => {
  it('goes at once when another call wants it too, and serves both', async () => {
    const feeds = serveFeeds();
    const { host, service } = feeds;
    const call = feedsOn(host, 3, 'busy.example');
    const wanted = call[2] as FeedReference;
    const { readings } = await start(feeds, [call], 2);
    expect(host.requests(wanted.feedUrl)).toHaveLength(0);
    const other = readDetails(service, [wanted]);
    await host.arrived(1, wanted.feedUrl);
    host.release();
    await expect(other).resolves.toEqual([[wanted.feedId, 'ok', 1]]);
    expect(statusesOf((await readings[0]) ?? [])).toEqual(oks(3));
    expect(host.requests(wanted.feedUrl)).toHaveLength(1);
  });
});

describe('a slot', () => {
  it('is held until the worker has parsed the body', async () => {
    const { host, service } = serveFeeds();
    const call = feedsOn(host, 3, 'busy.example');
    feedWorkers.hold('load');
    const reading = readDetails(service, call);
    await host.arrived(2);
    await feedWorkers.held();
    // Both bodies are here, and neither is parsed.
    await host.idle();
    expect(host.count).toBe(2);
    feedWorkers.release();
    expect(statusesOf(await reading)).toEqual(oks(3));
    expect(host.count).toBe(3);
  });

  it('comes back however a read ends', async () => {
    const feeds = serveFeeds();
    const { host, service, timers } = feeds;
    const url = (path: string) => `https://busy.example/${path}`;
    const failing = async (path: string, ...replies: Parameters<PublisherHost['serve']>[1][]) => {
      const [first, ...rest] = replies;
      if (first === undefined) throw new Error('No reply');
      return readDetails(service, [show(1, host.serve(url(path), first, ...rest))]);
    };
    const seen = [
      await failing('refused', NO_CONNECTION),
      await failing('gone', { status: 404 }),
      await failing('down', { status: 503 }),
      await failing('cut', feedXml('Cut').slice(0, -10)),
      await failing('lost', { body: '<rss>', ending: 'lost' }),
      await failing('page', '<html></html>'),
      await failing('long', { body: '<rss>', headers: { 'content-length': '50000001' } }),
      await readDetails(service, [show(1, 'not an address')]),
    ].map((details) => details[0]?.[1]);
    expect(seen).toEqual([
      'unreachable',
      'unreachable',
      'unreachable',
      'truncated',
      'unreachable',
      'not_a_feed',
      'too_large',
      'unreachable',
    ]);

    // One that takes too long, one that takes the worker with it, and callers who leave: with two
    // requests going, and with one still waiting its turn.
    const slow = host.serve(url('slow'), feedXml('Slow'));
    host.hold(slow);
    const late = readDetails(service, [show(2, slow)]);
    await host.arrived(1, slow);
    timers.passLimit();
    await expect(late).resolves.toEqual([[2, 'unreachable']]);

    feedWorkers.hold('load');
    const deadly = readDetails(service, [show(3, host.serve(url('deadly'), feedXml('Deadly')))]);
    await feedWorkers.held();
    await feedWorkers.kill();
    feedWorkers.release();
    await expect(deadly).resolves.toEqual([[3, 'too_large']]);

    const before = host.count;
    host.hold();
    const leaving = new AbortController();
    const abandoned = readDetails(service, feedsOn(host, 3, 'busy.example'), leaving);
    await host.arrived(before + 2);
    leaving.abort(new Error('Left.'));
    await expect(abandoned).rejects.toThrow('Left.');
    host.release();

    // All ten are there again, and all four of that host.
    const calls = [
      [...feedsOn(host, 2, 'busy.example'), ...feedsOn(host, 3)],
      [...feedsOn(host, 2, 'busy.example'), ...feedsOn(host, 3)],
      feedsOn(host, 1),
    ];
    const { going, readings } = await start(feeds, calls, 10);
    expect(going).toBe(10);
    expect(host.active('busy.example')).toBe(4);
    host.release();
    expect((await Promise.all(readings)).map(statusesOf)).toEqual([oks(5), oks(5), oks(1)]);
  });
});
