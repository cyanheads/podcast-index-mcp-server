/**
 * @fileoverview `podcast_get_shows` through its real handler and the catalog's worker threads, as
 * it answers from the catalog alone: every way to name a show, the ways to miss one, feeds that
 * share an identifier, and every failure it declares. `feed_details` is tested with the feeds.
 * @module tests/integration/podcast-get-shows.int.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { podcastGetShows } from '@/mcp-server/tools/definitions/podcast-get-shows.tool.js';
import { CatalogModel, NEW_YEAR } from '../helpers/catalog-model.js';
import { readLookups } from '../helpers/catalog-text.js';
import { catalogWorkers } from '../helpers/catalog-workers.js';
import { fakeDeadlines } from '../helpers/deadlines.js';
import { HOSTILE_SHOWS, namesRead } from '../helpers/hostile-shows.js';
import { numbersIn } from '../helpers/output-schemas.js';
import {
  OWNER_DOMAIN_MARK,
  OWNER_MARK,
  SOURCE_SHOWS,
  sourceShow,
} from '../helpers/source-catalog.js';
import { temporaryDirectory } from '../helpers/temporary-directory.js';
import {
  blocksOf,
  failCall,
  failTool,
  reasonsOf,
  runTool,
  serveCatalog,
  serveDirectory,
  serveTogether,
} from '../helpers/tool-calls.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/catalog-workers.js')).withCatalogWorkers(await original()),
);

afterEach(() => {
  vi.restoreAllMocks();
  catalogWorkers.reset();
});

const getShows = (shows: string[]) => runTool(podcastGetShows, { shows });
const model = new CatalogModel({ shows: SOURCE_SHOWS });

it('without a catalog, says how to build one', async () => {
  serveDirectory(temporaryDirectory());
  const { code, data } = await failTool(podcastGetShows, { shows: ['201'] });
  expect(code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  expect(data.reason).toBe('catalog_not_ready');
  expect(data).not.toHaveProperty('retryable');
  expect(data.recovery.hint).toMatch(/\bmirror init\b.*podcast_list_reference\b.*\bcoverage\b/);
});

it('calls no show a copy of a feed that was listed after it, unless an Apple ID says so', async () => {
  const publisher = sourceShow({ id: 1, title: 'Garden Air', createdOn: NEW_YEAR - 86_400 });
  const repost = sourceShow({ id: 2, title: 'Garden Air', createdOn: NEW_YEAR, itunesId: '' });
  for (const [basis, copyOf] of [
    ['first_stored', undefined],
    ['itunes_id', { feed_id: 2, title: 'Garden Air', confidence: 0.75 }],
  ] as const) {
    await serveCatalog({
      shows: [publisher, repost],
      lookalikes: [{ a: 2, b: 1, basis, confidence: 0.75, label: 'copy' }],
    });
    const result = await getShows(['1', '2']);
    const copies = result.structured.results.map(({ show }) => show?.copy_of);
    expect(copies, basis).toEqual([copyOf, undefined]);
    expect(result.text.includes('Likely copy of'), basis).toBe(copyOf !== undefined);
    expect(readLookups(blocksOf(result))).toEqual(result.structured);
  }
});

it('publishes whole numbers as plain integers, without the range of a double', () => {
  expect(numbersIn(podcastGetShows.output)).toEqual({
    'results.feed.episodes_in_feed': { type: 'integer' },
    'results.feed.http_status': { type: 'integer' },
    'results.next_other_offset': { type: 'integer' },
    'results.other_match_count': { type: 'integer' },
    'results.other_matches.feed_id': { type: 'integer' },
    'results.other_matches.newest_duration_s': { type: 'integer' },
    'results.replaced_by': { type: 'integer', minimum: 1 },
    'results.show.newest_duration_s': { type: 'integer' },
    'results.show.apple_id': { type: 'integer' },
    'results.show.copy_of.confidence': { type: 'number' },
    'results.show.copy_of.feed_id': { type: 'integer' },
    'results.show.episode_count': { type: 'integer' },
    'results.show.feed_id': { type: 'integer' },
    'results.show.popularity': { type: 'integer' },
    'results.show.recommended_by': { type: 'integer' },
    feed_details_deferred: { type: 'integer' },
  });
});

describe('over the made-up shows', () => {
  serveTogether({ shows: [...HOSTILE_SHOWS, ...SOURCE_SHOWS] });

  // Feed 201, Hive Hour: Apple ID 1500000201, and a GUID that ends in 201 as hexadecimal.
  it.each([
    ['201', 'feed_id'],
    ['https://podcastindex.org/podcast/201', 'feed_id'],
    ['1500000201', 'apple_id'],
    ['id1500000201', 'apple_id'],
    ['https://podcasts.apple.com/us/podcast/hive-hour/id1500000201', 'apple_id'],
    ['https://itunes.apple.com/podcast?id=1500000201', 'apple_id'],
    ['0f1e2d3c-4b5a-5978-8695-0000000000c9', 'podcast_guid'],
    ['0F1E2D3C4B5A597886950000000000C9', 'podcast_guid'],
    ['urn:uuid:0f1e2d3c-4b5a-5978-8695-0000000000c9', 'podcast_guid'],
    ['https://feeds.example.com/201/feed.xml', 'feed_url'],
    ['http://FEEDS.example.com/201/feed.xml/#top', 'feed_url'],
    ['feeds.example.com/201/feed.xml', 'feed_url'],
  ])('finds a show by %s', async (input, matchedBy) => {
    const { structured } = await getShows([input]);
    expect(structured).toEqual({
      deferred: [],
      results: [{ input, found: true, matched_by: matchedBy, show: model.row(201).show }],
      snapshot_date: '2026-12-19',
    });
    expect(structured.results[0]?.show?.title).toBe('Hive Hour');
  });

  it('finds a show from an Apple Podcasts ?i= episode link and notes only the show was read', async () => {
    const input = 'https://podcasts.apple.com/us/podcast/hive-hour/id1500000201?i=1000';
    const result = await getShows([input]);
    expect(result.structured).toEqual({
      deferred: [],
      notice: expect.stringMatching(/only the show.*podcast_list_episodes/i),
      results: [{ input, found: true, matched_by: 'apple_id', show: model.row(201).show }],
      snapshot_date: '2026-12-19',
    });
    expect(readLookups(blocksOf(result))).toEqual(result.structured);
  });

  it('answers a miss of each kind with what was looked up, and where to look instead', async () => {
    const misses: [input: string, says: RegExp][] = [
      ['8999999', /feed ID 8999999\b/],
      ['1999999999', /Apple Podcasts ID 1999999999\b/],
      ['https://podcasts.apple.com/podcast/id1888888888', /Apple Podcasts ID 1888888888\b/],
      [
        'URN:UUID:11111111222233334444555555555ABC',
        /podcast GUID 11111111-2222-3333-4444-555555555abc\b/,
      ],
      ['https://feeds.example.com/none.xml', /\bfeed URL\b/],
      ['https://open.spotify.com/show/4rOoJ6Egrf8K2IrywzwOMk', /not a feed URL\b.*\bSpotify\b/],
      ['spotify:show:4rOoJ6Egrf8K2IrywzwOMk', /\bSpotify\b.*nothing was looked up/],
      ['https://www.youtube.com/@hivehour', /not a feed URL\b.*\bYouTube\b/],
      ['https://music.amazon.com/podcasts/1', /not a feed URL\b.*\bAmazon Music\b/],
      ['Hive `Hour` | <b>', /not a feed ID, podcast GUID, feed URL\b.*nothing was looked up/],
    ];
    const result = await getShows([...misses.map(([input]) => input), '201']);
    const { results, notice } = result.structured;
    for (const [index, [input, says]] of misses.entries()) {
      expect(results[index]).toEqual({ input, found: false, guidance: expect.any(String) });
      const guidance = results[index]?.guidance;
      expect(guidance, input).toMatch(says);
      expect(guidance, input).toMatch(/\bsnapshot of 2026-12-19\b.*\bpodcast_search_shows\b/);
    }
    expect(results[10]).toMatchObject({ found: true, show: { feed_id: 201 } });
    expect(notice).toMatch(/^10 of 11 references matched no show\b.*\bguidance\b/);
    expect(readLookups(blocksOf(result))).toEqual(result.structured);
  });

  it('gives the best-ranked of the feeds under one identifier, and lists the others', async () => {
    const result = await getShows(['id1600000301', 'feeds.example.com/shared/feed.xml']);
    const [apple, url] = result.structured.results;
    expect(apple).toEqual({
      input: 'id1600000301',
      found: true,
      matched_by: 'apple_id',
      show: model.row(301).show,
      other_match_count: 2,
      other_matches: [
        {
          feed_id: 302,
          title: 'Show 302',
          author: 'Studio 302',
          newest_episode: '2026-01-01',
          episodes_as_of: '2026-05-01',
        },
        { feed_id: 303, title: 'Show 303', author: 'Studio 303', newest_episode: '2026-01-01' },
      ],
    });
    expect(result.text).toContain('| newest 2026-01-01, as of 2026-05-01\n');
    expect(result.text).toContain('| newest 2026-01-01, as of not given\n');
    expect(url).toMatchObject({ show: { feed_id: 332 }, other_match_count: 1 });
    expect(url?.other_matches).toMatchObject([{ feed_id: 331 }]);
    expect(readLookups(blocksOf(result))).toEqual(result.structured);
  });

  it('counts all the feeds under one GUID, and lists 25', async () => {
    const result = await getShows(['0f1e2d3c-4b5a-5978-8695-00000000feed']);
    const [found] = result.structured.results;
    expect(found?.other_match_count).toBe(29);
    expect(found?.next_other_offset).toBe(25);
    expect(found?.other_matches).toHaveLength(25);
    expect(new Set(found?.other_matches?.map((other) => other.feed_id)).size).toBe(25);
    expect(readLookups(blocksOf(result))).toEqual(result.structured);
  });

  it('pages each reference independently and keeps the same preferred feed', async () => {
    const guid = '0f1e2d3c-4b5a-5978-8695-00000000feed';
    const shows = [guid, 'id1600000301', guid, 'feeds.example.com/shared/feed.xml', '201'];
    const ranked = model.rows
      .filter(({ source }) => source.podcastGuid === guid)
      .map(({ source }) => source.id);
    for (const offset of [1, 25, 29, 30, 1e30]) {
      const result = await runTool(podcastGetShows, { shows, other_offset: offset });
      const { results, notice } = result.structured;
      expect(results.map(({ show }) => show?.feed_id)).toEqual([ranked[0], 301, 332, 201]);
      expect(results[0]?.other_matches?.map(({ feed_id }) => feed_id)).toEqual(
        ranked.slice(1 + offset, 26 + offset),
      );
      expect(results[0]?.other_match_count).toBe(29);
      expect(results[0]?.next_other_offset).toBe(offset === 1 ? 26 : undefined);
      expect(results[1]?.other_matches?.map(({ feed_id }) => feed_id)).toEqual(
        offset === 1 ? [303] : [],
      );
      expect(results[2]?.other_matches).toEqual([]);
      expect(results[3]).not.toHaveProperty('other_matches');
      expect(notice).toMatch(/shared\/feed.xml.*1 other feed.*201.*0 other feeds/);
      if (offset >= 29) expect(notice).toMatch(/00feed.*29 other feeds/);
      expect(readLookups(blocksOf(result))).toEqual(result.structured);
    }
  });

  it.each([-1, 0.5])('rejects other_offset %s', async (other_offset) => {
    const error = await failCall(podcastGetShows, { shows: ['201'], other_offset });
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.message).toContain('other_offset');
    expect(error.message).not.toContain('Unrecognized key');
  });

  it('answers each reference to one show, and the same reference once', async () => {
    const { structured } = await getShows(['201', ' 201 ', 'id1500000201', '', '201', '512']);
    expect(structured.results.map(({ input, show }) => [input, show?.feed_id])).toEqual([
      ['201', 201],
      ['id1500000201', 201],
      ['512', 512],
    ]);
    expect(structured).not.toHaveProperty('notice');
    expect(structured.results[2]?.show?.copy_of).toEqual({
      feed_id: 511,
      title: 'Mirror Hive',
      confidence: 0.98,
    });
  });

  it('looks up 100, and gives the rest back to be sent next', async () => {
    const ids = SOURCE_SHOWS.map(({ id }) => id);
    const found: unknown[] = [];
    let shows = [...ids.map(String), 'Hive `Hour`', '8999999', '``|'];
    for (const [handled, left] of [
      [100, 103],
      [100, 3],
      [3, 0],
    ] as const) {
      const result = await getShows(shows);
      const { deferred, notice = '', results } = result.structured;
      expect(results).toHaveLength(handled);
      expect(deferred).toEqual(shows.slice(100));
      expect(deferred).toHaveLength(left);
      if (left > 0)
        expect(notice).toMatch(new RegExp(`\\bfirst 100\\b.*\\b${left} in deferred\\b`));
      else expect(notice).not.toContain('deferred');
      expect(readLookups(blocksOf(result))).toEqual(result.structured);
      found.push(...results.flatMap(({ show }) => (show ? [show] : [])));
      shows = deferred;
    }
    expect(found).toEqual(ids.map((id) => model.row(id).show));
  });

  it('carries hostile names on both surfaces as text, their references read', async () => {
    const result = await getShows(HOSTILE_SHOWS.map(({ id }) => String(id)));
    expect(readLookups(blocksOf(result))).toEqual(result.structured);
    expect(
      result.structured.results.map(({ show }) => ({ author: show?.author, title: show?.title })),
    ).toEqual(HOSTILE_SHOWS.map(namesRead));
  });

  describe('a failure', () => {
    it('has one of the reasons tested here', () => {
      expect(reasonsOf(podcastGetShows)).toEqual([
        'catalog_not_ready',
        'invalid_show_reference',
        'search_timed_out',
      ]);
    });

    it.each([
      ['words only', ['Hive Hour', 'spotify:show:1', '```']],
      ['blanks only', ['', ' \t ']],
    ])('for %s says what a reference looks like', async (_name, shows) => {
      const { code, data } = await failTool(podcastGetShows, { shows });
      expect(code).toBe(JsonRpcErrorCode.ValidationError);
      expect(data.reason).toBe('invalid_show_reference');
      expect(data).not.toHaveProperty('retryable');
      expect(data.recovery.hint).toMatch(/\bfeed ID, podcast GUID\b.*\bpodcast_search_shows\b/);
    });

    it('is none when only an entry past the hundredth is a reference', async () => {
      const words = Array.from({ length: 100 }, (_, i) => `word ${i}`);
      const { structured } = await getShows([...words, '201']);
      expect(structured.results.every(({ found }) => !found)).toBe(true);
      expect(structured.deferred).toEqual(['201']);
    });

    it('after ten seconds is worth another try', async () => {
      const deadlines = fakeDeadlines();
      catalogWorkers.hold('request');
      const failing = failTool(podcastGetShows, { shows: ['201'] });
      await catalogWorkers.held();
      deadlines.find(({ ms }) => ms === 10_000)?.pass();
      const { code, data } = await failing;
      expect(code).toBe(JsonRpcErrorCode.Timeout);
      expect(data).toMatchObject({ reason: 'search_timed_out', retryable: true });
      expect(data.recovery.hint).toMatch(/\bbusy\b.*\bagain\b/);
    });
  });

  it('tells nobody who owns a feed, in a result, a failure or the log', async () => {
    const results = [
      await getShows(SOURCE_SHOWS.slice(0, 100).map(({ id }) => String(id))),
      await getShows(SOURCE_SHOWS.slice(100).map(({ id }) => String(id))),
      await getShows(['id1600000301', '0f1e2d3c-4b5a-5978-8695-00000000feed', '8999999']),
      await failTool(podcastGetShows, { shows: ['Hive Hour'] }),
    ];
    expect(results[0]?.logged.length).toBeGreaterThan(0);
    const said = JSON.stringify(results);
    expect(said).not.toContain(OWNER_MARK);
    expect(said).not.toContain(OWNER_DOMAIN_MARK);
  });
});
