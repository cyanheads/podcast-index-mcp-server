/**
 * @fileoverview Episodes of several feeds in one list, whole episodes with their chapters, and
 * transcripts with the files that are tried for them. Over the service's real worker thread and a
 * fake network.
 * @module tests/integration/feed-episodes.int.test
 */

import { describe, expect, it, vi } from 'vitest';
import type { EpisodeListRequest, TranscriptSearch } from '@/services/feeds/feed-operations.js';
import { parseQuery } from '@/services/text/query-parser.js';
import { feedXml, type ServedFeeds, serveFeeds, show, staying } from '../helpers/feed-service.js';
import { rss } from '../helpers/feeds.js';
import { NO_CONNECTION, notModified, type Reply } from '../helpers/publisher-host.js';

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
      { ...heading, availableLanguages: [], status: 'no_transcript', title: 'Episode none' },
      { ...heading, availableLanguages: ['es'], status: 'no_transcript', title: 'Episode spanish' },
      {
        ...heading,
        availableLanguages: ['en'],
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
