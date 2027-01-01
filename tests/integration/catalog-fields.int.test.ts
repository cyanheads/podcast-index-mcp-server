/**
 * @fileoverview Show keys, retired feed IDs and episode counts and lengths through the catalog and feed workers.
 * @module tests/integration/catalog-fields.int.test
 */
import { expect, it, vi } from 'vitest';
import { podcastGetRelatedShows as related } from '@/mcp-server/tools/definitions/podcast-get-related-shows.tool.js';
import { podcastGetShows as get } from '@/mcp-server/tools/definitions/podcast-get-shows.tool.js';
import { podcastListEpisodes as list } from '@/mcp-server/tools/definitions/podcast-list-episodes.tool.js';
import { podcastSearchShows as search } from '@/mcp-server/tools/definitions/podcast-search-shows.tool.js';
import { urlKey } from '@/services/catalog/schema.js';
import { readLookups, readRelated, readSearch } from '../helpers/catalog-text.js';
import { rss } from '../helpers/feeds.js';
import { expectLinearCost } from '../helpers/growth.js';
import { item, serveShows } from '../helpers/live-tools.js';
import { sourceShow } from '../helpers/source-catalog.js';
import { blocksOf, failTool, runTool, serveCatalog } from '../helpers/tool-calls.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/feed-workers.js')).withCatalogAndFeedWorkers(await original()),
);

it('processes incomplete escapes, UTF-8 and long runs in linear time', () => {
  for (const text of ['%A', 'é%aB', 'é', 'a\r\n']) {
    expectLinearCost((size) => `https://example.org/${text.repeat(size)}\n`, urlKey, 625);
  }
});

it('looks up a feed across escape spellings, preserving the current URL and alternate matches', async () => {
  const url = 'https://example.org/%d8%a8%20%20a?q=%c3%a9';
  const input = 'https://example.org/ب  a?q=é';
  await serveCatalog({
    shows: [
      sourceShow({ id: 1, url, newestEnclosureDuration: 600 }),
      sourceShow({ id: 2, originalUrl: input, newestEnclosureDuration: 601 }),
      sourceShow({ id: 3, url: 'https://example.org/ب  a' }),
    ],
    recommendations: [{ feedId: 2, sources: [{ feedId: 1 }] }],
  });
  const { host } = serveShows({});
  host.serve(url, rss(`<itunes:new-feed-url>${input}</itunes:new-feed-url>${item('a')}`));
  const result = await runTool(get, {
    shows: [input, 'https://example.org/ب  a?q=other', 'https://example.org/ب a?q=é'],
  });
  expect(result.structured.results).toMatchObject([
    {
      show: { feed_id: 1, feed_url: url, newest_duration_s: 600 },
      other_matches: [{ feed_id: 2, newest_duration_s: 601 }],
    },
    { show: { feed_id: 3 } },
    { found: false },
  ]);
  expect(result.text).toContain('(601 s)');
  expect(readLookups(blocksOf(result))).toEqual(result.structured);
  const links = await runTool(related, { shows: [input] });
  expect(links.structured.inputs[0]?.recommended_shows?.shows[0]?.newest_duration_s).toBe(601);
  expect(readRelated(blocksOf(links))).toEqual(links.structured);
  const details = await runTool(get, { shows: [input], feed_details: true });
  expect(details.structured.results[0]?.feed).toMatchObject({ status: 'ok' });
  expect(details.structured.results[0]?.feed).not.toHaveProperty('new_feed_url');
  const episodes = await runTool(list, { shows: [input, url] });
  expect(episodes.structured.feeds).toMatchObject([{ feed_id: 1 }]);
  expect(host.count).toBe(1);
});

it('suggests the terminal feed only on a feed-ID miss and never reads it', async () => {
  await serveCatalog({
    shows: [
      sourceShow({ id: 101, title: 'Noble Blood' }),
      sourceShow({ id: 102, title: null }),
      sourceShow({ id: 103 }),
    ],
    deadFeeds: '55,77\n66,101\n77,66\n78,102\n79,42\n80,81\n81,80\n82,83\n83,\n103,101\n',
  });
  const { host } = serveShows({});
  const shows = [
    '55',
    'https://podcastindex.org/podcast/77',
    '78',
    '79',
    '80',
    '82',
    'id55',
    'bad',
    '103',
  ];
  const lookup = await runTool(get, { shows });
  expect(lookup.structured.results.map((r) => r.replaced_by)).toEqual([
    101,
    101,
    102,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  expect(lookup.structured.results[0]).toMatchObject({
    found: false,
    guidance: expect.stringContaining('Noble Blood'),
  });
  expect(lookup.structured.results[2]?.guidance).toContain('Try feed 102 from');
  expect(lookup.structured.results.at(-1)?.show?.feed_id).toBe(103);
  expect(readLookups(blocksOf(lookup))).toEqual(lookup.structured);
  const links = await runTool(related, { shows });
  expect(links.structured.inputs[0]).toMatchObject({ found: false, replaced_by: 101 });
  expect(readRelated(blocksOf(links))).toEqual(links.structured);
  const retired = shows.slice(0, -1);
  const details = await runTool(get, { shows: retired, feed_details: true });
  expect(details.structured.results[0]).not.toHaveProperty('feed');
  const episodes = await runTool(list, { shows: retired });
  expect(episodes.structured.feeds[0]).toMatchObject({
    input: '55',
    status: 'not_in_catalog',
    replaced_by: 101,
  });
  expect(episodes.structured.feeds.at(-1)?.guidance).toContain('nothing was looked up');
  expect(episodes.text).toContain('Suggested replacement');
  expect(episodes.text).toContain('Noble Blood');
  expect(episodes.text).toContain('`101`');
  expect(host.count).toBe(0);
});

it('bounds catalog durations inclusively, respecting sparse and mistyped values', async () => {
  const values = [600, 601, 246, 86401, 0, -1, 1.5, '', 'not a number', null, 9007199254740993n];
  await serveCatalog({
    shows: values.map((newestEnclosureDuration, i) =>
      sourceShow({ id: i + 1, newestEnclosureDuration }),
    ),
  });
  const all = await runTool(search, {});
  expect(all.structured.shows.map((x) => x.newest_duration_s)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    86401,
    246,
    601,
    600,
  ]);
  expect(readSearch(blocksOf(all))).toEqual(all.structured);
  const ids = async (input: Parameters<typeof runTool<typeof search>>[1]) =>
    (await runTool(search, input)).structured.shows.map((s) => s.feed_id);
  expect(await ids({ max_minutes: 10 })).toEqual([3, 1]);
  expect(await ids({ min_minutes: 10 })).toEqual([4, 2, 1]);
  expect(await ids({ min_minutes: 4.1, max_minutes: 4.1 })).toEqual([3]);
  expect(
    await ids({
      min_minutes: 10,
      max_minutes: 10,
      query: 'Show',
      languages: ['en'],
      min_episodes: 1,
    }),
  ).toEqual([1]);
  expect(await ids({ max_minutes: 10, offset: 2 })).toEqual([]);
  expect(await ids({ min_minutes: 0, limit: 1 })).toEqual([4]);
  expect(await ids({ max_minutes: 0 })).toEqual([]);
  expect(search.input.safeParse({ min_minutes: -1 }).success).toBe(false);
  expect(search.input.safeParse({ max_minutes: -1 }).success).toBe(false);
  const empty = await runTool(search, { min_minutes: 5, max_minutes: 9 });
  expect(empty.structured.no_match?.without_filter).toEqual([
    { filter: 'min_minutes', matches: 1 },
    { filter: 'max_minutes', matches: 3 },
  ]);
  expect(readSearch(blocksOf(empty))).toEqual(empty.structured);
  const error = await failTool(search, { min_minutes: 11, max_minutes: 10 });
  expect(error.data.reason).toBe('invalid_length');
  expect(error.message).toContain('min_minutes 11 is greater than max_minutes 10');
  expect(error.data.recovery.hint).toContain('less than or equal to max_minutes');
});

it('warns above a thousand on every page before any zero-result advice', async () => {
  await serveCatalog({
    shows: [1000, 1001, 1200].map((episodeCount, i) => sourceShow({ id: i + 1, episodeCount })),
  });
  for (const offset of [0, 1, 2]) {
    const page = await runTool(search, {
      min_episodes: 1001,
      limit: 1,
      offset,
      published_since: '2025',
    });
    expect(page.structured.total).toBe(2);
    expect(page.structured.notice?.match(/min_episodes 1001/g)).toHaveLength(1);
    expect(page.structured.notice).toContain('full_count');
    expect(page.structured.notice).toContain(
      offset === 0 ? 'published_since' : offset === 2 ? 'Offset 2' : 'episodes_in_feed',
    );
    expect(readSearch(blocksOf(page))).toEqual(page.structured);
  }
  const empty = await runTool(search, { min_episodes: 1500 });
  expect(empty.structured.notice).toMatch(/min_episodes 1500.*No show matches/);
  expect(empty.structured.no_match?.without_filter).toEqual([
    { filter: 'min_episodes', matches: 3 },
  ]);
  for (const input of [{}, { min_episodes: 1000 }])
    expect((await runTool(search, input)).structured.notice).toBeUndefined();
});
