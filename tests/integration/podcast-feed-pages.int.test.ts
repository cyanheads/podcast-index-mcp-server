/**
 * @fileoverview Cross-page results through the public tools, including reads cut short by a deadline.
 * @module tests/integration/podcast-feed-pages.int.test
 */
import { expect, it, vi } from 'vitest';
import { podcastGetEpisodes as get } from '@/mcp-server/tools/definitions/podcast-get-episodes.tool.js';
import { podcastGetShows as showsTool } from '@/mcp-server/tools/definitions/podcast-get-shows.tool.js';
import { podcastListEpisodes as list } from '@/mcp-server/tools/definitions/podcast-list-episodes.tool.js';
import { rss } from '../helpers/feeds.js';
import {
  ask,
  feedUrl,
  item,
  outlastCall,
  serveShows,
  shareCatalog,
  TOO_LARGE,
} from '../helpers/live-tools.js';
import { redirectTo } from '../helpers/publisher-host.js';
import { textOf } from '../helpers/shown.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/feed-workers.js')).withCatalogAndFeedWorkers(await original()),
);
shareCatalog();
const shows = ['7001'];
const url = (n: number) => `${feedUrl(7001)}?page=${n}`;
const next = (n: number) => `<atom:link href="${url(n)}" rel="next"/>`;

function pages() {
  const served = serveShows({
    7001: rss(next(2) + item('a', { title: 'comedy today' }) + item('b') + item('c') + item('d')),
  });
  served.host.serve(url(2), rss(next(3) + item('e', { title: 'comedy NOT politics' }) + item('f')));
  served.host.serve(url(3), rss(item('g')));
  return served;
}

it('counts numbered items once across overlapping pages and keeps AI declarations local', async () => {
  const zero = '<itunes:episode>0</itunes:episode>';
  const declared = '<podcast:txt purpose="ai-content">true</podcast:txt>';
  const first = item('a', { rest: zero });
  const { host } = serveShows({ 7001: rss(declared + next(2) + first) });
  host.serve(url(2), rss(next(3) + first + item('b')));
  host.serve(url(3), rss(item('c', { rest: zero + declared })));
  const page = await ask(list, { shows, number: 0, offset: 1, limit: 1 });
  expect(page.structured.episodes).toMatchObject([{ episode: '7001/c', ai_content: true }]);
  expect(textOf(page.blocks)).toContain('AI content: yes');
  const past = await ask(list, { shows, number: 0, offset: 2 });
  expect(past.structured.total).toBe(2);
  expect(past.notice).not.toContain('declare an episode number');
  const none = await ask(list, { shows, number: 8 });
  expect(none.notice).toContain('2 of 3 episodes declare an episode number');
  const details = await ask(get, { episodes: ['7001/a', '7001/b', '7001/c'] });
  expect(details.structured.results.map((row) => row.ai_content)).toEqual([
    undefined,
    undefined,
    true,
  ]);
});

it('merges tied dates in page order for oldest-first and handles a past-end offset', async () => {
  pages();
  const page = await ask(list, { shows, order: 'oldest', offset: 3, limit: 2 });
  expect(page.structured.episodes.map((row) => row.episode)).toEqual(['7001/d', '7001/e']);
  expect((await ask(list, { shows, offset: 9 })).structured.episodes).toEqual([]);
});

it('stops at the requested boundary with a continuation and supports a complete count', async () => {
  const { host } = pages();
  const first = await ask(list, { shows, limit: 4 });
  expect(host.count).toBe(1);
  expect(first.structured).toMatchObject({
    total: 4,
    next_offset: 4,
    feeds: [{ has_more_pages: true }],
  });
  expect(first.notice).toContain('full_count');
  expect(textOf(first.blocks)).toContain('next offset 4');
  const second = await ask(list, { shows, limit: 2, offset: 4 });
  expect(second.structured.total).toBe(6);
  expect(second.structured.next_offset).toBe(6);
  const last = await ask(list, { shows, limit: 1, offset: 6 });
  expect(last.structured.next_offset).toBeUndefined();
  const all = await ask(list, { shows, limit: 1, full_count: true });
  expect(all.structured.total).toBe(7);
});

it('never applies offset twice when the last page misses the deadline', async () => {
  const result = await outlastCall(pages(), url(3), () =>
    ask(list, { shows, order: 'oldest', offset: 2, limit: 2 }),
  );
  expect(result.structured.episodes.map((row) => row.episode)).toEqual(['7001/c', '7001/d']);
  expect(result.notice).toMatch(/call again/i);
});

it('keeps reading across an older page until enough distinct matches have arrived', async () => {
  const { host } = serveShows({
    7001: rss(next(2) + item('old', { day: '2020-01-01' })),
  });
  host.serve(
    url(2),
    rss(next(3) + item('old', { day: '2026-01-01' }) + item('new', { day: '2025-01-01' })),
  );
  host.serve(url(3), rss(next(2) + item('newer', { day: '2025-01-02' })));
  const result = await ask(list, { shows, since: '2025', limit: 2 });
  expect(result.structured.episodes.map((row) => row.episode)).toEqual(['7001/newer', '7001/new']);
  expect(result.structured.next_offset).toBeUndefined();
  expect(result.structured.feeds[0]?.has_more_pages).toBeUndefined();
  expect(host.count).toBe(3);
});

it('names the right feed for a filled page, an oversized file and a failed read', async () => {
  const { host } = serveShows({
    7001: rss(next(2) + item('ok', { title: 'ok' })),
    7002: rss(next(3) + item('old')),
    7003: rss(next(4) + item('old')),
  });
  host.serve(url(2), rss(item('unused')));
  host.serve(url(3), TOO_LARGE);
  host.serve(url(4), { status: 404 });
  const result = await ask(list, { shows: ['7001', '7002', '7003'], limit: 1, query: 'ok' });
  expect(result.notice).toMatch(/feed 7001\. The requested page/);
  expect(result.notice).toMatch(/feed 7002\. The page or size limit/);
  expect(result.notice).toMatch(/feed 7003\. Call again/);
  expect(host.requests(url(2))).toHaveLength(0);
});

it('keeps a single reading of NOT across pages even after timeout', async () => {
  const result = await outlastCall(pages(), url(3), () =>
    ask(list, { shows, query: 'comedy NOT politics', limit: 1 }),
  );
  expect(result.structured.total).toBe(1);
  expect(result.structured.episodes[0]?.episode).toBe('7001/e');
});

it('distinguishes the fixed page cap from a retriable failure on cached misses', async () => {
  const { host } = serveShows({ 7001: rss(next(2) + item('1')) });
  for (let i = 2; i <= 20; i++) host.serve(url(i), rss(next(i + 1) + item(String(i))));
  const result = await ask(list, { shows, query: 'absent' });
  expect(result.notice).toMatch(/publisher/i);
  expect(result.notice).not.toMatch(/call again/i);
  const miss = await ask(get, { episodes: ['7001/missing'] });
  expect(miss.structured.results[0]?.guidance).toMatch(/publisher/i);
  expect(host.count).toBe(20);
});

it('attributes only matching credits and keeps page one people on later pages', async () => {
  const credit = '<podcast:person>Rae</podcast:person>';
  const { host } = serveShows({
    7001: rss(next(2) + credit + item('a', { rest: '<description>Rae</description>' })),
  });
  host.serve(
    url(2),
    rss(
      item('b', { rest: credit }) +
        item('c', { rest: '<podcast:person>Ben</podcast:person><description>Rae</description>' }) +
        item('d'),
    ),
  );
  const result = await ask(list, { shows, query: 'Rae' });
  expect(result.structured.episodes.map((row) => row.people_from)).toEqual([
    'show',
    'episode',
    undefined,
    'show',
  ]);
  expect(textOf(result.blocks)).toContain('Credits from: episode');
  expect(textOf(result.blocks)).toContain('Credits from: show');
  expect((await ask(list, { shows })).structured.episodes.every((row) => !row.people_from)).toBe(
    true,
  );
});

it('keeps future days apart from elapsed dates on cached and filtered feeds', async () => {
  const { host } = serveShows({
    7001: rss(
      next(2) + item('a', { day: '2025-01-03' }) + item('b', { day: '2025-01-02' }) + item('u'),
    ),
  });
  host.serve(url(2), rss(item('c', { day: '2025-01-01' })));
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2025, 0, 2));
  const details = await ask(showsTool, { shows, feed_details: true });
  expect(details.notice).toMatch(/7001.*2025-01-03.*no date/);
  expect(details.structured.results[0]?.feed).not.toHaveProperty('newest_to_date_in_feed');
  const first = await ask(list, { shows, until: '2025-01-01' });
  expect(first.structured.feeds[0]).toMatchObject({
    newest_in_feed: '2025-01-03',
    newest_to_date_in_feed: '2025-01-01',
    matches: 1,
  });
  expect(textOf(first.blocks)).toContain('Newest to date');
  expect(first.notice).toContain('2025-01-03');
  const episode = await ask(get, { episodes: ['7001/a', '7001/b'] });
  expect(episode.notice).toContain('7001/a');
  expect(episode.notice).not.toContain('7001/b');
  clock.mockReturnValue(Date.UTC(2025, 0, 2, 12));
  const elapsed = await ask(showsTool, { shows, feed_details: true });
  expect(elapsed.structured.results[0]?.feed?.newest_to_date_in_feed).toBe('2025-01-02');
  expect(textOf(elapsed.blocks)).toContain('Newest to date: 2025-01-02');
  clock.mockReturnValue(Date.UTC(2025, 0, 3));
  const aged = await ask(list, { shows });
  expect(aged.structured.feeds[0]).not.toHaveProperty('newest_to_date_in_feed');
  expect(aged.notice).toBeUndefined();
  expect(host.count).toBe(2);
});

it('compares the declared replacement against the catalog URL, never fetching it', async () => {
  const declaration = (address: string) => `<itunes:new-feed-url>${address}</itunes:new-feed-url>`;
  const target = 'https://moved.example/feed';
  const { host } = serveShows({
    7001: redirectTo(target),
    7002: rss(declaration('http://SHOW-7002.example/feed/#same')),
    7003: rss(declaration(`${feedUrl(7003)}?edition=2`)),
    7004: rss(
      declaration('relative') +
        declaration('ftp://other.example') +
        item('a', { rest: declaration(target) }),
    ),
    7005: redirectTo(`${target}-other`),
  });
  host.serve(target, rss(declaration(target)));
  host.serve(`${target}-other`, rss(item('d')));
  const result = await ask(showsTool, {
    shows: ['7001', '7002', '7003', '7004', '7005'],
    feed_details: true,
  });
  expect(result.structured.results.map((row) => row.feed?.new_feed_url)).toEqual([
    target,
    undefined,
    `${feedUrl(7003)}?edition=2`,
    undefined,
    undefined,
  ]);
  expect(result.structured.results[0]?.show?.feed_url).toBe(feedUrl(7001));
  expect(textOf(result.blocks)).toContain('Publisher’s declared new feed');
  expect(host.count).toBe(7);
});
