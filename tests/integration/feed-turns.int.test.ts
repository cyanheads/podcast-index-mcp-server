/**
 * @fileoverview Calls that share the one feed worker: each waits for the file the worker has, and
 * not for the later files of another call. Over the service's real worker thread and a fake network.
 * @module tests/integration/feed-turns.int.test
 */

import { expect, it, vi } from 'vitest';
import type { FeedReference } from '@/services/feeds/feed-operations.js';
import {
  feedXml,
  readDetails,
  type ServedFeeds,
  serveFeeds,
  show,
  staying,
} from '../helpers/feed-service.js';
import { feedWorkers } from '../helpers/feed-workers.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/feed-workers.js')).withFeedWorkers(await original()),
);

let lastId = 0;

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

/** A feed on a host of its own. */
const feedOf = ({ host }: ServedFeeds, name: string): FeedReference =>
  show(++lastId, host.serve(`https://${name}.example/feed`, feedXml(name)));

/** A feed that has been read. */
async function copyOf(feeds: ServedFeeds): Promise<FeedReference> {
  const feed = feedOf(feeds, 'copy');
  await readDetails(feeds.service, [feed]);
  return feed;
}

/** Starts these calls. The files of all have come, in this order, and the worker is held at the first. */
async function startCalls(served: ServedFeeds, ...calls: FeedReference[][]) {
  const { host, service } = served;
  const urls = calls.flat().map(({ feedUrl }) => feedUrl);
  for (const url of urls) host.hold(url);
  const before = host.count;
  const readings = calls.map((feeds) => readDetails(service, feeds));
  await host.arrived(before + urls.length);
  feedWorkers.hold('load');
  for (const url of urls) {
    const active = host.active();
    host.release(url);
    while (host.active() === active) await nextTurn();
    await nextTurn();
  }
  await feedWorkers.held();
  return readings;
}

/** Lets the worker go on with the file it is held at, and holds it at the next. */
function passOne(): void {
  feedWorkers.release();
  feedWorkers.hold('load');
}

/** Lets it go on with that file. What comes first: this answer, or the next file? */
function passOneFor(answer: Promise<unknown>): Promise<string> {
  passOne();
  return Promise.race([
    answer.then(() => 'the answer'),
    feedWorkers.held().then(() => 'the next file'),
  ]);
}

const statusesOf = (details: [number, string, number?][]) => details.map(([, status]) => status);

it('answers from a copy right after the file the worker has', async () => {
  const feeds = serveFeeds();
  const { host, service } = feeds;
  const copy = await copyOf(feeds);
  const [reading] = await startCalls(
    feeds,
    ['a', 'b', 'c'].map((name) => feedOf(feeds, name)),
  );
  const other = readDetails(service, [copy]);
  await expect(passOneFor(other)).resolves.toBe('the answer');
  await expect(other).resolves.toEqual([[copy.feedId, 'ok', 1]]);
  expect(host.requests(copy.feedUrl)).toHaveLength(1);

  feedWorkers.release();
  expect(statusesOf((await reading) ?? [])).toEqual(['ok', 'ok', 'ok']);
});

it('does so however many calls have later files waiting', async () => {
  const feeds = serveFeeds();
  const copy = await copyOf(feeds);
  const calls = [
    ['a', 'b', 'c'],
    ['d', 'e', 'f'],
  ].map((names) => names.map((name) => feedOf(feeds, name)));
  const readings = await startCalls(feeds, ...calls);
  // The second call has its turn too, before another caller comes.
  passOne();
  await feedWorkers.held();
  const other = readDetails(feeds.service, [copy]);
  await expect(passOneFor(other)).resolves.toBe('the answer');

  feedWorkers.release();
  expect((await Promise.all(readings)).map(statusesOf)).toEqual([
    ['ok', 'ok', 'ok'],
    ['ok', 'ok', 'ok'],
  ]);
});

it('reads a feed that a second call wants in the turn of that call, and once', async () => {
  const feeds = serveFeeds();
  const { host, service } = feeds;
  const call = ['a', 'b', 'c', 'shared'].map((name) => feedOf(feeds, name));
  const [reading] = await startCalls(feeds, call);
  const shared = call.at(-1) as FeedReference;
  const other = readDetails(service, [shared]);
  // The file the worker has, the next one of the first call, and then the turn of the second.
  await expect(passOneFor(other)).resolves.toBe('the next file');
  await expect(passOneFor(other)).resolves.toBe('the next file');
  await expect(passOneFor(other)).resolves.toBe('the answer');
  await expect(other).resolves.toEqual([[shared.feedId, 'ok', 1]]);

  feedWorkers.release();
  expect(statusesOf((await reading) ?? [])).toEqual(['ok', 'ok', 'ok', 'ok']);
  expect(host.requests(shared.feedUrl)).toHaveLength(1);
  // One more than these four would be a second reading of the same body.
  expect(feedWorkers.counted).toBe(4);
});

it('answers what is asked of a feed while its body waits, together with those who waited before', async () => {
  const feeds = serveFeeds();
  const { host, service } = feeds;
  const call = ['a', 'b'].map((name) => feedOf(feeds, name));
  const [reading] = await startCalls(feeds, call);
  const waiting = call[1] as FeedReference;
  const page = service.listEpisodes(
    { feeds: [waiting], limit: 5, offset: 0, order: 'newest' },
    staying(),
  );
  feedWorkers.release();
  await expect(page).resolves.toMatchObject({ episodes: [{ id: 'b-1' }], total: 1 });
  expect(statusesOf((await reading) ?? [])).toEqual(['ok', 'ok']);
  expect(host.requests(waiting.feedUrl)).toHaveLength(1);
  expect(feedWorkers.counted).toBe(2);
});
