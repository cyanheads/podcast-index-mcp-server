/**
 * @fileoverview Episodes of several feeds in one list, whole episodes with their chapters, and
 * transcripts with the files that are tried for them. Over the service's real worker thread and a
 * fake network.
 * @module tests/integration/feed-episodes.int.test
 */

import { describe, expect, it, vi } from 'vitest';
import type { EpisodeListRequest, TranscriptSearch } from '@/services/feeds/feed-operations.js';
import { withCallDeadline } from '@/services/feeds/feed-service.js';
import { parseQuery } from '@/services/text/query-parser.js';
import { fakeDeadlines } from '../helpers/deadlines.js';
import { feedXml, type ServedFeeds, serveFeeds, show, staying } from '../helpers/feed-service.js';
import { rss } from '../helpers/feeds.js';
import { NO_CONNECTION, notModified, type Reply, redirectTo } from '../helpers/publisher-host.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/feed-workers.js')).withFeedWorkers(await original()),
);

const START_MS = Date.UTC(2024, 2, 5, 12);
const FEED_URL = 'https://a.example/feed';

/** A feed of the show A with these episodes. */
const feedOf = (items: Record<string, string>, language = '') =>
  rss(
    `<title>A</title>${language && `<language>${language}</language>`}${Object.entries(items)
      .map(([id, inner]) => `<item><guid>${id}</guid><title>Episode ${id}</title>${inner}</item>`)
      .join('')}`,
  );

describe('the episodes of several shows', () => {
  const day = (date: number) => `<pubDate>2024-01-0${date}T00:00:00Z</pubDate>`;
  /** Three feeds: two with an episode on the same day, one undated in each of those, and one that is down. */
  function serveThree() {
    const feeds = serveFeeds();
    const { host } = feeds;
    host.serve('https://a.example/feed', feedOf({ a5: day(5), a3: day(3), a1: day(1), a0: '' }));
    host.serve('https://b.example/feed', { status: 404 });
    host.serve(
      'https://c.example/feed',
      rss(
        `<item><guid>c4</guid>${day(4)}</item><item><guid>c3</guid>${day(3)}</item><item><guid>c0</guid></item>`,
      ),
    );
    const shows = [
      show(1, 'https://a.example/feed', { title: 'A in the catalog' }),
      show(2, 'https://b.example/feed', { title: 'B in the catalog' }),
      show(3, 'https://c.example/feed', { title: 'C in the catalog' }),
    ];
    const list = (request: Partial<EpisodeListRequest> = {}) =>
      feeds.service.listEpisodes(
        { feeds: shows, limit: 100, offset: 0, order: 'newest', ...request },
        staying(),
      );
    return { ...feeds, list, shows };
  }

  it('are one list, with a report on each feed, and equal dates in the order of the shows', async () => {
    const { list } = serveThree();
    const newest = await list();
    expect(newest.episodes.map(({ id }) => id)).toEqual(['a5', 'c4', 'a3', 'c3', 'a1', 'a0', 'c0']);
    expect(newest.total).toBe(7);
    expect(newest.feeds).toEqual([
      {
        episodesInFeed: 4,
        episodesWithChapters: 0,
        episodesWithNumber: 0,
        episodesWithTranscript: 0,
        feedId: 1,
        matches: 4,
        newestMs: Date.UTC(2024, 0, 5),
        oldestMs: Date.UTC(2024, 0, 1),
        readAtMs: START_MS,
        status: 'ok',
        title: 'A',
        undatedLeftOut: 0,
      },
      { feedId: 2, httpStatus: 404, status: 'unreachable', title: 'B in the catalog' },
      {
        episodesInFeed: 3,
        episodesWithChapters: 0,
        episodesWithNumber: 0,
        episodesWithTranscript: 0,
        feedId: 3,
        matches: 3,
        newestMs: Date.UTC(2024, 0, 4),
        oldestMs: Date.UTC(2024, 0, 3),
        readAtMs: START_MS,
        status: 'ok',
        title: 'C in the catalog',
        undatedLeftOut: 0,
      },
    ]);
    // Each row says whose it is: by the feed's own title, else the catalog's.
    expect(newest.episodes.slice(0, 2)).toMatchObject([
      { feedId: 1, showTitle: 'A' },
      { feedId: 3, showTitle: 'C in the catalog' },
    ]);

    const oldest = await list({ order: 'oldest' });
    expect(oldest.episodes.map(({ id }) => id)).toEqual(['a1', 'a3', 'c3', 'c4', 'a5', 'a0', 'c0']);
  });

  it('come a page at a time, each once, whether of one show or of all', async () => {
    const { host, list, shows } = serveThree();
    const pages = async (request: Partial<EpisodeListRequest>) => {
      const seen: string[][] = [];
      for (let offset = 0; offset <= 8; offset += 2) {
        const { episodes } = await list({ ...request, limit: 2, offset });
        seen.push(episodes.map(({ id }) => id));
      }
      return seen;
    };
    await expect(pages({})).resolves.toEqual([
      ['a5', 'c4'],
      ['a3', 'c3'],
      ['a1', 'a0'],
      ['c0'],
      [],
    ]);
    await expect(pages({ feeds: shows.slice(0, 1) })).resolves.toEqual([
      ['a5', 'a3'],
      ['a1', 'a0'],
      [],
      [],
      [],
    ]);
    expect(host.requests('https://a.example/feed')).toHaveLength(1);
  });

  it('are searched and filtered in each feed, and the matches add up', async () => {
    const { list } = serveThree();
    const found = await list({ query: parseQuery('episode'), sinceMs: Date.UTC(2024, 0, 3) });
    expect(found.episodes.map(({ id, matchedIn }) => [id, matchedIn])).toEqual([
      ['a5', ['title']],
      ['a3', ['title']],
    ]);
    expect(found.total).toBe(2);
    expect(found.feeds).toMatchObject([
      { matches: 2, undatedLeftOut: 1 },
      { status: 'unreachable' },
      { matches: 0, undatedLeftOut: 0 },
    ]);
  });
});

describe('whole episodes', () => {
  it('come in the order asked for, from one read of each feed, a miss with its reason', async () => {
    const { host, service } = serveFeeds();
    const a = show(1, host.serve(FEED_URL, feedXml('A', { episodes: 3 })), { title: 'Catalog' });
    const down = show(2, host.serve('https://b.example/feed', NO_CONNECTION));
    const lookups = await service.getEpisodes(
      {
        episodes: [
          { feed: a, id: 'A-1' },
          { feed: down, id: 'B-1' },
          { feed: a, id: 'gone' },
          { feed: a, id: ' A-3\n' },
        ],
        includeChapters: false,
      },
      staying(),
    );
    const feed = { readAtMs: START_MS, status: 'ok' };
    expect(lookups).toEqual([
      {
        episode: expect.objectContaining({
          feedId: 1,
          feedUrl: FEED_URL,
          id: 'A-1',
          showTitle: 'A',
          title: 'A 1',
        }),
        feed,
        status: 'found',
      },
      { feed: { status: 'unreachable' }, status: 'feed_unavailable' },
      { episodesInFeed: 3, feed, oldestMs: Date.UTC(2024, 0, 1), status: 'not_listed' },
      { episode: expect.objectContaining({ id: 'A-3' }), feed, status: 'found' },
    ]);
    expect(host.requests(FEED_URL)).toHaveLength(1);
  });
});

describe('the details of shows', () => {
  it('come for each feed on its own, in the order asked for', async () => {
    const { host, service } = serveFeeds();
    host.serve('https://a.example/feed', feedXml('A', { episodes: 2 }).slice(0, -10));
    host.serve(
      'https://b.example/feed',
      feedXml('B', { rest: '<podcast:medium>music</podcast:medium>' }),
    );
    const shows = [show(1, 'https://a.example/feed'), show(2, 'https://b.example/feed')];
    await expect(service.getDetails(shows, staying())).resolves.toEqual([
      { feedId: 1, status: 'truncated' },
      {
        episodesInFeed: 1,
        feedId: 2,
        funding: [],
        medium: 'music',
        newestMs: Date.UTC(2024, 0, 1),
        people: [],
        readAtMs: START_MS,
        status: 'ok',
        trailers: [],
      },
    ]);
  });
});

describe('chapters', () => {
  const FILE = 'https://files.example/1.json';
  const LINK = `<podcast:chapters url="${FILE}"/>`;
  const INLINE =
    '<psc:chapters xmlns:psc="http://podlove.org/simple-chapters"><psc:chapter start="0:05" title="From the feed"/></psc:chapters>';
  const fromFeed = { chapters: [{ startS: 5, title: 'From the feed' }], status: 'ok' };

  /** The chapters of an episode with these elements, whose file replies this. */
  async function chaptersOf(inner: string, reply?: Reply, includeChapters = true) {
    const feeds = serveFeeds();
    const feed = show(1, feeds.host.serve(FEED_URL, feedOf({ 1: inner })));
    if (reply !== undefined) feeds.host.serve(FILE, reply);
    const [lookup] = await feeds.service.getEpisodes(
      { episodes: [{ feed, id: '1' }], includeChapters },
      staying(),
    );
    if (lookup?.status !== 'found') throw new Error('Not found');
    expect(lookup.episode).not.toHaveProperty('inlineChapters');
    return {
      chapters: lookup.episode.chapters,
      requests: feeds.host.count,
      episode: lookup.episode,
    };
  }

  it('come from the file rather than from the feed', async () => {
    const file = '{"chapters":[{"startTime":0,"title":"From the file"}]}';
    await expect(chaptersOf(LINK + INLINE, file)).resolves.toMatchObject({
      chapters: { chapters: [{ startS: 0, title: 'From the file' }], status: 'ok' },
      requests: 2,
    });
  });

  it.each<[what: string, reply: Reply]>([
    ['is missing', { status: 404 }],
    ['is something else', '<!doctype html><p>Hello</p>'],
    ['is too large', { headers: { 'content-length': '1000001' } }],
  ])(
    'of the feed stand in for a file that %s, and without them there are none to be had',
    async (_what, reply) => {
      await expect(chaptersOf(LINK + INLINE, reply)).resolves.toMatchObject({ chapters: fromFeed });
      await expect(chaptersOf(LINK, reply)).resolves.toMatchObject({
        chapters: { status: 'unavailable' },
        episode: { chaptersUrl: FILE, hasChapters: true },
      });
    },
  );

  it('of the feed need no file', async () => {
    await expect(chaptersOf(INLINE)).resolves.toMatchObject({ chapters: fromFeed, requests: 1 });
  });

  it('are not there when the episode has none, or nobody asked', async () => {
    for (const args of [[''], [LINK + INLINE, undefined, false]] as Parameters<
      typeof chaptersOf
    >[]) {
      const { chapters, requests } = await chaptersOf(...args);
      expect(chapters).toBeUndefined();
      expect(requests).toBe(1);
    }
  });
});

describe('a transcript', () => {
  const VTT =
    'WEBVTT\n\n00:00:01.000 --> 00:00:05.000\n<v Ana>hello pacific bees\n\n00:00:05.000 --> 00:00:09.000\n<v Bo>high pressure honey\n';
  const file = (name: string) => `https://files.example/${name}`;
  const link = (name: string, type = 'text/vtt', language = '') =>
    `<podcast:transcript url="${file(name)}" type="${type}"${language && ` language="${language}"`}/>`;

  /** Searches the transcripts of these episodes of the one show there is. */
  const search = ({ service }: ServedFeeds, ids: string[], words: string, language?: string) =>
    service.searchTranscripts(
      {
        episodes: ids.map((id) => ({ feed: show(1, FEED_URL, { language: 'en' }), id })),
        matchesPerEpisode: 5,
        query: parseQuery(words),
        ...(language && { language }),
      },
      staying(),
    );
  const statusOf = (outcomes: TranscriptSearch[]) => outcomes.map(({ status }) => status);

  it('that is empty is passed over for the next, and named with its reason', async () => {
    const feeds = serveFeeds();
    const { host } = feeds;
    host.serve(FEED_URL, feedOf({ 1: link('empty') + link('good') }));
    host.serve(file('empty'), '');
    host.serve(file('good'), VTT);
    await expect(search(feeds, ['1'], 'pacific')).resolves.toEqual([
      {
        availableLanguages: ['en'],
        episodeId: '1',
        failed: [{ reason: 'empty', type: 'text/vtt', url: file('empty') }],
        feed: { readAtMs: START_MS, status: 'ok' },
        matches: [
          {
            endS: 5,
            passage: 0,
            passageStartS: 1,
            speaker: 'Ana',
            startS: 1,
            text: 'hello pacific bees',
          },
        ],
        showTitle: 'A',
        source: { format: 'vtt', language: 'en', url: file('good') },
        status: 'searched',
        title: 'Episode 1',
        totalMatches: 1,
        totalPassages: 2,
      },
    ]);
  });

  it('is looked for in five files at most, one after another', async () => {
    const feeds = serveFeeds();
    const { host } = feeds;
    const bad: Record<string, Reply> = {
      empty: '',
      page: '<!doctype html><html><body><p>Not here.</p></body></html>',
      large: { headers: { 'content-length': '10000001' } },
      missing: { status: 404 },
      down: NO_CONNECTION,
    };
    const names = Object.keys(bad);
    host.serve(
      FEED_URL,
      feedOf({
        five: [...names, 'good'].map((name) => link(name)).join(''),
        four: [...names.slice(1), 'good'].map((name) => link(name)).join(''),
      }),
    );
    for (const [name, reply] of Object.entries(bad)) host.serve(file(name), reply);
    host.serve(file('good'), VTT);

    const [five] = await search(feeds, ['five'], 'pacific');
    expect(five).toMatchObject({
      failed: [
        { reason: 'empty', url: file('empty') },
        { reason: 'unreadable', url: file('page') },
        { reason: 'too_large', url: file('large') },
        { httpStatus: 404, reason: 'unreachable', url: file('missing') },
        { reason: 'unreachable', url: file('down') },
      ],
      status: 'unavailable',
    });
    expect(host.requests(file('good'))).toHaveLength(0);
    expect(host.peak('files.example')).toBe(1);

    // With one bad file less, the good one is the fifth.
    const [four] = await search(feeds, ['four'], 'pacific');
    expect(four).toMatchObject({ source: { url: file('good') }, status: 'searched' });
    expect((four as { failed: unknown[] }).failed).toHaveLength(4);
  });

  it('is not there, not in that language, not to be had, or not of a listed episode', async () => {
    const feeds = serveFeeds();
    const { host } = feeds;
    host.serve(
      FEED_URL,
      feedOf({ none: '', spanish: link('es', 'text/vtt', 'es'), broken: link('broken') }),
    );
    host.serve(file('broken'), '');
    const outcomes = await search(feeds, ['none', 'spanish', 'broken', 'gone'], 'pacific', 'en');
    const feed = { readAtMs: START_MS, status: 'ok' };
    const heading = { feed, showTitle: 'A' };
    expect(outcomes).toEqual([
      {
        ...heading,
        availableLanguages: [],
        episodeId: 'none',
        status: 'no_transcript',
        title: 'Episode none',
      },
      {
        ...heading,
        availableLanguages: ['es'],
        episodeId: 'spanish',
        status: 'no_transcript',
        title: 'Episode spanish',
      },
      {
        ...heading,
        availableLanguages: ['en'],
        episodeId: 'broken',
        failed: [{ reason: 'empty', type: 'text/vtt', url: file('broken') }],
        status: 'unavailable',
        title: 'Episode broken',
      },
      { episodesInFeed: 3, feed, status: 'not_listed' },
    ]);
  });

  it('is read as soon as its own feed is, whatever another feed is doing', async () => {
    const { host, service } = serveFeeds();
    host.serve('https://slow.example/feed', feedXml('Slow'));
    host.hold('https://slow.example/feed');
    host.serve(FEED_URL, feedOf({ 1: link('good') }));
    host.serve(file('good'), VTT);
    const searching = service.searchTranscripts(
      {
        episodes: [
          { feed: show(2, 'https://slow.example/feed'), id: 'Slow-1' },
          { feed: show(1, FEED_URL), id: '1' },
        ],
        matchesPerEpisode: 1,
        query: parseQuery('bees'),
      },
      staying(),
    );
    await host.arrived(1, file('good'));
    host.release('https://slow.example/feed');
    expect(statusOf(await searching)).toEqual(['no_transcript', 'searched']);
  });

  it('is read a page at a time from one copy, for an hour, and never from an old one', async () => {
    const { clock, host, service } = serveFeeds();
    host.serve(FEED_URL, feedOf({ 1: link('good') }));
    host.serve(
      file('good'),
      { body: VTT, headers: { etag: '"1"' } },
      notModified('"1"'),
      NO_CONNECTION,
    );
    const read = (range: { fromS?: number; limit?: number; offset?: number } = {}) =>
      service.readTranscript(
        { episode: { feed: show(1, FEED_URL), id: '1' }, limit: 1, offset: 0, ...range },
        staying(),
      );
    await expect(read()).resolves.toMatchObject({
      isTimed: true,
      nextOffset: 1,
      passages: [{ endS: 5, index: 0, speaker: 'Ana', startS: 1, text: 'hello pacific bees' }],
      status: 'read',
      totalPassages: 2,
    });
    await expect(read({ offset: 1 })).resolves.toMatchObject({ passages: [{ index: 1 }] });
    await expect(read({ fromS: 6 })).resolves.toMatchObject({ passages: [{ index: 1 }] });
    await expect(read({ offset: 2 })).resolves.toMatchObject({ passages: [], status: 'read' });
    clock.nowMs += 60 * 60_000;
    await read();
    expect(host.requests(file('good'))).toHaveLength(1);

    clock.nowMs++;
    await expect(read()).resolves.toMatchObject({ status: 'read' });
    expect(host.requests(file('good'))).toHaveLength(2);
    clock.nowMs += 60 * 60_000 + 1;
    await expect(read()).resolves.toMatchObject({
      failed: [{ reason: 'unreachable', url: file('good') }],
      status: 'unavailable',
    });
  });
});

describe('paged feeds (rel="next")', () => {
  const day = (n: number) => `<pubDate>${new Date(Date.UTC(2024, 0, n)).toUTCString()}</pubDate>`;
  const next = (url: string) => `<atom:link href="${url}" rel="next"/>`;
  const ep = (guid: string, title: string, n?: number, rest = '') =>
    `<item><guid>${guid}</guid><title>${title}</title>${n !== undefined ? day(n) : ''}${rest}</item>`;
  const padded = (text: string, bytes: number): Uint8Array[] => {
    const document = new TextEncoder().encode(text);
    const padding = new Uint8Array(bytes - document.byteLength).fill(0x20);
    return [document.slice(0, -1), padding, document.slice(-1)];
  };

  it('merges pages deduplicated by GUID, keeps page-1 channel metadata, and preserves language and NOT title behavior', async () => {
    const { host, service } = serveFeeds();
    const p1 = 'https://podigee.example/feed/mp3';
    const p2 = 'https://podigee.example/feed/mp3?page=2';
    host.serve(
      p1,
      rss(
        `<title>KI-Update</title><language>de</language><podcast:person role="host">Isabel</podcast:person>${next(p2)}${ep('g3', 'Neu', 30)}${ep('g2', 'Overlap Page 1', 20)}`,
      ),
    );
    // Page 2 has duplicate g2 (different title/date — first occurrence wins!), omits channel metadata,
    // has localized & and a capital-NOT episode title!
    host.serve(
      p2,
      rss(
        `<title>Wrong Page 2 Title</title>${ep('g2', 'Overlap Page 2', 1)}${ep('g1', 'KI & Technik', 10)}${ep('g0', "You're NOT Lazy", 5)}`,
      ),
    );
    const ref = show(1, p1, { title: 'Catalog Title' });

    const all = await service.listEpisodes(
      { feeds: [ref], limit: 2, offset: 1, order: 'oldest' },
      staying(),
    );
    expect(host.count).toBe(2);
    // Order oldest across pages: g0 (day 5), g1 (day 10), g2 (day 20), g3 (day 30). Slice [1, 3) => g1, g2.
    expect(all.episodes.map(({ id, title }) => [id, title])).toEqual([
      ['g1', 'KI & Technik'],
      ['g2', 'Overlap Page 1'],
    ]);
    expect(all.feeds[0]).toMatchObject({
      episodesInFeed: 4,
      matches: 4,
      newestMs: Date.UTC(2024, 0, 30),
      oldestMs: Date.UTC(2024, 0, 5),
      status: 'ok',
      title: 'KI-Update',
    });
    expect(all.feeds[0]).not.toHaveProperty('hasMorePages');

    // Localized & on page 2 uses page 1's German language and page 1's host credit.
    const localized = await service.listEpisodes(
      {
        feeds: [ref],
        limit: 10,
        offset: 0,
        order: 'newest',
        query: parseQuery('isabel "ki und technik"'),
      },
      staying(),
    );
    expect(localized.episodes.map(({ id, matchedIn }) => [id, matchedIn])).toEqual([
      ['g1', ['title', 'people']],
    ]);

    // Capital-NOT title on page 2 switches the whole call to asTitle without re-fetching.
    const notSearch = await service.listEpisodes(
      { feeds: [ref], limit: 10, offset: 0, order: 'newest', query: parseQuery("You're NOT Lazy") },
      staying(),
    );
    expect(notSearch.notAsWord).toBe(true);
    expect(notSearch.episodes.map(({ id }) => id)).toEqual(['g0']);
    expect(host.count).toBe(2);
  });

  it('resolves relative rel="next" against a redirected page final URL', async () => {
    const { host, service } = serveFeeds();
    host.serve('https://old.example/feed', redirectTo('https://cdn.example/shows/1/feed.xml'));
    host.serve(
      'https://cdn.example/shows/1/feed.xml',
      rss(`${next('?page=2')}${ep('g2', 'Two', 2)}`),
    );
    host.serve('https://cdn.example/shows/1/feed.xml?page=2', rss(ep('g1', 'One', 1)));
    const listing = await service.listEpisodes(
      { feeds: [show(1, 'https://old.example/feed')], limit: 10, offset: 0, order: 'newest' },
      staying(),
    );
    expect(listing.episodes.map(({ id }) => id)).toEqual(['g2', 'g1']);
    expect(listing.feeds[0]).not.toHaveProperty('hasMorePages');
    expect(host.count).toBe(3);
  });

  it('stops cleanly on empty page, zero new GUIDs, or visited-URL cycle', async () => {
    const { host, service } = serveFeeds();
    // 1. Empty page 2 (even though it still links page 3!)
    const empty1 = 'https://empty.example/p1';
    const empty2 = 'https://empty.example/p2';
    const empty3 = 'https://empty.example/p3';
    host.serve(empty1, rss(`${next(empty2)}${ep('a', 'A', 2)}`));
    host.serve(empty2, rss(next(empty3)));
    host.serve(empty3, rss(ep('never', 'Never', 1)));

    // 2. Page 2 repeats only page 1 GUIDs
    const dup1 = 'https://dup.example/p1';
    const dup2 = 'https://dup.example/p2';
    const dup3 = 'https://dup.example/p3';
    host.serve(dup1, rss(`${next(dup2)}${ep('a', 'A', 2)}`));
    host.serve(dup2, rss(`${next(dup3)}${ep('a', 'A again', 2)}`));
    host.serve(dup3, rss(ep('never', 'Never', 1)));

    // 3. Visited-URL cycle (p1 -> p2 -> p1)
    const cyc1 = 'https://cyc.example/p1';
    const cyc2 = 'https://cyc.example/p2';
    host.serve(cyc1, rss(`${next(cyc2)}${ep('a', 'A', 2)}`));
    host.serve(cyc2, rss(`${next(cyc1)}${ep('b', 'B', 1)}`));

    const listing = await service.listEpisodes(
      {
        feeds: [show(1, empty1), show(2, dup1), show(3, cyc1)],
        limit: 10,
        offset: 0,
        order: 'newest',
      },
      staying(),
    );
    expect(listing.feeds).toMatchObject([
      { episodesInFeed: 1, feedId: 1, status: 'ok' },
      { episodesInFeed: 1, feedId: 2, status: 'ok' },
      { episodesInFeed: 2, feedId: 3, status: 'ok' },
    ]);
    for (const report of listing.feeds) expect(report).not.toHaveProperty('hasMorePages');
    expect(host.requests(empty3)).toHaveLength(0);
    expect(host.requests(dup3)).toHaveLength(0);
    expect(host.count).toBe(6);
  });

  it('caps each feed at 20 pages and sets hasMorePages only when a 21st page remains', async () => {
    const { host, service } = serveFeeds();
    const serveChain = (domain: string, totalPages: number) => {
      for (let p = 1; p <= totalPages; p++) {
        const url = `https://${domain}/p${p}`;
        const link = p < totalPages ? next(`https://${domain}/p${p + 1}`) : '';
        host.serve(url, rss(`${link}${ep(`${domain}-${p}`, `Ep ${p}`, totalPages + 1 - p)}`));
      }
      return `https://${domain}/p1`;
    };
    const exact20 = serveChain('exact.example', 20);
    const over21 = serveChain('over.example', 21);

    const listing = await service.listEpisodes(
      { feeds: [show(1, exact20), show(2, over21)], limit: 100, offset: 0, order: 'newest' },
      staying(),
    );
    expect(listing.feeds[0]).toMatchObject({ episodesInFeed: 20, status: 'ok' });
    expect(listing.feeds[0]).not.toHaveProperty('hasMorePages');
    expect(listing.feeds[1]).toMatchObject({
      episodesInFeed: 20,
      hasMorePages: true,
      status: 'ok',
    });
    expect(host.requests('https://over.example/p21')).toHaveLength(0);
    expect(host.count).toBe(40);
  });

  it('caps each feed at 50 MB decoded across pages', async () => {
    const { host, service } = serveFeeds();
    const ok1 = 'https://fit.example/p1';
    const ok2 = 'https://fit.example/p2';
    host.serve(ok1, { body: padded(rss(`${next(ok2)}${ep('f2', 'Two', 2)}`), 25_000_000) });
    host.serve(ok2, { body: padded(rss(ep('f1', 'One', 1)), 25_000_000) });

    const big1 = 'https://big.example/p1';
    const big2 = 'https://big.example/p2';
    host.serve(big1, { body: padded(rss(`${next(big2)}${ep('b2', 'Two', 2)}`), 26_000_000) });
    host.serve(big2, { body: padded(rss(ep('b1', 'One', 1)), 26_000_000) });

    const listing = await service.listEpisodes(
      { feeds: [show(1, ok1), show(2, big1)], limit: 10, offset: 0, order: 'newest' },
      staying(),
    );
    expect(listing.feeds[0]).toMatchObject({ episodesInFeed: 2, status: 'ok' });
    expect(listing.feeds[0]).not.toHaveProperty('hasMorePages');
    expect(listing.feeds[1]).toMatchObject({ episodesInFeed: 1, hasMorePages: true, status: 'ok' });
  });

  it('caps extra network fetches at 40 per call and advances further from cache on repeat call', async () => {
    const { host, service } = serveFeeds();
    const shows = [1, 2, 3].map((id) => {
      for (let p = 1; p <= 20; p++) {
        const url = `https://s${id}.example/p${p}`;
        const link = p < 20 ? next(`https://s${id}.example/p${p + 1}`) : '';
        host.serve(url, rss(`${link}${ep(`s${id}-${p}`, `Show ${id} Ep ${p}`, 21 - p)}`));
      }
      return show(id, `https://s${id}.example/p1`);
    });

    // Call 1: 3 page-1s + 40 extra fetches = 43 HTTP requests total; 17 pages still unread.
    const first = await service.listEpisodes(
      { feeds: shows, limit: 100, offset: 0, order: 'newest' },
      staying(),
    );
    expect(host.count).toBe(43);
    expect(first.total).toBe(43);
    expect(first.feeds.some((f) => 'hasMorePages' in f && f.hasMorePages)).toBe(true);

    // Call 2: cached pages do not count toward the 40 cap; only the remaining 17 pages are fetched.
    const second = await service.listEpisodes(
      { feeds: shows, limit: 100, offset: 0, order: 'newest' },
      staying(),
    );
    expect(host.count).toBe(60);
    expect(second.total).toBe(60);
    for (const report of second.feeds) expect(report).not.toHaveProperty('hasMorePages');
  });

  it('fetches page 1 of every named show before any page 2+ request draws a slot', async () => {
    const { host, service } = serveFeeds();
    const a1 = 'https://a.example/p1';
    const a2 = 'https://a.example/p2';
    const b1 = 'https://b.example/p1';
    host.serve(a1, rss(`${next(a2)}${ep('a1', 'A1', 2)}`));
    host.serve(a2, rss(ep('a2', 'A2', 1)));
    host.serve(b1, rss(ep('b1', 'B1', 3)));
    host.hold(b1);

    const listing = service.listEpisodes(
      { feeds: [show(1, a1), show(2, b1)], limit: 10, offset: 0, order: 'newest' },
      staying(),
    );
    await host.arrived(1, a1);
    await host.arrived(1, b1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Show A's page 1 finished, yet Show A's page 2 must not start while Show B's page 1 is pending.
    expect(host.requests(a2)).toHaveLength(0);

    host.release(b1);
    const result = await listing;
    expect(result.episodes.map(({ id }) => id)).toEqual(['b1', 'a1', 'a2']);
    expect(host.requests(a2)).toHaveLength(1);
  });

  it('does not let one call’s extra pages starve another call’s page-1 reads', async () => {
    const { host, service } = serveFeeds();
    const slowShows = Array.from({ length: 5 }, (_, i) => {
      const p1 = `https://slow${i}.example/p1`;
      const p2 = `https://slow${i}.example/p2`;
      host.serve(p1, rss(`${next(p2)}${ep(`s${i}-1`, 'One', 2)}`));
      host.serve(p2, rss(ep(`s${i}-2`, 'Two', 1)));
      host.hold(p2);
      return show(i + 1, p1);
    });
    const fastShow = show(99, host.serve('https://fast.example/p1', rss(ep('f1', 'Fast', 1))));

    const callA = service.listEpisodes(
      { feeds: slowShows, limit: 10, offset: 0, order: 'newest' },
      staying(),
    );
    // Wait until Call A's 5 extra-page fetches are all in flight.
    await host.arrived(10);

    // Call B's page-1 read completes immediately even while Call A's 5 extra pages are held!
    const callB = await service.listEpisodes(
      { feeds: [fastShow], limit: 10, offset: 0, order: 'newest' },
      staying(),
    );
    expect(callB.episodes.map(({ id }) => id)).toEqual(['f1']);

    for (let i = 0; i < 5; i++) host.release(`https://slow${i}.example/p2`);
    expect((await callA).total).toBe(10);
  });

  it('preserves read pages on 30 s deadline and later-page failures, but rethrows caller cancel', async () => {
    const deadlines = fakeDeadlines();
    const { host, service } = serveFeeds();
    const p1 = 'https://dl.example/p1';
    const p2 = 'https://dl.example/p2';
    host.serve(p1, rss(`${next(p2)}${ep('e1', 'One', 2)}`));
    host.serve(p2, rss(ep('e2', 'Two', 1)));
    host.hold(p2);

    const timed = service.listEpisodes(
      { feeds: [show(1, p1)], limit: 10, offset: 0, order: 'newest' },
      { signal: withCallDeadline(new AbortController().signal) },
    );
    await host.arrived(1, p2);
    deadlines.find(({ ms }) => ms === 30_000)?.pass();
    await expect(timed).resolves.toMatchObject({
      episodes: [{ id: 'e1' }],
      feeds: [{ episodesInFeed: 1, hasMorePages: true, status: 'ok' }],
      total: 1,
    });

    // Later-page failures (404, 500, truncated, not_a_feed) preserve page 1 with hasMorePages.
    const failures: [string, Reply][] = [
      ['404', { status: 404 }],
      ['500', { status: 500 }],
      ['cut', rss(ep('x', 'X')).slice(0, -10)],
      ['html', '<html><body>nope</body></html>'],
    ];
    for (const [label, reply] of failures) {
      const f1 = `https://fail-${label}.example/p1`;
      const f2 = `https://fail-${label}.example/p2`;
      host.serve(f1, rss(`${next(f2)}${ep('ok1', 'One', 1)}`));
      host.serve(f2, reply);
      const res = await service.listEpisodes(
        { feeds: [show(10, f1)], limit: 10, offset: 0, order: 'newest' },
        staying(),
      );
      expect(res.feeds[0], label).toMatchObject({
        episodesInFeed: 1,
        hasMorePages: true,
        status: 'ok',
      });
    }

    // Caller cancel during page 2 rejects with caller's reason (never degrades to partial result).
    const c1 = 'https://cancel.example/p1';
    const c2 = 'https://cancel.example/p2';
    host.serve(c1, rss(`${next(c2)}${ep('c1', 'One', 1)}`));
    host.serve(c2, rss(ep('c2', 'Two', 1)));
    host.hold(c2);
    const caller = new AbortController();
    const reason = new Error('Caller left');
    const cancelling = service.listEpisodes(
      { feeds: [show(20, c1)], limit: 10, offset: 0, order: 'newest' },
      { signal: caller.signal },
    );
    await host.arrived(1, c2);
    caller.abort(reason);
    await expect(cancelling).rejects.toBe(reason);
  });

  it('stops episode lookup as soon as all wanted GUIDs for a feed are found and schedules page 1 first', async () => {
    const { host, service } = serveFeeds();
    const a1 = 'https://ea.example/p1';
    const a2 = 'https://ea.example/p2';
    const a3 = 'https://ea.example/p3';
    const b1 = 'https://eb.example/p1';
    host.serve(a1, rss(`${next(a2)}${ep('a1', 'A1', 3)}`));
    host.serve(a2, rss(`${next(a3)}${ep('a2', 'A2', 2)}`));
    host.serve(a3, rss(ep('a3', 'A3', 1)));
    host.serve(b1, rss(ep('b1', 'B1', 4)));
    host.hold(b1);

    const lookup = service.getEpisodes(
      {
        episodes: [
          { feed: show(1, a1), id: 'a2' },
          { feed: show(2, b1), id: 'b1' },
        ],
        includeChapters: false,
      },
      staying(),
    );
    await host.arrived(1, a1);
    await host.arrived(1, b1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(host.requests(a2)).toHaveLength(0);

    host.release(b1);
    const results = await lookup;
    expect(results.map((r) => (r.status === 'found' ? r.episode.id : r.status))).toEqual([
      'a2',
      'b1',
    ]);
    expect(host.requests(a2)).toHaveLength(1);
    expect(host.requests(a3)).toHaveLength(0);
  });
});
