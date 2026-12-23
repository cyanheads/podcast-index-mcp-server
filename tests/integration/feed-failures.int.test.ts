/**
 * @fileoverview Feeds that cannot be read: each costs only itself, says why, and is asked for again
 * only when that may help. Over the service's real worker thread and a fake network.
 * @module tests/integration/feed-failures.int.test
 */

import { describe, expect, it, vi } from 'vitest';
import { type FeedService, withCallDeadline } from '@/services/feeds/feed-service.js';
import { fakeDeadlines } from '../helpers/deadlines.js';
import {
  feedXml,
  queueMarker,
  readDetails,
  recordLogs,
  type ServedFeeds,
  serveFeeds,
  show,
  staying,
} from '../helpers/feed-service.js';
import { feedWorkers } from '../helpers/feed-workers.js';
import { rss } from '../helpers/feeds.js';
import { NO_CONNECTION, notModified, type Reply } from '../helpers/publisher-host.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/feed-workers.js')).withFeedWorkers(await original()),
);

describe('a worker that dies while it holds a feed', () => {
  it('costs that feed alone, is logged without a word of it, and is replaced', async () => {
    const { clock, host, service } = serveFeeds();
    const logs = recordLogs();
    const urls = ['https://a.example/1', 'https://b.example/2', 'https://c.example/3'] as const;
    const [first, second, third] = urls;
    host.serve(first, feedXml('One'));
    host.serve(second, feedXml('Two'));
    host.serve(third, feedXml('Three'));
    host.hold(second);
    host.hold(third);

    feedWorkers.hold('load');
    const feeds = urls.map((url, index) => show(index + 1, url));
    const reading = readDetails(service, feeds);
    await host.arrived(3);
    await feedWorkers.held();
    // Only the first feed has been sent, so the thread dies on that one.
    await feedWorkers.kill(new Error('Out of memory at <title>One</title>'));
    feedWorkers.release();
    host.release(second);
    host.release(third);

    await expect(reading).resolves.toEqual([
      [1, 'too_large'],
      [2, 'ok', 1],
      [3, 'ok', 1],
    ]);
    expect(feedWorkers.threads).toHaveLength(2);

    const errors = logs.filter(({ level }) => level === 'error');
    expect(errors.map(({ message }) => message)).toEqual([
      'The feed worker died while it had a feed file.',
    ]);
    expect(errors[0]?.text).toContain('fault');
    expect(logs.map(({ text }) => text).join('\n')).not.toMatch(/<title>|Out of memory/);

    // Once a copy of it would no longer be fresh, that feed is asked for again, and the new worker reads it.
    clock.nowMs += 15 * 60_000 + 1;
    await expect(readDetails(service, feeds)).resolves.toEqual([
      [1, 'ok', 1],
      [2, 'ok', 1],
      [3, 'ok', 1],
    ]);
    expect(urls.map((url) => host.requests(url).length)).toEqual([2, 2, 2]);
    expect(feedWorkers.threads).toHaveLength(2);
  });
});

describe('a file that took the worker’s whole time, or the worker itself', () => {
  const FEED_URL = 'https://a.example/feed';
  const FILE_URL = 'https://files.example/1.vtt';
  const MINUTE_MS = 60_000;
  const VTT = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nBees.\n';

  /**
   * Runs a read whose file the worker is held at, and ends that worker's time, or the worker.
   * @param options.meanwhile Runs while the worker is held.
   */
  async function exhaust<Result>(
    { timers }: ServedFeeds,
    end: 'death' | 'time',
    read: () => Promise<Result>,
    { meanwhile, place = 'load' }: { meanwhile?: () => void; place?: 'ask' | 'load' } = {},
  ): Promise<Result> {
    feedWorkers.hold(place);
    const reading = read();
    await feedWorkers.held();
    meanwhile?.();
    if (end === 'time') timers.passLimit();
    else await feedWorkers.kill();
    feedWorkers.release();
    return reading;
  }

  it.each(['time', 'death'] as const)(
    'is not read again for as long as a copy would be fresh, whatever is asked of it (%s)',
    async (end) => {
      const feeds = serveFeeds();
      const { clock, host, service } = feeds;
      host.serve(FEED_URL, feedXml('A'));
      const feed = show(1, FEED_URL);
      await expect(exhaust(feeds, end, () => readDetails(service, [feed]))).resolves.toEqual([
        [1, 'too_large'],
      ]);

      clock.nowMs += 15 * MINUTE_MS;
      await expect(readDetails(service, [feed])).resolves.toEqual([[1, 'too_large']]);
      const listing = await service.listEpisodes(
        { feeds: [feed], limit: 5, offset: 0, order: 'newest' },
        staying(),
      );
      expect(listing.feeds).toEqual([{ feedId: 1, status: 'too_large' }]);
      expect(host.requests(FEED_URL)).toHaveLength(1);
      expect(feedWorkers.counted).toBe(1);

      clock.nowMs++;
      await expect(readDetails(service, [feed])).resolves.toEqual([[1, 'ok', 1]]);
      expect(host.requests(FEED_URL)).toHaveLength(2);
    },
  );

  it('is remembered when its caller left before the worker’s time was up', async () => {
    const feeds = serveFeeds();
    const { host, service } = feeds;
    host.serve(FEED_URL, feedXml('A'));
    const caller = new AbortController();
    const reason = new Error('Left.');
    const read = () => readDetails(service, [show(1, FEED_URL)], caller);
    const leave = () => caller.abort(reason);
    await expect(exhaust(feeds, 'time', read, { meanwhile: leave })).rejects.toBe(reason);
    await expect(readDetails(service, [show(1, FEED_URL)])).resolves.toEqual([[1, 'too_large']]);
    expect(host.requests(FEED_URL)).toHaveLength(1);
  });

  it('is remembered when it was a question about its copy that took so long', async () => {
    const feeds = serveFeeds();
    const { host, service } = feeds;
    host.serve(FEED_URL, feedXml('A'));
    const read = () => readDetails(service, [show(1, FEED_URL)]);
    await read();
    await expect(exhaust(feeds, 'time', read, { place: 'ask' })).resolves.toEqual([
      [1, 'too_large'],
    ]);
    await expect(read()).resolves.toEqual([[1, 'too_large']]);
    expect(host.requests(FEED_URL)).toHaveLength(1);
  });

  it('is not read again for those who came while the worker had it', async () => {
    const feeds = serveFeeds();
    const { host, service } = feeds;
    host.serve(FEED_URL, feedXml('A'));
    let later: ReturnType<typeof readDetails> | undefined;
    const come = () => {
      later = readDetails(service, [show(2, FEED_URL)]);
    };
    const first = exhaust(feeds, 'time', () => readDetails(service, [show(1, FEED_URL)]), {
      meanwhile: come,
    });
    await expect(first).resolves.toEqual([[1, 'too_large']]);
    await expect(later).resolves.toEqual([[2, 'too_large']]);
    expect(host.requests(FEED_URL)).toHaveLength(1);
  });

  it('is left alone for an hour when it is a transcript, while its feed is still read', async () => {
    const feeds = serveFeeds();
    const { clock, host, service } = feeds;
    host.serve(
      FEED_URL,
      rss(`<item><guid>a</guid><podcast:transcript url="${FILE_URL}" type="text/vtt"/></item>`),
    );
    host.serve(FILE_URL, VTT);
    const read = async () => {
      const reading = await service.readTranscript(
        { episode: { feed: show(1, FEED_URL), id: 'a' }, limit: 1, offset: 0 },
        staying(),
      );
      return 'failed' in reading
        ? [reading.status, ...reading.failed.map((file) => file.reason)]
        : [];
    };
    await readDetails(service, [show(1, FEED_URL)]);
    await expect(exhaust(feeds, 'time', read)).resolves.toEqual(['unavailable', 'too_large']);
    clock.nowMs += 60 * MINUTE_MS;
    await expect(read()).resolves.toEqual(['unavailable', 'too_large']);
    expect(host.requests(FILE_URL)).toHaveLength(1);
    clock.nowMs++;
    await expect(read()).resolves.toEqual(['read']);
    expect(host.requests(FILE_URL)).toHaveLength(2);
  });

  it('is the only kind remembered: any other failure is asked about again', async () => {
    const { host, service } = serveFeeds();
    const failures: [reply: Reply, status: string][] = [
      [{ status: 404 }, 'unreachable'],
      ['<!doctype html><p>Hello</p>', 'not_a_feed'],
      [{ headers: { 'content-length': '50000001' } }, 'too_large'],
      [rss(`<item>${'<link>a</link>'.repeat(10_001)}</item>`), 'too_large'],
    ];
    for (const [index, [reply, status]] of failures.entries()) {
      const url = host.serve(`https://host${index}.example/feed`, reply, feedXml('A'));
      await expect(readDetails(service, [show(index, url)])).resolves.toEqual([[index, status]]);
      await expect(readDetails(service, [show(index, url)])).resolves.toEqual([[index, 'ok', 1]]);
    }
  });
});

describe('a worker that dies on a question', () => {
  /** Dies on the question it is at, with an error that quotes a feed, and is not held again. */
  const dieHere = async () => {
    await feedWorkers.held();
    await feedWorkers.kill(new Error('Out of memory at <title>A</title>'));
    feedWorkers.release();
  };

  it('fails nobody: the feed is read, as if there had been no copy', async () => {
    const { host, service } = serveFeeds();
    const logs = recordLogs();
    const feeds = ['https://a.example/feed', 'https://b.example/feed'].map((url, index) =>
      show(index, host.serve(url, feedXml('A'))),
    );
    feedWorkers.hold('ask');
    const reading = readDetails(service, feeds);
    await dieHere();
    await expect(reading).resolves.toEqual([
      [0, 'ok', 1],
      [1, 'ok', 1],
    ]);
    expect(feedWorkers.threads).toHaveLength(2);
    expect(host.count).toBe(2);
    expect(logs.filter(({ level }) => level === 'error')).toHaveLength(1);
    expect(logs.map(({ text }) => text).join('\n')).not.toMatch(/<title>|Out of memory/);
  });

  it('about an old copy leaves the reason why there is no new one', async () => {
    const { clock, host, service } = serveFeeds();
    const logs = recordLogs();
    const url = host.serve('https://a.example/feed', feedXml('A'), NO_CONNECTION);
    await readDetails(service, [show(1, url)]);
    clock.nowMs += 60 * 60_000;
    host.hold(url);
    const reading = readDetails(service, [show(1, url)]);
    // The first question has been answered by now, so the next is whether the old copy will do.
    await host.arrived(2, url);
    feedWorkers.hold('ask');
    host.release(url);
    await dieHere();
    await expect(reading).resolves.toEqual([[1, 'unreachable']]);
    expect(host.requests(url)).toHaveLength(3);
    expect(logs.filter(({ level }) => level === 'error')).toHaveLength(1);
  });
});

describe('a host that sends slowly', () => {
  const URL_A = 'https://a.example/slow';

  /** A reply whose answer has come, and whose body comes piece by piece when the test sends one. */
  function byHand() {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const taken = () => new Promise((resolve) => setImmediate(resolve));
    const reply: Reply = ({ signal }) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(own) {
            controller = own;
            signal.addEventListener('abort', () => own.error(signal.reason), { once: true });
          },
        }),
      );
    return {
      end: () => controller?.close(),
      reply,
      /** Resolves once the reader has had the piece. */
      async send(piece: string) {
        controller?.enqueue(new TextEncoder().encode(piece));
        await taken();
      },
      /** Resolves once the reader is waiting for the first piece. */
      async started() {
        while (!controller) await taken();
        await taken();
      },
    };
  }
  /** A feed of one episode in this many pieces. */
  const inPieces = (count: number) => {
    const feed = feedXml('A');
    const size = Math.ceil(feed.length / count);
    return Array.from({ length: count }, (_, index) =>
      feed.slice(index * size, (index + 1) * size),
    );
  };

  it('is read to the end, since its ten seconds begin again with the answer and each piece', async () => {
    const { host, service, timers } = serveFeeds();
    const body = byHand();
    host.serve(URL_A, body.reply);
    host.hold(URL_A);
    const reading = readDetails(service, [show(1, URL_A)]);
    await host.arrived(1);
    timers.pass(6_000);
    host.release(URL_A);
    await body.started();
    for (const piece of inPieces(3)) {
      timers.pass(6_000);
      await body.send(piece);
    }
    body.end();
    await expect(reading).resolves.toEqual([[1, 'ok', 1]]);
    expect(host.requests(URL_A)).toHaveLength(1);
    expect(timers.running).toBe(0);
  });

  it('is given up ten seconds after its last piece', async () => {
    const { host, service, timers } = serveFeeds();
    const body = byHand();
    host.serve(URL_A, body.reply);
    const reading = readDetails(service, [show(1, URL_A)]);
    await body.started();
    expect(timers.pass(6_000)).toBe(0);
    await body.send('<rss>');
    expect(timers.pass(9_999)).toBe(0);
    expect(timers.pass(1)).toBe(1);
    await expect(reading).resolves.toEqual([[1, 'unreachable']]);
    expect(host.requests(URL_A)).toHaveLength(1);
    expect(timers.pauses).toEqual([]);
  });

  it('gets twenty-five seconds in all, which leaves the call time for an older copy', async () => {
    const { clock, host, service, timers } = serveFeeds();
    const body = byHand();
    host.serve(URL_A, feedXml('A'), body.reply);
    await readDetails(service, [show(1, URL_A)]);
    clock.nowMs += 60 * 60_000;
    const reading = readDetails(service, [show(1, URL_A)]);
    await body.started();
    for (const piece of inPieces(5).slice(0, 4)) {
      expect(timers.pass(5_000)).toBe(0);
      await body.send(piece);
    }
    expect(timers.pass(5_000)).toBe(1);
    await expect(reading).resolves.toEqual([[1, 'stale', 1]]);
    expect(host.requests(URL_A)).toHaveLength(2);
    expect(timers.pauses).toEqual([]);
  });
});

describe('ten seconds', () => {
  it('are the longest a host may be silent, before its answer or in the middle of it, and only once', async () => {
    const { host, service, timers } = serveFeeds();
    const silent = host.serve('https://a.example/silent', feedXml('Silent'));
    const stuck = host.serve('https://b.example/stuck', {
      body: feedXml('Stuck').slice(0, 200),
      ending: 'silence',
    });
    const well = host.serve('https://c.example/well', feedXml('Well'));
    host.hold(silent);
    const reading = readDetails(service, [show(1, silent), show(2, stuck), show(3, well)]);
    await host.arrived(3);
    // Once another feed is answered from the cache, the third has been read and is not cut off.
    await readDetails(service, [show(3, well)]);
    expect(timers.passLimit()).toBe(2);
    await expect(reading).resolves.toEqual([
      [1, 'unreachable'],
      [2, 'unreachable'],
      [3, 'ok', 1],
    ]);
    expect([silent, stuck, well].map((url) => host.requests(url).length)).toEqual([1, 1, 1]);
    expect(timers.pauses).toEqual([]);
    expect(timers.running).toBe(0);
    await host.idle();
  });

  it('end the wait for a newer version, and the copy stands in', async () => {
    const { clock, host, service, timers } = serveFeeds();
    const url = host.serve('https://a.example/feed', feedXml('A'));
    await readDetails(service, [show(1, url)]);
    clock.nowMs += 60 * 60_000;
    host.hold(url);
    const reading = readDetails(service, [show(1, url)]);
    await host.arrived(2, url);
    timers.passLimit();
    await expect(reading).resolves.toEqual([[1, 'stale', 1]]);
  });

  it('are the most the worker gets for one feed, and a new one reads the rest', async () => {
    const { host, service, timers } = serveFeeds();
    const logs = recordLogs();
    const slow = host.serve('https://a.example/slow', feedXml('Slow'));
    const next = host.serve('https://b.example/next', feedXml('Next'));
    host.hold(next);
    feedWorkers.hold('load');
    const reading = readDetails(service, [show(1, slow), show(2, next)]);
    await host.arrived(2);
    await feedWorkers.held();
    host.release(next);
    await host.idle();
    expect(timers.passLimit()).toBe(1);
    feedWorkers.release();
    await expect(reading).resolves.toEqual([
      [1, 'too_large'],
      [2, 'ok', 1],
    ]);
    expect(feedWorkers.threads).toHaveLength(2);
    expect([slow, next].map((url) => host.requests(url).length)).toEqual([1, 1]);
    expect(logs.filter(({ level }) => level === 'error')).toEqual([]);
  });

  it('are the most the worker gets for one question about a copy it has', async () => {
    const { host, service, timers } = serveFeeds();
    const url = host.serve('https://a.example/feed', feedXml('A'));
    await readDetails(service, [show(1, url)]);
    feedWorkers.hold('ask');
    const reading = readDetails(service, [show(1, url)]);
    await feedWorkers.held();
    expect(timers.passLimit()).toBe(1);
    feedWorkers.release();
    await expect(reading).resolves.toEqual([[1, 'too_large']]);
    expect(host.requests(url)).toHaveLength(1);
    expect(feedWorkers.threads).toHaveLength(1);
  });
});

describe('thirty seconds', () => {
  it('are the most a call gets, whatever its feeds are waiting for', async () => {
    const deadlines = fakeDeadlines();
    const feeds = serveFeeds();
    const { host, service } = feeds;
    const logs = recordLogs();
    const allAsked = await queueMarker(feeds);
    const caller = new AbortController();
    const call = { signal: withCallDeadline(caller.signal) };
    expect(deadlines.map(({ ms }) => ms)).toEqual([30_000]);

    const quick = host.serve('https://quick.example/feed', feedXml('Quick'));
    const slow = Array.from({ length: 7 }, (_, index) =>
      host.serve(`https://slow${index}.example/feed`, feedXml('Slow')),
    );
    for (const url of slow) host.hold(url);
    const reading = readDetails(
      service,
      [quick, ...slow].map((url, index) => show(index, url)),
      call,
    );
    await host.arrived(2 + 5);
    await allAsked();
    // Five are waiting for their host, and two for their turn.
    expect(host.active()).toBe(5);
    deadlines[0]?.pass();
    await expect(reading).resolves.toEqual([
      [0, 'ok', 1],
      ...slow.map((_, index) => [index + 1, 'timed_out']),
    ]);
    expect(host.count).toBe(2 + 5);
    expect(host.active()).toBe(0);
    expect(logs.filter(({ level }) => level === 'error')).toEqual([]);
  });

  it('end the wait for the worker too, and what it was sent is read again by the next call', async () => {
    const deadlines = fakeDeadlines();
    const { host, service } = serveFeeds();
    const logs = recordLogs();
    const url = host.serve('https://a.example/feed', feedXml('A'));
    feedWorkers.hold('load');
    const parsing = readDetails(service, [show(1, url)], {
      signal: withCallDeadline(new AbortController().signal),
    });
    await feedWorkers.held();
    const queued = readDetails(service, [show(2, 'https://b.example/feed')], {
      signal: withCallDeadline(new AbortController().signal),
    });
    for (const deadline of deadlines) deadline.pass();
    await expect(parsing).resolves.toEqual([[1, 'timed_out']]);
    await expect(queued).resolves.toEqual([[2, 'timed_out']]);
    feedWorkers.release();
    await expect(readDetails(service, [show(1, url)])).resolves.toEqual([[1, 'ok', 1]]);
    expect(feedWorkers.threads).toHaveLength(1);
    expect(logs.filter(({ level }) => level === 'error')).toEqual([]);
  });
});

describe('a second attempt', () => {
  const good = feedXml('A');
  const down = (headers: Record<string, string> = {}): Reply => ({ headers, status: 503 });

  it.each<[what: string, first: Reply]>([
    ['the connection fails', NO_CONNECTION],
    ['the connection is lost in the middle', { body: good.slice(0, 200), ending: 'lost' }],
    ['the host fails', { status: 500 }],
    ['the host is down', down()],
    ['the feed is cut off', good.slice(0, -10)],
  ])('is made once, after half a second, when %s', async (_what, first) => {
    const { host, service, timers } = serveFeeds();
    const saved = host.serve('https://a.example/saved', first, good);
    await expect(readDetails(service, [show(1, saved)])).resolves.toEqual([[1, 'ok', 1]]);
    expect(host.requests(saved)).toHaveLength(2);
    expect(timers.pauses).toEqual([500]);

    const lost = host.serve('https://b.example/lost', first, first, good);
    const [[, status] = []] = await readDetails(service, [show(2, lost)]);
    expect(status).toBe(typeof first === 'string' ? 'truncated' : 'unreachable');
    expect(host.requests(lost)).toHaveLength(2);
    expect(timers.pauses).toEqual([500, 500]);
  });

  it.each<[what: string, first: Reply, status: string]>([
    ['says when to come back', down({ 'retry-after': '1' }), 'unreachable'],
    ['has no such feed', { status: 404 }, 'unreachable'],
    ['refuses', { status: 403 }, 'unreachable'],
    ['has had too many requests', { status: 429 }, 'unreachable'],
    ['sends something else', '<!doctype html><p>Hello</p>', 'not_a_feed'],
    ['sends nothing', '', 'not_a_feed'],
    ['confirms a version nobody named', notModified('"1"'), 'unreachable'],
  ])('is not made when the host %s', async (_what, first, status) => {
    const { host, service, timers } = serveFeeds();
    const url = host.serve('https://a.example/feed', first, good);
    await expect(readDetails(service, [show(1, url)])).resolves.toEqual([[1, status]]);
    expect(host.requests(url)).toHaveLength(1);
    expect(timers.pauses).toEqual([]);
  });

  it('names the same version as the first', async () => {
    const { clock, host, service } = serveFeeds();
    const headers = { etag: '"1"' };
    const url = host.serve(
      'https://a.example/feed',
      { body: good, headers },
      down(),
      notModified(),
    );
    await readDetails(service, [show(1, url)]);
    clock.nowMs += 60 * 60_000;
    await expect(readDetails(service, [show(1, url)])).resolves.toEqual([[1, 'ok', 1]]);
    expect(host.requests(url).map(({ headers }) => headers.get('if-none-match'))).toEqual([
      null,
      '"1"',
      '"1"',
    ]);
  });
});

describe('the most that is read of one file', () => {
  const FEED_URL = 'https://a.example/feed';
  const FILE_URL = 'https://files.example/file';

  /** A document with spaces before its last character, to make up this many bytes in two pieces. */
  const padded = (text: string, bytes: number): Uint8Array[] => {
    const document = new TextEncoder().encode(text);
    const padding = new Uint8Array(bytes - document.byteLength).fill(0x20);
    return [document.slice(0, -1), padding, document.slice(-1)];
  };

  /** How the first episode's chapters file, or its first transcript, was read. */
  const chaptersOf = async (service: FeedService) => {
    const [lookup] = await service.getEpisodes(
      { episodes: [{ feed: show(1, FEED_URL), id: 'a' }], includeChapters: true },
      staying(),
    );
    return lookup?.status === 'found' ? lookup.episode.chapters : lookup;
  };
  const transcriptOf = async (service: FeedService) => {
    const reading = await service.readTranscript(
      { episode: { feed: show(1, FEED_URL), id: 'a' }, limit: 1, offset: 0 },
      staying(),
    );
    return 'failed' in reading
      ? [reading.status, ...reading.failed.map(({ reason }) => reason)]
      : reading;
  };
  const feedWith = (inner: string) => rss(`<item><guid>a</guid>${inner}</item>`);

  it('is 1 MB of chapters, counted in bytes', async () => {
    const { host, service } = serveFeeds();
    host.serve(FEED_URL, feedWith(`<podcast:chapters url="${FILE_URL}"/>`));
    // Two bytes in one character, so a count of characters would come out one lower.
    const document = '{"chapters":[{"startTime":0,"title":"Café"}]}';
    host.serve(FILE_URL, { body: padded(document, 1_000_001), ending: 'silence' });
    await expect(chaptersOf(service)).resolves.toEqual({ status: 'unavailable' });
    host.serve(FILE_URL, { body: padded(document, 1_000_000) });
    await expect(chaptersOf(service)).resolves.toEqual({
      chapters: [{ startS: 0, title: 'Café' }],
      status: 'ok',
    });
  });

  it('is 10 MB of a transcript', async () => {
    const { host, service } = serveFeeds();
    host.serve(FEED_URL, feedWith(`<podcast:transcript url="${FILE_URL}" type="text/vtt"/>`));
    const document = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nBees.\n';
    host.serve(FILE_URL, { body: padded(document, 10_000_001), ending: 'silence' });
    await expect(transcriptOf(service)).resolves.toEqual(['unavailable', 'too_large']);
    host.serve(FILE_URL, { body: padded(document, 10_000_000) });
    await expect(transcriptOf(service)).resolves.toEqual(['read']);
  });

  it('is 50 MB of a feed', async () => {
    const { host, service } = serveFeeds();
    host.serve(FEED_URL, { body: padded(feedWith(''), 50_000_001), ending: 'silence' });
    await expect(readDetails(service, [show(1, FEED_URL)])).resolves.toEqual([[1, 'too_large']]);
    expect(host.requests(FEED_URL)).toHaveLength(1);
    host.serve(FEED_URL, { body: padded(feedWith(''), 50_000_000) });
    await expect(readDetails(service, [show(1, FEED_URL)])).resolves.toEqual([[1, 'ok', 1]]);
  });

  it('is nothing when the host announces more, and what counts is what comes', async () => {
    const { host, service } = serveFeeds();
    host.serve(FEED_URL, { ending: 'silence', headers: { 'content-length': '50000001' } });
    await expect(readDetails(service, [show(1, FEED_URL)])).resolves.toEqual([[1, 'too_large']]);
    // The rest is not waited for: the request has been given up.
    expect(host.active()).toBe(0);
    host.serve(FEED_URL, { body: feedWith(''), headers: { 'content-length': '50000000' } });
    await expect(readDetails(service, [show(1, FEED_URL)])).resolves.toEqual([[1, 'ok', 1]]);

    const small = { 'content-length': '10' };
    host.serve('https://b.example/feed', {
      body: padded(feedWith(''), 50_000_001),
      ending: 'silence',
      headers: small,
    });
    await expect(readDetails(service, [show(2, 'https://b.example/feed')])).resolves.toEqual([
      [2, 'too_large'],
    ]);
    expect(host.active()).toBe(0);
  });
});
