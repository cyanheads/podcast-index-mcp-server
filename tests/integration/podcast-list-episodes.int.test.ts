/**
 * @fileoverview `podcast_list_episodes` through its real handler, over a small catalog, the
 * catalog's and the feeds' worker threads, and a fake network.
 * @module tests/integration/podcast-list-episodes.int.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { podcastListEpisodes } from '@/mcp-server/tools/definitions/podcast-list-episodes.tool.js';
import { rss } from '../helpers/feeds.js';
import {
  ask,
  askInVain,
  feedUrl,
  HOSTILE,
  INVALID_PARAMS,
  item,
  outlastCall,
  outlastCatalog,
  outlastRequest,
  SERVICE_UNAVAILABLE,
  serveNoCatalog,
  serveShows,
  shareCatalog,
  smallFeed,
  TIMEOUT,
  TOO_LARGE,
  transcriptLink,
  VALIDATION_ERROR,
  xml,
} from '../helpers/live-tools.js';
import { numbersIn, plainIntegers, plainNumbers } from '../helpers/output-schemas.js';
import { NO_CONNECTION } from '../helpers/publisher-host.js';
import { notShown, sections, tableRows, textOf } from '../helpers/shown.js';
import { reasonsOf } from '../helpers/tool-calls.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/feed-workers.js')).withCatalogAndFeedWorkers(await original()),
);

/** An address with what would end a table cell or a link. */
const AWKWARD_URL = 'https://show-7029.example/a|b?c=\\|d|';

shareCatalog({ 7002: { title: 'Down' }, 7028: { title: '' }, 7029: { url: AWKWARD_URL } });

afterEach(() => vi.unstubAllEnvs());

/** A feed of one episode. */
const CUT_OFF = smallFeed('Cut').slice(0, 420);
const A_PAGE = '<!doctype html><html><body>Sign in</body></html>';

it('combines fractional numbers with all filters and searches subtitle notes', async () => {
  const rest =
    '<podcast:episode>315.5</podcast:episode><itunes:season>2</itunes:season><itunes:subtitle>Bee whisperer</itunes:subtitle><podcast:txt purpose="ai-content">false</podcast:txt>';
  serveShows({
    7001: rss(item('bee', { day: '2024-01-02', rest }) + item('title', { title: '315.5' })),
  });
  const input = {
    shows: ['7001'],
    number: 315.5,
    season: 2,
    since: '2024',
    until: '2024',
    has_transcript: false,
    type: 'full' as const,
    query: 'whisperer',
  };
  const result = await ask(podcastListEpisodes, input);
  expect(result.structured.episodes).toMatchObject([
    { number: 315.5, matched_in: ['notes'], excerpt: 'Bee whisperer', ai_content: false },
  ]);
  expect(result.structured.episodes[0]?.people_from).toBeUndefined();
  expect(result.blocks).toContainEqual({ kind: 'code', language: 'text', text: 'Bee whisperer' });
  expect(textOf(result.blocks)).toContain('AI content: no');
  const miss = await ask(podcastListEpisodes, { ...input, season: 3 });
  expect(miss.notice).toContain('1 of 2 episodes declares an episode number');
  expect(miss.notice).toContain('replace number with query');
});

it('searches alternate episode spellings with the published title on both surfaces', async () => {
  serveShows({
    7001: rss(
      item('one', { title: 'C++ Spider-Man ecommerce أحمد' }) + item('two', { title: 'C#' }),
    ),
  });
  for (const [query, expected] of [
    ['C++', 'C++ Spider-Man ecommerce أحمد'],
    ['C#', 'C#'],
    ['spiderman', 'C++ Spider-Man ecommerce أحمد'],
    ['e-commerce احمد', 'C++ Spider-Man ecommerce أحمد'],
  ] as const) {
    const result = await ask(podcastListEpisodes, { shows: ['7001'], query });
    expect(result.structured.episodes.map((x) => x.title)).toEqual([expected]);
    expect(textOf(result.blocks)).toContain(expected);
    if (query === 'spiderman') expect(result.notice).toContain('joined spellings');
    if (query === 'e-commerce احمد') expect(result.notice).toContain('ecommerce');
  }
});

describe('a call that fails', () => {
  it('declares no reason but those below', () => {
    expect(reasonsOf(podcastListEpisodes)).toEqual([
      'catalog_not_ready',
      'feed_unavailable',
      'invalid_date',
      'invalid_query',
      'invalid_show_reference',
      'search_timed_out',
    ]);
  });

  it('has no catalog to look the shows up in', async () => {
    await serveNoCatalog();
    const failure = await askInVain(podcastListEpisodes, { shows: ['7001'] });
    expect(failure).toMatchObject({ code: SERVICE_UNAVAILABLE, reason: 'catalog_not_ready' });
    expect(failure.hint).toContain('mirror init');
    expect(failure.retryable).toBeUndefined();
  });

  it('waits for the catalog longer than ten seconds', async () => {
    const served = serveShows({ 7001: smallFeed('One') });
    const failure = await outlastCatalog(served, () =>
      askInVain(podcastListEpisodes, { shows: ['7001'] }),
    );
    expect(failure).toMatchObject({ code: TIMEOUT, reason: 'search_timed_out', retryable: true });
    expect(failure.hint).toMatch(/again in a few seconds/);
    expect(served.host.count).toBe(0);
  });

  it('names no show in any accepted form', async () => {
    const { host } = serveShows({ 7001: smallFeed('One') });
    for (const shows of [['The Hive Hour'], ['The Hive Hour', '*bees* & | co'], ['  ']]) {
      const failure = await askInVain(podcastListEpisodes, { shows });
      expect(failure).toMatchObject({ code: VALIDATION_ERROR, reason: 'invalid_show_reference' });
      expect(failure.hint).toContain('podcast_search_shows');
      expect(failure.retryable).toBeUndefined();
    }
    expect(host.count).toBe(0);
  });

  it.each([
    ['without a letter or digit', '!! ?'],
    ['of operators alone', 'OR'],
    ['of 33 terms', Array.from({ length: 33 }, (_, i) => `word${i}`).join(' ')],
    ['of 1,001 characters', 'a'.repeat(1_001)],
  ])('has a query %s', async (_name, query) => {
    const { host } = serveShows({ 7001: smallFeed('One') });
    const failure = await askInVain(podcastListEpisodes, { query, shows: ['7001'] });
    expect(failure).toMatchObject({ code: VALIDATION_ERROR, reason: 'invalid_query' });
    expect(failure.hint).toMatch(/32 plain words/);
    expect(host.count).toBe(0);
  });

  it.each([
    [{ since: '*last* <week> | `now`' }, ['since', '*last* <week> | `now`']],
    [{ until: '2024-13' }, ['until', '2024-13']],
    [{ since: '2024-02-01', until: '2024-01' }, ['since', '2024-02-01', 'until', '2024-01']],
  ])('has dates that make no range: %o', async (dates, named) => {
    const { host } = serveShows({ 7001: smallFeed('One') });
    const failure = await askInVain(podcastListEpisodes, { shows: ['7001'], ...dates });
    expect(failure).toMatchObject({ code: VALIDATION_ERROR, reason: 'invalid_date' });
    for (const part of named) expect(failure.message).toContain(part);
    expect(failure.hint).toContain('YYYY-MM-DD');
    expect(host.count).toBe(0);
  });

  it.each([
    ['is too large', [TOO_LARGE], /50 MB/],
    ['is no feed', [A_PAGE], /something other than a podcast feed/],
    ['are too large and no feed', [TOO_LARGE, A_PAGE], /50 MB.*something other than/],
    ['is refused', [{ status: 403 }], /its host answered with HTTP 403\b/],
    ['is not there', [{ status: 404 }], /its host answered with HTTP 404\b/],
    ['is gone for good, and one is no feed', [{ status: 410 }, A_PAGE], /HTTP 410\b.*other than/],
  ])('and would again, since every feed %s', async (_name, replies, causes) => {
    const ids = replies.map((_, index) => 7_001 + index);
    serveShows(Object.fromEntries(replies.map((reply, index) => [7_001 + index, reply])));
    const failure = await askInVain(podcastListEpisodes, { shows: ids.map(String) });
    expect(failure).toMatchObject({
      code: SERVICE_UNAVAILABLE,
      reason: 'feed_unavailable',
      retryable: false,
    });
    for (const id of ids) expect(failure.message).toContain(`feed ${id} (`);
    expect(failure.message).toMatch(causes);
    expect(failure.hint).toContain('podcast_get_related_shows');
    expect(failure.hint).not.toMatch(/\bcall (the tool )?again\b|\bin a minute\b/i);
  });

  it.each([
    ['does not answer', [NO_CONNECTION]],
    ['was waited for too long by its host', [{ status: 408 }]],
    ['was asked for too early', [{ status: 425 }]],
    ['is asked for too often', [{ status: 429 }]],
    ['has a host that fails', [{ status: 500 }]],
    ['has a host that is down', [{ status: 503 }]],
    ['has a host that is down, and another is gone', [{ status: 503 }, { status: 404 }]],
    ['is cut off', [CUT_OFF]],
    ['is cut off, and another is too large', [CUT_OFF, TOO_LARGE]],
    ['is no feed, and another does not answer', [A_PAGE, NO_CONNECTION]],
  ])('and may not again, since a feed %s', async (_name, replies) => {
    const ids = replies.map((_, index) => 7_001 + index);
    serveShows(Object.fromEntries(replies.map((reply, index) => [7_001 + index, reply])));
    const failure = await askInVain(podcastListEpisodes, { shows: ids.map(String) });
    expect(failure).toMatchObject({
      code: SERVICE_UNAVAILABLE,
      reason: 'feed_unavailable',
      retryable: true,
    });
    for (const id of ids) expect(failure.message).toContain(`feed ${id} (`);
    expect(failure.hint).toMatch(/\bcall again in a minute\b/i);
    expect(failure.hint).toContain('podcast_get_related_shows');
  });

  it('blames the host that is silent for ten seconds, not the size of the call', async () => {
    const served = serveShows({ 7001: smallFeed('One') });
    const failure = await outlastRequest(served, feedUrl(7001), () =>
      askInVain(podcastListEpisodes, { shows: ['7001'] }),
    );
    expect(failure).toMatchObject({ reason: 'feed_unavailable', retryable: true });
    expect(failure.message).toContain(
      'feed 7001 (its host could not be reached, sent nothing for 10 seconds, or took more than 25)',
    );
    expect(failure.message).not.toMatch(/no time/);
    expect(failure.hint).toMatch(/^Call again in a minute\. If it repeats, podcast_get_related/);
    expect(served.host.requests(feedUrl(7001))).toHaveLength(1);
  });

  it('has thirty seconds in all', async () => {
    const served = serveShows({ 7001: smallFeed('One') });
    const failure = await outlastCall(served, feedUrl(7001), () =>
      askInVain(podcastListEpisodes, { shows: ['7001'] }),
    );
    expect(failure).toMatchObject({ reason: 'feed_unavailable', retryable: true });
    expect(failure.message).toMatch(/feed 7001 \(there was no time/);
  });

  it('is cancelled, which is not an outage', async () => {
    const { host } = serveShows({ 7001: smallFeed('One') });
    const caller = new AbortController();
    host.hold(feedUrl(7001));
    const calling = askInVain(
      podcastListEpisodes,
      { shows: ['7001'] },
      { context: { signal: caller.signal } },
    );
    await host.arrived(1, feedUrl(7001));
    caller.abort();
    const failure = await calling;
    expect(failure.code).toBe(-32_011);
    expect(failure.reason).not.toBe('feed_unavailable');
  });
});

describe('several shows', () => {
  it('distinguishes unrecognized input, a missing Apple ID and a Spotify link on each row', async () => {
    serveShows({ 7001: smallFeed('Read') });
    const { structured, notice, blocks } = await ask(podcastListEpisodes, {
      shows: ['7001', 'bad', '99999999', 'https://open.spotify.com/show/fake'],
    });
    const guidance = structured.feeds.map((feed) => feed.guidance);
    expect(guidance).toEqual([
      undefined,
      expect.stringMatching(/nothing was looked up/),
      expect.stringMatching(/Apple Podcasts ID 99999999/),
      expect.stringMatching(/not a feed URL.*Spotify/),
    ]);
    expect(tableRows(blocks).map((row) => row.Guidance?.text)).toEqual([
      'Not given',
      ...guidance.slice(1),
    ]);
    expect(notice).toMatch(/3 of 4 references.*guidance/);
  });

  it('each say how their feed was read, and one that was not costs only itself', async () => {
    const served = serveShows({
      7001: smallFeed('Read'),
      7002: { status: 503 },
      7003: smallFeed('Slow'),
      7004: TOO_LARGE,
      7005: CUT_OFF,
      7006: A_PAGE,
    });
    const shows = ['7001', '7002', '7003', '7004', '7005', '7006', '7999', 'The Hive Hour'];
    const { blocks, notice, structured } = await outlastRequest(served, feedUrl(7003), () =>
      ask(podcastListEpisodes, { shows }),
    );
    expect(structured.feeds.map(({ input, status }) => [input, status])).toEqual([
      ['7001', 'ok'],
      ['7002', 'unreachable'],
      ['7003', 'unreachable'],
      ['7004', 'too_large'],
      ['7005', 'truncated'],
      ['7006', 'not_a_feed'],
      ['7999', 'not_in_catalog'],
      ['The Hive Hour', 'not_in_catalog'],
    ]);
    // An unread feed gives no counts: a zero would say that it was read.
    expect(structured.feeds[1]).toEqual({
      feed_id: 7002,
      feed_url: feedUrl(7002),
      http_status: 503,
      input: '7002',
      status: 'unreachable',
      title: 'Down',
    });
    // Nor an HTTP status where the host gave no answer.
    expect(structured.feeds.map((feed) => 'http_status' in feed).indexOf(true, 2)).toBe(-1);
    expect(structured.feeds[6]).toEqual({
      input: '7999',
      status: 'not_in_catalog',
      guidance: expect.stringMatching(/feed ID 7999/),
    });
    expect(structured.episodes.map(({ episode }) => episode)).toEqual(['7001/g1']);
    expect(structured.total).toBe(1);

    expect(notice).toMatch(/^2 of 8 references matched no show .*2026-12-19.*podcast_search_shows/);
    expect(notice).toMatch(/5 feeds could not be read, so any matching episodes there are missing/);
    for (const id of [7002, 7003, 7004, 7005, 7006]) expect(notice).toContain(`feed ${id} (`);
    expect(notice).toMatch(/again in a minute for feed 7002, feed 7003, feed 7005; that will not/);
    expect(notice).not.toMatch(/No episode matches/);

    const rows = tableRows(blocks);
    expect(rows.map((row) => row.Status?.text)).toEqual([
      'ok',
      'unreachable, HTTP 503',
      ...structured.feeds.slice(2).map(({ status }) => status),
    ]);
    expect(rows.map((row) => row.Matches?.text)).toEqual(['1', ...Array(7).fill('Not given')]);
  });

  it('are not waited for again when none of the unread ones can answer', async () => {
    serveShows({ 7001: smallFeed('Read'), 7002: TOO_LARGE });
    const { notice } = await ask(podcastListEpisodes, { shows: ['7001', '7002'] });
    expect(notice).toMatch(/^1 feed could not be read.*feed 7002 \(.*50 MB/);
    expect(notice).not.toMatch(/\bcall again\b/i);
  });

  it('that no catalog entry names are an empty answer, not a failure', async () => {
    serveShows({ 7001: { status: 503 } });
    const unknown = await ask(podcastListEpisodes, {
      shows: ['https://open.spotify.com/show/0123456789abcdefABCDEF', '7999'],
    });
    expect(unknown.structured).toMatchObject({ deferred: [], episodes: [], total: 0 });
    expect(unknown.structured.feeds.map(({ status }) => status)).toEqual([
      'not_in_catalog',
      'not_in_catalog',
    ]);
    expect(unknown.notice).toMatch(/^2 of 2 references matched no show/);
    expect(unknown.notice).not.toMatch(/No episode|no episodes/);

    // One unknown and one unread: neither says that nothing was released.
    const mixed = await ask(podcastListEpisodes, { shows: ['7001', '7999'] });
    expect(mixed.structured.feeds.map(({ status }) => status)).toEqual([
      'unreachable',
      'not_in_catalog',
    ]);
    expect(mixed.notice).toMatch(/1 of 2 references matched no show.*1 feed could not be read/);
    expect(mixed.notice).not.toMatch(/No episode|no episodes/);
  });

  it('are listed once when two references name the same one', async () => {
    serveShows({ 7001: smallFeed('One'), 7002: smallFeed('Two') });
    const { notice, structured } = await ask(podcastListEpisodes, {
      shows: [feedUrl(7001), '7002', '7001', '7001', 'https://podcastindex.org/podcast/7001'],
    });
    expect(structured.feeds.map(({ input, matches }) => [input, matches])).toEqual([
      [feedUrl(7001), 1],
      ['7002', 1],
    ]);
    expect(structured.total).toBe(2);
    expect(structured.episodes).toHaveLength(2);
    // The repeated `7001` was dropped as text, before anything was looked up.
    expect(notice).toMatch(/^2 references name a show that an earlier one names/);
  });

  it('each say when they last published, in a call that asks for one row', async () => {
    serveShows({
      // In no order, and with an episode that has no date.
      7001: rss(item('b', { day: '2024-01-02' }) + item('c') + item('a', { day: '2024-02-03' })),
      7002: rss(item('a', { day: '2019-05-06' })),
      7003: rss(item('a')),
      7004: { status: 503 },
    });
    const { blocks, structured } = await ask(podcastListEpisodes, {
      limit: 1,
      shows: ['7001', '7002', '7003', '7004'],
    });
    expect(structured.episodes).toHaveLength(1);
    const newest = ['2024-02-03', '2019-05-06', undefined, undefined];
    expect(structured.feeds.map((row) => row.newest_in_feed)).toEqual(newest);
    expect(tableRows(blocks).map((row) => row.Newest?.text)).toEqual(
      newest.map((day) => day ?? 'Not given'),
    );
  });

  it('past the 25th are left for a call that sends them as they came back', async () => {
    const ids = Array.from({ length: 27 }, (_, index) => 7_001 + index);
    const { host } = serveShows(Object.fromEntries(ids.map((id) => [id, smallFeed(`Show ${id}`)])));
    const shows = [...ids.map(String), feedUrl(7001)];
    const first = await ask(podcastListEpisodes, { limit: 1, shows });
    expect(first.structured.feeds.map(({ feed_id }) => feed_id)).toEqual(ids.slice(0, 25));
    expect(first.structured.deferred).toEqual(['7026', '7027', feedUrl(7001)]);
    expect(first.notice).toMatch(/first 25 references .*\bshows\b.*\b3 in deferred/);
    expect(first.blocks.at(-1)).toMatchObject({
      kind: 'paragraph',
      lines: [{ codes: ['7026', '7027', feedUrl(7001)] }],
    });
    expect(host.count).toBe(25);

    const rest = await ask(podcastListEpisodes, { shows: first.structured.deferred });
    expect(rest.structured.feeds.map(({ feed_id }) => feed_id)).toEqual([7026, 7027, 7001]);
    expect(rest.structured.deferred).toEqual([]);
    expect(rest.notice).toBeUndefined();
  });

  it('of which only a deferred one has an accepted form are no failure', async () => {
    const { host } = serveShows({});
    const names = Array.from({ length: 25 }, (_, index) => `The Hive Hour ${index}`);
    const { structured } = await ask(podcastListEpisodes, { shows: [...names, '7001'] });
    expect(structured.feeds.map(({ status }) => status)).toEqual(Array(25).fill('not_in_catalog'));
    expect(structured.deferred).toEqual(['7001']);
    expect(host.count).toBe(0);
  });

  it('are read from an older copy when their feed fails', async () => {
    const { clock } = serveShows({
      7001: [smallFeed('One'), { status: 503 }],
      7002: [smallFeed('Two'), smallFeed('Two')],
    });
    const shows = ['7001', '7002'];
    const fresh = await ask(podcastListEpisodes, { shows });
    expect(fresh.notice).toBeUndefined();
    clock.nowMs += 16 * 60_000;
    const { notice, structured } = await ask(podcastListEpisodes, { shows });
    expect(structured.feeds).toMatchObject([
      { matches: 1, read_at: '2024-03-05T12:00:00Z', status: 'stale' },
      { matches: 1, read_at: '2024-03-05T12:16:00Z', status: 'ok' },
    ]);
    expect(structured.total).toBe(2);
    expect(notice).toMatch(
      /^One feed could not be read just now.*feed 7001 at 2024-03-05T12:00:00Z/,
    );
    expect(notice).not.toContain('7002');
  });
});

describe('pages', () => {
  /** Nine dated episodes and an undated one per show, no two of one date. */
  const DAYS = Array.from({ length: 27 }, (_, index) =>
    new Date(Date.UTC(2024, 0, 1 + index)).toISOString().slice(0, 10),
  );
  const daysOf = (show: number) => DAYS.filter((_, index) => index % 3 === show);
  const feedOf = (show: number) =>
    rss(
      item('undated') +
        daysOf(show)
          .map((day) => item(`e/${day}`, { day }))
          .join(''),
    );
  const serve = () => serveShows({ 7001: feedOf(0), 7002: feedOf(1), 7003: feedOf(2) });
  const showOf = (day: string) => 7_001 + (DAYS.indexOf(day) % 3);

  type Page = z.output<typeof podcastListEpisodes.output>;

  async function follow(input: { limit: number; order: 'newest' | 'oldest'; shows: string[] }) {
    const rows: string[] = [];
    const starts: number[] = [];
    for (let offset: number | undefined = 0; offset !== undefined; ) {
      starts.push(offset);
      const page: Page = (await ask(podcastListEpisodes, { ...input, offset })).structured;
      expect(page.episodes.length).toBeLessThanOrEqual(input.limit);
      rows.push(...page.episodes.map(({ episode }) => episode));
      offset = page.next_offset;
    }
    return { rows, starts };
  }

  it('give every episode of several feeds once, by date, with the undated last', async () => {
    await serve();
    const shows = ['7001', '7002', '7003'];
    const undated = shows.map((id) => `${id}/undated`);
    const dated = DAYS.map((day) => `${showOf(day)}/e/${day}`);
    const oldest = await follow({ limit: 7, order: 'oldest', shows });
    expect(oldest).toEqual({ rows: [...dated, ...undated], starts: [0, 7, 14, 21, 28] });
    const newest = await follow({ limit: 10, order: 'newest', shows });
    // Thirty rows are three pages of ten, and the third says it is the last.
    expect(newest).toEqual({ rows: [...dated.toReversed(), ...undated], starts: [0, 10, 20] });
  });

  it('give every episode of one feed once', async () => {
    await serve();
    const dated = daysOf(1).map((day) => `7002/e/${day}`);
    const { rows, starts } = await follow({ limit: 3, order: 'newest', shows: ['7002'] });
    expect(rows).toEqual([...dated.toReversed(), '7002/undated']);
    expect(starts).toEqual([0, 3, 6, 9]);
  });

  it.each([
    ['one feed', ['7001'], 9, 10, 9],
    ['several', ['7001', '7002', '7003'], 9, 30, 27],
    ['full pages', ['7001', '7002', '7003'], 10, 30, 20],
  ])('past the end of %s are empty and lead back', async (_name, shows, limit, total, last) => {
    serve();
    for (const offset of [total, total + 1, 1e15]) {
      const { blocks, notice, structured } = await ask(podcastListEpisodes, {
        limit,
        offset,
        shows,
      });
      expect(structured).toMatchObject({ episodes: [], total });
      expect(structured).not.toHaveProperty('next_offset');
      expect(notice).toContain(`Offset ${offset} is past`);
      expect(notice).toContain(`offset ${last}.`);
      expect(notice).not.toMatch(/No episode matches/);
      expect(textOf(blocks)).not.toContain('next offset');
    }
    const { structured } = await ask(podcastListEpisodes, { limit, offset: last, shows });
    expect(structured.episodes).toHaveLength(total - last);
  });

  it('refuse an offset below zero or between two rows', async () => {
    await serve();
    for (const offset of [-1, 1.5]) {
      const failure = await askInVain(podcastListEpisodes, { offset, shows: ['7001'] });
      expect(failure).toMatchObject({ code: INVALID_PARAMS });
      expect(failure.message).toContain('offset');
    }
  });
});

describe('the page size', () => {
  const long = rss(Array.from({ length: 1_260 }, (_, index) => item(`g${index}`)).join(''));

  /** The tool and the services under it as a server with this variable has them. */
  async function load(clamp: string) {
    vi.stubEnv('PODCAST_INDEX_CLAMP_LIMITS', clamp);
    vi.resetModules();
    const [{ podcastListEpisodes: tool }, helpers] = await Promise.all([
      import('@/mcp-server/tools/definitions/podcast-list-episodes.tool.js'),
      import('../helpers/live-tools.js'),
    ]);
    await helpers.serveOwnShows({ 7001: long });
    return {
      count: async (limit?: number) => {
        const { notice, structured } = await helpers.ask(tool, {
          shows: ['7001'],
          ...(limit !== undefined && { limit }),
        });
        return { next: structured.next_offset, notice, rows: structured.episodes.length };
      },
      refused: (limit: number) => helpers.askInVain(tool, { limit, shows: ['7001'] }),
    };
  }

  it.each(['true', 'false'])('is 25, and 1,250 at most, with the switch %s', async (clamp) => {
    const { count, refused } = await load(clamp);
    expect(await count()).toEqual({ next: 25, notice: undefined, rows: 25 });
    expect(await count(1_250)).toEqual({ next: 1_250, notice: undefined, rows: 1_250 });
    expect(await refused(0)).toMatchObject({ code: INVALID_PARAMS });
  });

  it('is reduced to the maximum, and says so', async () => {
    const { count } = await load('true');
    for (const limit of [1_251, 1e300]) {
      const { next, notice, rows } = await count(limit);
      expect([next, rows]).toEqual([1_250, 1_250]);
      expect(notice).toContain(`limit ${limit} is above`);
      expect(notice).toMatch(/1,250 was applied\. .*next_offset/);
    }
  });

  it('is refused above the maximum when the switch is off', async () => {
    const { refused } = await load('false');
    const failure = await refused(1_251);
    expect(failure.code).toBe(INVALID_PARAMS);
    expect(failure.message).toMatch(/limit/);
    expect(failure.message).toMatch(/1,?250/);
  });
});

describe('filters', () => {
  const feed = rss(
    [
      '<title>Hive Hour</title>',
      item('new', {
        day: '2024-02-01',
        rest: '<podcast:person role="guest">Mara Quill</podcast:person>',
        title: 'Wax moths',
      }),
      item('mid', {
        day: '2024-01-31',
        rest: `<itunes:season>2</itunes:season><itunes:episodeType>bonus</itunes:episodeType><description>&lt;p&gt;Honey from the roof.&lt;/p&gt;</description>${transcriptLink('https://t.example/mid.vtt', 'text/vtt', 'en-GB')}`,
        title: 'Rooftop honey',
      }),
      item('old', {
        day: '2023-12-31',
        rest: '<itunes:season>2</itunes:season><itunes:episodeType>full</itunes:episodeType>',
        title: 'First frost',
      }),
      item('undated', { title: 'Honey, undated' }),
    ].join(''),
  );
  type Filter = Omit<z.input<typeof podcastListEpisodes.input>, 'shows'>;

  it.each<[string, Filter, string[]]>([
    ['since a day', { since: '2024-01-31' }, ['new', 'mid']],
    ['since a year', { since: '2024' }, ['new', 'mid']],
    ['until the last moment of a day', { until: '2024-01-31' }, ['mid', 'old']],
    ['until the last day of a month', { until: '2024-01' }, ['mid', 'old']],
    ['until the last day of a year', { until: '2023' }, ['old']],
    ['season', { season: 2 }, ['mid', 'old']],
    ['type full, declared or not', { type: 'full' }, ['new', 'old', 'undated']],
    ['type bonus', { type: 'bonus' }, ['mid']],
    ['with a transcript', { has_transcript: true }, ['mid']],
    ['without one', { has_transcript: false }, ['new', 'old', 'undated']],
    ['query', { query: 'honey' }, ['mid', 'undated']],
    ['query with an exclusion', { query: 'honey -roof' }, ['undated']],
    ['query over credits', { query: '"mara quill"' }, ['new']],
    ['query and season together', { query: 'frost', season: 2 }, ['old']],
    [
      'blanks, which are no filter',
      { query: ' ', since: '', until: ' ' },
      ['new', 'mid', 'old', 'undated'],
    ],
  ])('list the episodes %s', async (_name, filter, expected) => {
    serveShows({ 7001: feed });
    const { structured } = await ask(podcastListEpisodes, { shows: ['7001'], ...filter });
    expect(structured.episodes.map(({ episode }) => episode)).toEqual(
      expected.map((guid) => `7001/${guid}`),
    );
    expect(structured.total).toBe(expected.length);
    // What the feed holds does not depend on what was asked of it.
    expect(structured.feeds[0]).toMatchObject({
      episodes_in_feed: 4,
      episodes_with_chapters: 0,
      episodes_with_transcript: 1,
      matches: expected.length,
      newest_in_feed: '2024-02-01',
      oldest_in_feed: '2023-12-31',
    });
  });

  it('say where the words of a query were found', async () => {
    serveShows({ 7001: feed });
    const found = async (query: string) => {
      const { blocks, structured } = await ask(podcastListEpisodes, { query, shows: ['7001'] });
      const [first] = structured.episodes;
      const matched = /^Matched in: (.*)$/m.exec(textOf(blocks))?.[1]?.split(', ');
      expect(matched).toEqual(first?.matched_in);
      return first?.matched_in;
    };
    expect(await found('honey roof')).toEqual(['title', 'notes']);
    expect(await found('mara')).toEqual(['people']);
    expect(await found('-honey')).toBeUndefined();
  });

  it('say how many undated episodes a date left out', async () => {
    serveShows({ 7001: feed });
    const some = await ask(podcastListEpisodes, { shows: ['7001'], since: '2024' });
    expect(some.notice).toMatch(/^1 episode without a date was left out/);
    const none = await ask(podcastListEpisodes, { season: 2, shows: ['7001'], since: '2024' });
    expect(none.structured.total).toBe(1);
    expect(none.notice).toBeUndefined();
  });
});

describe('an answer without episodes', () => {
  const withTranscript = item('a', {
    day: '2022-05-01',
    rest: transcriptLink('https://t.example/a.vtt', 'text/vtt'),
    title: 'Smoke',
  });

  it('says what was searched, and where else to look', async () => {
    serveShows({
      7001: rss(withTranscript + item('b', { day: '2022-04-01', title: 'Hive tools' })),
      7002: rss(item('c', { day: '2023-01-01', title: 'Bee suits' })),
    });
    const { notice, structured } = await ask(podcastListEpisodes, {
      query: 'pollen',
      season: 3,
      shows: ['7001', '7002'],
      type: 'trailer',
    });
    expect(structured).toMatchObject({ episodes: [], total: 0 });
    expect(structured.feeds.map(({ matches }) => matches)).toEqual([0, 0]);
    expect(notice).toMatch(/3 episodes in 2 feeds were searched, the oldest from 2022-04-01/);
    expect(notice).toMatch(/without one or more of season, type\./);
    expect(notice).toMatch(/not against what was said/);
    expect(notice).toMatch(
      /1 episode has a transcript.*has_transcript.*podcast_search_transcripts/,
    );
  });

  it('does not offer a transcript search when there is nothing to search', async () => {
    serveShows({ 7001: rss(item('b', { title: 'Hive tools' })) });
    const { notice } = await ask(podcastListEpisodes, { query: 'pollen', shows: ['7001'] });
    expect(notice).toMatch(/1 episode in 1 feed was searched; older/);
    expect(notice).toMatch(/None of these episodes has a transcript/);
    expect(notice).not.toMatch(/podcast_search_transcripts|Search again without/);
  });

  it('does not speak of a query when there was none', async () => {
    serveShows({ 7001: rss(withTranscript) });
    const { notice } = await ask(podcastListEpisodes, { has_transcript: false, shows: ['7001'] });
    expect(notice).toMatch(/No episode matches.*without has_transcript\.$/);
  });

  it('does not name a filter that was sent empty', async () => {
    serveShows({ 7001: rss(withTranscript) });
    const { notice } = await ask(podcastListEpisodes, {
      query: 'pollen',
      shows: ['7001'],
      since: '',
      until: '  ',
    });
    expect(notice).toMatch(/No episode matches/);
    expect(notice).not.toMatch(/Search again without/);
  });

  it('says when the feeds list nothing at all', async () => {
    serveShows({ 7001: rss('<title>Empty</title>'), 7002: rss('') });
    const one = await ask(podcastListEpisodes, { shows: ['7001'] });
    expect(one.structured.feeds[0]).toMatchObject({
      episodes_in_feed: 0,
      matches: 0,
      status: 'ok',
    });
    expect(one.structured.feeds[0]).not.toHaveProperty('newest_in_feed');
    expect(one.structured.feeds[0]).not.toHaveProperty('oldest_in_feed');
    expect(tableRows(one.blocks)[0]).toMatchObject({
      Newest: { text: 'Not given' },
      Oldest: { text: 'Not given' },
    });
    expect(one.notice).toMatch(/^The feed lists no episodes at all\.$/);
    const two = await ask(podcastListEpisodes, { query: 'x', shows: ['7001', '7002'] });
    expect(two.notice).toMatch(/^The 2 feeds read list no episodes at all\.$/);
  });
});

it('says how it read a query that is not as written', async () => {
  serveShows({ 7001: smallFeed('One') });
  const { notice } = await ask(podcastListEpisodes, { query: '-moth OR', shows: ['7001'] });
  expect(notice).toMatch(/\bOR\b/);
});

describe('a word of the query', () => {
  const find = async (query: string) => {
    serveShows({
      7001: rss(
        item('forms', { day: '2024-03-01', title: 'For beekeepers' }) +
          item('letters', { day: '2024-02-01', title: 'Mała Straße Q&A' }) +
          item('star', { day: '2024-01-01', title: 'Sh*t beekeep say' }),
      ),
    });
    const { blocks, notice, structured } = await ask(podcastListEpisodes, {
      query,
      shows: ['7001'],
    });
    const text = textOf(blocks);
    return { ids: structured.episodes.map(({ episode }) => episode), notice, text };
  };

  it('matches only in the form typed, as the description says, until the forms are joined', async () => {
    expect((await find('beekeeper')).ids).toEqual([]);
    expect((await find('beekeeper OR beekeepers')).ids).toEqual(['7001/forms']);
  });

  it('that ends in * is said to be no wildcard, found or not', async () => {
    const says =
      'A * is not a wildcard: join the forms of a word with OR, or give each its own minus.';
    const found = await find('beekeep*');
    expect(found.ids).toEqual(['7001/star']);
    expect(found.notice).toBe(says);
    const missed = await find('keep*');
    expect(missed.ids).toEqual([]);
    expect(missed.notice).toMatch(/^A \* is not a wildcard: .* No episode matches\. /);
    // One inside a word is punctuation.
    expect(await find('sh*t')).toMatchObject({ ids: ['7001/star'], notice: undefined });
  });

  it.each(['Mała', 'mala', 'STRASSE', 'Straße', '"q and a"', '"q&a"'])(
    'finds the episode, and shows its title as published: %s',
    async (query) => {
      const { ids, notice, text } = await find(query);
      expect(ids).toEqual(['7001/letters']);
      expect(notice).toBeUndefined();
      expect(text).toContain('Mała Straße Q&A');
    },
  );

  it('reads capital NOT as a word across all feeds when any read feed has a matching episode title', async () => {
    const epTitle =
      "Moment 177: You're NOT Lazy! This Is The REAL Reason You Procrastinate: The Performance Doctor";
    serveShows({
      7001: rss(
        item('lazy', { day: '2024-03-02', title: epTitle }) +
          item('other1', { day: '2024-03-01', title: "You're Busy Today" }),
      ),
      7002: rss(
        item('lower', { day: '2024-03-03', title: "You're not lazy, just tired" }) +
          item('other2', { day: '2024-02-28', title: "You're Still Going" }),
      ),
      7003: { status: 503 },
    });

    const single = await ask(podcastListEpisodes, {
      query: "You're NOT Lazy",
      shows: ['7001'],
    });
    expect(single.structured.episodes.map(({ episode }) => episode)).toEqual(['7001/lazy']);
    expect(single.notice).toBe(
      'A matching episode title contains NOT, so NOT was searched for as a word. To leave a word out, put - before it.',
    );

    // Multi-feed: feed 7001 triggers asTitle, so feed 7002 also uses asTitle and feed 7003 stays unread.
    const multi = await ask(podcastListEpisodes, {
      query: "You're NOT Lazy",
      shows: ['7001', '7002', '7003'],
    });
    expect(multi.structured.episodes.map(({ episode }) => episode)).toEqual([
      '7002/lower',
      '7001/lazy',
    ]);
    expect(multi.structured.feeds.map(({ status }) => status)).toEqual(['ok', 'ok', 'unreachable']);
    expect(multi.notice).toMatch(
      /^A matching episode title contains NOT, so NOT was searched for as a word\. To leave a word out, put - before it\./,
    );
    expect(multi.notice).toMatch(/1 feed could not be read/);

    // Genuine exclusion when no episode title has capital NOT before the negated word.
    const genuine = await ask(podcastListEpisodes, {
      query: "You're NOT Lazy",
      shows: ['7002'],
    });
    expect(genuine.structured.episodes.map(({ episode }) => episode)).toEqual(['7002/other2']);
    expect(genuine.notice).toMatch(/^NOT was read as a minus on the term after it\./);

    // All-caps NOT, Unicode dash, and lowercase or notices all surface on podcast_list_episodes.
    const allCaps = await ask(podcastListEpisodes, { query: 'NBA NOT WNBA', shows: ['7001'] });
    expect(allCaps.notice).toMatch(
      /^NOT was searched for as a word because the query is all capitals\. To leave a word out, put - before it\./,
    );
    const unicodeDash = await ask(podcastListEpisodes, {
      query: "You're −Lazy",
      shows: ['7001'],
    });
    expect(unicodeDash.structured.episodes.map(({ episode }) => episode)).toEqual(['7001/other1']);
    expect(unicodeDash.notice).toBe(
      'A dash before a term was read as - to exclude it. To search for the term instead, put a space after the dash or quote it.',
    );
    const lowerOr = await ask(podcastListEpisodes, {
      query: 'busy or lazy',
      shows: ['7001'],
    });
    expect(lowerOr.notice).toMatch(
      /^Lowercase "or" was searched for as a word; uppercase OR joins alternatives\./,
    );
  });
});

describe('both surfaces', () => {
  it('carry the same episodes and feeds, whatever the publisher wrote', async () => {
    const link = 'https://e.example/a|b\\c?x=<1>&y=(2)';
    const feed = rss(
      `<title>${xml(HOSTILE[0])}</title>${HOSTILE.map((text, index) =>
        item(`${text}/${index}`, {
          day: `2024-01-${String(index + 10)}`,
          rest: [
            `<link>${xml(`${link}#${index}`)}</link>`,
            `<description>${xml(`<p>${xml(text)}</p><pre>\`\`\`\`\n${xml(text)}</pre>`)}</description>`,
            transcriptLink(`https://t.example/${index}`, `${text} type`, 'en'),
            `<itunes:duration>${index + 1_000}</itunes:duration>`,
            `<itunes:season>${index + 100}</itunes:season><itunes:episode>${index + 2_000}</itunes:episode>`,
            '<itunes:episodeType>bonus</itunes:episodeType>',
            `<itunes:explicit>${index % 2 === 0}</itunes:explicit>`,
          ].join(''),
          title: text,
        }),
      ).join('')}`,
    );
    serveShows({ 7001: { status: 404 }, 7002: feed });
    const url = 'https://nowhere.example/a|b?c=\\|d';
    const { blocks, structured } = await ask(podcastListEpisodes, {
      order: 'oldest',
      shows: ['7002', '7001', url, HOSTILE[0], HOSTILE[7]],
    });

    expect(structured.episodes.map(({ title }) => title)).toEqual([...HOSTILE]);
    expect(structured.episodes.map(({ episode }) => episode)).toEqual(
      HOSTILE.map((text, index) => `7002/${text}/${index}`),
    );
    expect(structured.episodes.map(({ page_url }) => page_url)).toEqual(
      HOSTILE.map((_, index) => `${link}#${index}`),
    );
    const shown = sections(blocks, 3);
    expect(shown).toHaveLength(HOSTILE.length);
    for (const [index, episode] of structured.episodes.entries()) {
      const section = shown[index] ?? [];
      expect(notShown(episode, section, ['excerpt']), HOSTILE[index]).toEqual([]);
      expect(section[0]).toMatchObject({ kind: 'heading', line: { text: episode.title } });
      expect(section[1]).toMatchObject({ lines: [{ codes: [episode.episode, '7002'] }, {}, {}] });
      const text = textOf(section);
      expect(text).toContain(`Explicit: ${episode.explicit ? 'yes' : 'no'}`);
      expect(text).toContain('Chapters: no');
    }

    const rows = tableRows(blocks);
    expect(rows.map((row) => row.Reference?.text)).toEqual([
      '7002',
      '7001',
      url,
      HOSTILE[0],
      HOSTILE[7],
    ]);
    expect(rows[0]).toMatchObject({
      Episodes: { text: String(HOSTILE.length) },
      Feed: { links: [{ label: 'Feed', url: feedUrl(7002) }] },
      'Feed ID': { codes: ['7002'] },
      Matches: { text: String(HOSTILE.length) },
      Newest: { text: '2024-01-24' },
      Oldest: { text: '2024-01-10' },
      'Read at': { text: '2024-03-05T12:00:00Z' },
      Show: { text: HOSTILE[0] },
      'With chapters': { text: '0' },
      'With transcript': { text: String(HOSTILE.length) },
    });
  });

  it('keep the address of a feed whole in the table', async () => {
    const { host } = serveShows({});
    host.serve(AWKWARD_URL, smallFeed('One'));
    const { blocks, structured } = await ask(podcastListEpisodes, { shows: ['7029'] });
    expect(structured.feeds[0]).toMatchObject({ feed_url: AWKWARD_URL, status: 'ok' });
    expect(tableRows(blocks)[0]?.Feed?.links).toEqual([{ label: 'Feed', url: AWKWARD_URL }]);
  });

  it('say of a bare episode that nothing was given', async () => {
    serveShows({ 7028: rss(item('bare')) });
    const { blocks, structured } = await ask(podcastListEpisodes, { shows: ['7028'] });
    expect(structured.episodes).toEqual([
      {
        episode: '7028/bare',
        feed_id: 7028,
        has_chapters: false,
        transcript_formats: [],
        transcript_languages: [],
      },
    ]);
    const text = textOf(sections(blocks, 3)[0] ?? []);
    for (const name of 'Published Duration Season Number Type Explicit Notes Show'.split(' ')) {
      expect(text, name).toMatch(new RegExp(`${name}: Not given`));
    }
    expect(text).toMatch(/^Not given\n/);
    expect(text).toContain('Transcripts: none');
    expect(text).toContain('Episode page: Not given');
  });

  it('name a transcript without a type, and languages none declares', async () => {
    const rest =
      transcriptLink('https://t.example/1') + transcriptLink('https://t.example/2', 'text/VTT');
    serveShows({ 7001: rss(item('g', { rest })) });
    const { blocks, structured } = await ask(podcastListEpisodes, { shows: ['7001'] });
    expect(structured.episodes[0]).toMatchObject({
      transcript_formats: ['not declared', 'text/vtt'],
      transcript_languages: [],
    });
    expect(textOf(blocks)).toContain('not declared, text/vtt (language not given)');
  });
});

it('takes no contact of an owner or author from a feed', async () => {
  const contact =
    '<itunes:owner><itunes:name>zqname</itunes:name><itunes:email>zqa@mail.example</itunes:email></itunes:owner><podcast:locked owner="zqb@mail.example">yes</podcast:locked><managingEditor>zqc@mail.example (zqname)</managingEditor><webMaster>zqd@mail.example</webMaster>';
  const rest =
    '<author>zqe@mail.example (zqname)</author><dc:creator>zqname</dc:creator><podcast:person href="mailto:zqf@mail.example">Mara Quill</podcast:person>';
  serveShows({
    7001: rss(contact + item('g', { rest, title: 'Smoke' })),
    7002: rss(contact + item('g', { rest })).slice(0, -20),
  });
  for (const query of [undefined, 'zqname', 'zqa']) {
    const input = { shows: ['7001', '7002'], ...(query && { query }) };
    const { blocks, logged, notice, structured } = await ask(podcastListEpisodes, input);
    expect(structured.total).toBe(query ? 0 : 1);
    expect(JSON.stringify([structured, blocks, notice, logged])).not.toMatch(/zq/);
  }
  const failure = await askInVain(podcastListEpisodes, { shows: ['7002'] });
  expect(JSON.stringify(failure)).not.toMatch(/zq/);
});

it('publishes whole numbers as plain integers', () => {
  expect(numbersIn(podcastListEpisodes.output)).toEqual({
    'feeds.replaced_by': { type: 'integer', minimum: 1 },
    ...plainIntegers(
      'episodes.feed_id',
      'total',
      'next_offset',
      'feeds.feed_id',
      'feeds.http_status',
      'feeds.episodes_in_feed',
      'feeds.episodes_with_transcript',
      'feeds.episodes_with_chapters',
      'feeds.matches',
    ),
    ...plainNumbers('episodes.duration_s', 'episodes.number', 'episodes.season'),
  });
});

describe('paged feeds (rel="next")', () => {
  it('omits has_more_pages and the More pages column for single-page feeds', async () => {
    serveShows({ 7001: smallFeed('Single') });
    const { blocks, notice, structured } = await ask(podcastListEpisodes, { shows: ['7001'] });
    expect(structured.feeds[0]).not.toHaveProperty('has_more_pages');
    expect(notice).toBeUndefined();
    expect(tableRows(blocks)[0]).not.toHaveProperty('More pages');
  });

  it('follows rel="next" across pages, stops on an empty last page, and searches older episodes', async () => {
    const p1 = feedUrl(7001);
    const p2 = `${p1}?before=727824955`;
    const p3 = `${p1}?before=200448185`;
    const { host } = serveShows({
      7001: rss(
        `<title>Auf ein Bier</title><language>de</language><atom:link href="${p1}" rel="self" type="application/rss+xml"/><atom:link href="${p2}" rel="next" type="application/rss+xml"/>${item('ep-2', { day: '2024-12-14', title: 'Neu' })}`,
      ),
    });
    host.serve(
      p2,
      rss(
        `<title>Auf ein Bier</title><atom:link href="${p3}" rel="next" type="application/rss+xml"/>${item('ep-1', { day: '2017-04-12', title: 'Alt' })}`,
      ),
    );
    host.serve(p3, rss('<title>Auf ein Bier</title>'));

    const { blocks, notice, structured } = await ask(podcastListEpisodes, {
      shows: ['7001'],
      until: '2018',
    });
    expect(host.count).toBe(3);
    expect(structured.episodes.map(({ episode }) => episode)).toEqual(['7001/ep-1']);
    expect(structured.total).toBe(1);
    expect(structured.feeds[0]).toMatchObject({
      episodes_in_feed: 2,
      matches: 1,
      newest_in_feed: '2024-12-14',
      oldest_in_feed: '2017-04-12',
      status: 'ok',
    });
    expect(structured.feeds[0]).not.toHaveProperty('has_more_pages');
    expect(notice).toBeUndefined();
    expect(tableRows(blocks)[0]).not.toHaveProperty('More pages');
  });

  it('discloses unread linked pages in feeds[], content[], notice, and zero-match notice', async () => {
    const p2 = `${feedUrl(7001)}?page=2`;
    const { host } = serveShows({
      7001: rss(
        `<title>Paged</title><atom:link href="${p2}" rel="next"/>${item('ep-2', { day: '2024-04-02', title: 'Recent' })}`,
      ),
      7002: smallFeed('Single'),
    });
    host.serve(p2, { status: 404 });

    const matched = await ask(podcastListEpisodes, { shows: ['7001', '7002'] });
    expect(host.count).toBe(3);
    expect(matched.structured.feeds[0]).toMatchObject({
      episodes_in_feed: 1,
      has_more_pages: true,
      oldest_in_feed: '2024-04-02',
      status: 'ok',
    });
    expect(matched.structured.feeds[1]).not.toHaveProperty('has_more_pages');
    expect(matched.notice).toMatch(/feed 7001 \(reached 2024-04-02\)/);
    expect(matched.notice).toMatch(/total and offset pages/i);
    expect(tableRows(matched.blocks).map((row) => row['More pages']?.text)).toEqual(['yes', 'no']);

    const empty = await ask(podcastListEpisodes, { shows: ['7001'], until: '2020' });
    expect(empty.structured.total).toBe(0);
    expect(empty.notice).toMatch(/linked pages were not read/i);
    expect(empty.notice).not.toMatch(/older ones may no longer be listed/i);
  });

  it('cancels instead of returning partial pages when the caller aborts during page 2', async () => {
    const p2 = `${feedUrl(7001)}?page=2`;
    const { host } = serveShows({
      7001: rss(`<atom:link href="${p2}" rel="next"/>${item('ep-1', { day: '2024-04-02' })}`),
    });
    host.serve(p2, rss(item('ep-2', { day: '2024-04-01' })));
    host.hold(p2);
    const caller = new AbortController();
    const calling = askInVain(
      podcastListEpisodes,
      { shows: ['7001'] },
      { context: { signal: caller.signal } },
    );
    await host.arrived(1, p2);
    caller.abort();
    const failure = await calling;
    expect(failure.code).toBe(-32_011);
  });
});
