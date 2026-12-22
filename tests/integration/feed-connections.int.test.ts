/**
 * @fileoverview The same reads over real connections to a host on the loopback interface: bodies
 * the runtime unpacks, connections that break, and those that have to be closed.
 * @module tests/integration/feed-connections.int.test
 */

import { once } from 'node:events';
import { createServer, type RequestListener, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  type FeedService,
  getFeedService,
  initFeedService,
} from '@/services/feeds/feed-service.js';
import { createPublicFetch } from '@/services/public-fetch.js';
import { feedXml, readDetails, show, staying } from '../helpers/feed-service.js';
import { type FeedTimers, holdFeedTimers } from '../helpers/feed-timers.js';
import { feedWorkers } from '../helpers/feed-workers.js';
import { rss } from '../helpers/feeds.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/feed-workers.js')).withFeedWorkers(await original()),
);

/** Starts a host and the service that reads from it with the runtime's own `fetch`, until the test ends. */
async function serve(
  listener: RequestListener,
): Promise<{ origin: string; service: FeedService; timers: FeedTimers }> {
  feedWorkers.reset();
  const server = createServer(listener).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const timers = holdFeedTimers();
  initFeedService({ fetch: createPublicFetch({ rejectPrivateIPs: false }) });
  const service = getFeedService();
  onTestFinished(async () => {
    await service.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, service, timers };
}

/** Resolves once the other side has closed a connection whose answer was not finished. */
const abandoned = async (response: ServerResponse) => {
  if (!response.destroyed) await once(response, 'close');
  return !response.writableFinished;
};

it('counts a packed body as it is unpacked', async () => {
  const chapters = (bytes: number) => {
    const document = '{"chapters":[{"startTime":0,"title":"In"}]}';
    return gzipSync(document.replace(/}$/, `${' '.repeat(bytes - document.length)}}`));
  };
  const bodies: Record<string, Buffer> = {
    '/most': chapters(1_000_000),
    '/more': chapters(1_000_001),
  };
  for (const body of Object.values(bodies)) expect(body.byteLength).toBeLessThan(5_000);
  const { origin, service } = await serve(({ url = '' }, response) => {
    const packed = bodies[url];
    if (packed) {
      response.setHeader('Content-Encoding', 'gzip');
      response.setHeader('Content-Length', packed.byteLength);
      response.end(packed);
      return;
    }
    const links = Object.keys(bodies).map(
      (path) => `<item><guid>${path}</guid><podcast:chapters url="${origin}${path}"/></item>`,
    );
    response.end(rss(links.join('')));
  });
  const feed = show(1, `${origin}/feed`);
  const lookups = await service.getEpisodes(
    { episodes: Object.keys(bodies).map((id) => ({ feed, id })), includeChapters: true },
    staying(),
  );
  const seen = lookups.map((lookup) => lookup.status === 'found' && lookup.episode.chapters);
  expect(seen).toEqual([
    { chapters: [{ startS: 0, title: 'In' }], status: 'ok' },
    { status: 'unavailable' },
  ]);
});

it('tries once more when the connection breaks, before the answer or in the middle of it', async () => {
  const requests: Record<string, number> = {};
  const { origin, service, timers } = await serve(({ url = '' }, response) => {
    const visit = (requests[url] ?? 0) + 1;
    requests[url] = visit;
    // Bun asks again by itself when a connection it used before turns out to be closed.
    response.setHeader('Connection', 'close');
    if (url.startsWith('/once') && visit > 1) {
      response.end(feedXml('A'));
    } else if (url.endsWith('before')) {
      response.destroy();
    } else {
      response.setHeader('Content-Length', 5_000);
      response.write(feedXml('A').slice(0, 200), () => response.destroy());
    }
  });
  const paths = ['/once-before', '/once-within', '/ever-before', '/ever-within'];
  const feeds = paths.map((path, index) => show(index, `${origin}${path}`));
  await expect(readDetails(service, feeds)).resolves.toEqual([
    [0, 'ok', 1],
    [1, 'ok', 1],
    [2, 'unreachable'],
    [3, 'unreachable'],
  ]);
  expect(requests).toEqual(Object.fromEntries(paths.map((path) => [path, 2])));
  expect(timers.pauses).toEqual([500, 500, 500, 500]);
});

it('closes the connection to a host that is too slow, sends too much, or is no longer needed', async () => {
  const answers = new Map<string, ServerResponse>();
  const slowOnes = Promise.withResolvers<void>();
  const lastOne = Promise.withResolvers<void>();
  const { origin, service, timers } = await serve(({ url = '' }, response) => {
    answers.set(url, response);
    if (url === '/large') {
      // Without end, for as long as somebody takes it.
      const chunk = Buffer.alloc(1_000_000, 0x20);
      const send = () => {
        while (!response.destroyed && response.write(chunk));
      };
      response.on('drain', send);
      send();
      return;
    }
    if (url === '/stuck') response.write(feedXml('A').slice(0, 200));
    if (answers.has('/silent') && answers.has('/stuck')) slowOnes.resolve();
    if (url === '/left') lastOne.resolve();
  });
  await expect(readDetails(service, [show(1, `${origin}/large`)])).resolves.toEqual([
    [1, 'too_large'],
  ]);
  // Before the ten seconds pass, which would close it too.
  await expect(abandoned(answers.get('/large') as ServerResponse)).resolves.toBe(true);

  const slow = readDetails(service, [show(2, `${origin}/silent`), show(3, `${origin}/stuck`)]);
  await slowOnes.promise;
  timers.passLimit();
  await expect(slow).resolves.toEqual([
    [2, 'unreachable'],
    [3, 'unreachable'],
  ]);

  const caller = new AbortController();
  const left = readDetails(service, [show(4, `${origin}/left`)], caller);
  await lastOne.promise;
  const reason = new Error('Left.');
  caller.abort(reason);
  await expect(left).rejects.toBe(reason);

  const closed = await Promise.all([...answers.values()].map(abandoned));
  expect([...answers.keys()].toSorted()).toEqual(['/large', '/left', '/silent', '/stuck']);
  expect(closed).toEqual([true, true, true, true]);
});
