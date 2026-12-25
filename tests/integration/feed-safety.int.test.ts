/**
 * @fileoverview What must never happen: a request to a private address, and an owner's contact
 * details in a result, an error or a log. Over the service's real worker thread and a fake network.
 * @module tests/integration/feed-safety.int.test
 */

import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  type FeedService,
  getFeedService,
  initFeedService,
} from '@/services/feeds/feed-service.js';
import { parseQuery } from '@/services/text/query-parser.js';
import {
  feedXml,
  readDetails,
  recordLogs,
  serveFeeds,
  show,
  staying,
} from '../helpers/feed-service.js';
import { holdFeedTimers } from '../helpers/feed-timers.js';
import { feedWorkers } from '../helpers/feed-workers.js';
import { rss } from '../helpers/feeds.js';
import { publisherHost, type Reply, redirectTo } from '../helpers/publisher-host.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/feed-workers.js')).withFeedWorkers(await original()),
);

const resolver = await vi.hoisted(async () =>
  (await import('../helpers/fake-resolver.js')).fakeResolver(),
);

describe('the service as the server starts it', () => {
  /** The shared service with none of its parts replaced. */
  async function start() {
    await resolver.check();
    resolver.addresses.clear();
    resolver.names.length = 0;
    feedWorkers.reset();
    const host = publisherHost();
    const timers = holdFeedTimers();
    initFeedService();
    const service = getFeedService();
    onTestFinished(() => service.close());
    return { host, service, timers };
  }

  it('reads from public addresses', async () => {
    const { host, service } = await start();
    const url = host.serve('https://feeds.example/feed', feedXml('A'));
    await expect(readDetails(service, [show(1, url)])).resolves.toEqual([[1, 'ok', 1]]);
    expect(resolver.names).toEqual(['feeds.example']);
  });

  it('waits ten seconds for a name that is never resolved, like for a host', async () => {
    const { host, service, timers } = await start();
    const lookedUp = resolver.stall('stalled.example');
    const reading = readDetails(service, [show(1, 'https://stalled.example/feed')]);
    await lookedUp;
    expect(timers.passLimit()).toBe(1);
    await expect(reading).resolves.toEqual([[1, 'unreachable']]);
    expect(timers.pauses).toEqual([]);
    expect(host.count).toBe(0);
  });

  it('sends nothing to a private address, whether it is written out or behind a name', async () => {
    const { host, service } = await start();
    resolver.addresses.set('inside.example', '10.0.0.8');
    const urls = [
      'http://127.0.0.1:8080/feed',
      'http://localhost/feed',
      'http://192.168.1.1/feed',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/feed',
      'https://inside.example/feed',
    ];
    const shows = urls.map((url, index) => show(index, url));
    await expect(readDetails(service, shows)).resolves.toEqual(
      urls.map((_, index) => [index, 'unreachable']),
    );
    expect(host.count).toBe(0);
    expect(host.unexpected).toEqual([]);
  });

  it('follows no redirect to a private address', async () => {
    const { host, service } = await start();
    resolver.addresses.set('inside.example', '10.0.0.8');
    const targets = ['http://127.0.0.1/feed', 'https://inside.example/feed', 'file:///etc/hosts'];
    const shows = targets.map((target, index) =>
      show(index, host.serve(`https://feeds.example/${index}`, redirectTo(target))),
    );
    await expect(readDetails(service, shows)).resolves.toEqual(
      targets.map((_, index) => [index, 'unreachable']),
    );
    // One request each, to the first address, and no second attempt.
    expect(host.count).toBe(3);
    expect(host.unexpected).toEqual([]);
  });

  it('checks the files a feed links in the same way', async () => {
    const { host, service } = await start();
    const url = host.serve(
      'https://feeds.example/feed',
      rss(
        '<item><guid>a</guid><podcast:chapters url="http://127.0.0.1/1.json"/><podcast:transcript url="http://10.0.0.8/1.vtt" type="text/vtt"/></item>',
      ),
    );
    const reference = { feed: show(1, url), id: 'a' };
    await expect(
      service.getEpisodes({ episodes: [reference], includeChapters: true }, staying()),
    ).resolves.toMatchObject([{ episode: { chapters: { status: 'unavailable' } } }]);
    await expect(
      service.readTranscript({ episode: reference, limit: 1, offset: 0 }, staying()),
    ).resolves.toMatchObject({ failed: [{ reason: 'unreachable' }], status: 'unavailable' });
    expect(host.count).toBe(1);
  });

  it('refuses a rel="next" link to a private address and keeps page 1 with hasMorePages', async () => {
    const { host, service } = await start();
    resolver.addresses.set('inside.example', '10.0.0.8');
    const url1 = host.serve(
      'https://feeds.example/p1',
      rss('<atom:link rel="next" href="http://127.0.0.1/p2"/><item><guid>a</guid></item>'),
    );
    const url2 = host.serve(
      'https://feeds.example/p2',
      rss('<atom:link rel="next" href="https://inside.example/p2"/><item><guid>b</guid></item>'),
    );
    const listing = await service.listEpisodes(
      { feeds: [show(1, url1), show(2, url2)], limit: 10, offset: 0, order: 'newest' },
      staying(),
    );
    expect(listing.episodes.map(({ id }) => id)).toEqual(['a', 'b']);
    expect(listing.feeds).toMatchObject([
      { episodesInFeed: 1, feedId: 1, hasMorePages: true, status: 'ok' },
      { episodesInFeed: 1, feedId: 2, hasMorePages: true, status: 'ok' },
    ]);
    expect(host.count).toBe(2);
    expect(host.unexpected).toEqual([]);
  });
});

describe('contact details of a show’s owner', () => {
  const SECRET = /olive|owner\.example/i;
  const CONTACT = `<itunes:owner><itunes:name>Olive</itunes:name><itunes:email>olive@owner.example</itunes:email></itunes:owner>
    <managingEditor>olive@owner.example (Olive)</managingEditor><webMaster>olive@owner.example</webMaster>
    <podcast:locked owner="olive@owner.example">yes</podcast:locked>
    <podcast:person email="olive@owner.example" href="mailto:olive@owner.example">Ada</podcast:person>
    <podcast:funding url="mailto:olive@owner.example">Write</podcast:funding>`;
  const FILES =
    '<podcast:chapters url="https://files.example/1.json"/><podcast:transcript url="https://files.example/1.vtt" type="text/vtt"/>';
  const FEED = rss(
    `<title>Hive Hour</title>${CONTACT}<item><guid>a</guid><title>Bees</title><description>Honey.</description><author>olive@owner.example (Olive)</author>${FILES}</item>`,
  );
  const PAGE = '<!doctype html><p>Write to olive@owner.example</p>';

  /** Everything the service can be asked about these feeds, as one text. */
  async function askEverything(service: FeedService, urls: string[]): Promise<string> {
    const feeds = urls.map((url, index) => show(index, url));
    const episodes = feeds.map((feed) => ({ feed, id: 'a' }));
    const [episode] = episodes;
    if (!episode) throw new Error('No feed');
    const query = parseQuery('bees OR honey OR olive');
    const results = [
      await service.listEpisodes(
        { feeds, limit: 50, offset: 0, order: 'newest', query },
        staying(),
      ),
      await service.getEpisodes({ episodes, includeChapters: true }, staying()),
      await service.getDetails(feeds, staying()),
      await service.searchTranscripts({ episodes, matchesPerEpisode: 5, query }, staying()),
      await service.readTranscript({ episode, limit: 5, offset: 0 }, staying()),
    ];
    return JSON.stringify(results);
  }

  it('are in no result and no log, however the read goes', async () => {
    const { host, service } = serveFeeds();
    const logs = recordLogs();
    const replies: Record<string, Reply> = {
      good: FEED,
      missing: { body: FEED, status: 404 },
      down: { body: FEED, status: 500 },
      cut: FEED.slice(0, -10),
      lost: { body: FEED.slice(0, -10), ending: 'lost' },
      page: PAGE,
      large: { body: FEED, headers: { 'content-length': '50000001' } },
    };
    const urls = Object.entries(replies).map(([name, reply]) =>
      host.serve(`https://${name}.example/feed`, reply),
    );
    host.serve('https://files.example/1.json', { body: PAGE, status: 403 });
    host.serve('https://files.example/1.vtt', PAGE);

    const results = await askEverything(service, urls);
    const logged = logs.map(({ text }) => text).join('\n');
    expect(results).not.toMatch(SECRET);
    expect(logged).not.toMatch(SECRET);

    // The one good feed was read, and each failure was logged, as no fault of this server.
    expect(results).toContain('Hive Hour');
    expect(results).toContain('"name":"Ada"');
    const failures = logs.filter(({ message }) => message.startsWith('Could not read a'));
    for (const name of Object.keys(replies)) {
      const own = failures.filter(({ message }) => message.includes(`from ${name}.example`));
      expect(own.length, name).toBe(name === 'good' ? 0 : 4);
    }
    expect(failures.map(({ message }) => message)).toEqual(
      expect.arrayContaining([
        'Could not read a chapters file from files.example.',
        'Could not read a transcript file from files.example.',
      ]),
    );
    expect(logged).toMatch(/Fetch failed for .+ with status 404/);
    expect(logs.filter(({ level }) => level === 'error' || level === 'warning')).toEqual([]);
  });

  it('are in no log when a feed takes the worker with it', async () => {
    const { host, service } = serveFeeds();
    const logs = recordLogs();
    const url = host.serve('https://a.example/feed', FEED);
    feedWorkers.hold('load');
    const reading = readDetails(service, [show(1, url)]);
    await feedWorkers.held();
    await feedWorkers.kill(new Error(`Cannot hold ${FEED}`));
    feedWorkers.release();
    await expect(reading).resolves.toEqual([[1, 'too_large']]);
    expect(logs.filter(({ level }) => level === 'error')).toHaveLength(1);
    expect(logs.map(({ text }) => text).join('\n')).not.toMatch(SECRET);
  });

  it('would be found here if they were let through', async () => {
    const { host, service } = serveFeeds();
    const shown = rss(
      '<item><guid>a</guid><title>Bees</title><description>By olive@owner.example</description></item>',
    );
    const url = host.serve('https://a.example/feed', shown);
    await expect(askEverything(service, [url])).resolves.toMatch(SECRET);
  });
});
