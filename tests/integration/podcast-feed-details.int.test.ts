/**
 * @fileoverview `podcast_get_shows` with `feed_details`: what each show's own feed adds to its
 * catalog record. Through the real handler, over a small catalog, the catalog's and the feeds'
 * worker threads, and a fake network.
 * @module tests/integration/podcast-feed-details.int.test
 */

import { describe, expect, it, vi } from 'vitest';
import { podcastGetShows } from '@/mcp-server/tools/definitions/podcast-get-shows.tool.js';
import { rss } from '../helpers/feeds.js';
import {
  ask,
  askInVain,
  feedUrl,
  HOSTILE,
  item,
  outlastCall,
  outlastCatalog,
  outlastRequest,
  SERVICE_UNAVAILABLE,
  SHARED_SHOWS,
  serveNoCatalog,
  serveShows,
  shareCatalog,
  TIMEOUT,
  TOO_LARGE,
  VALIDATION_ERROR,
  xml,
} from '../helpers/live-tools.js';
import { listUnder, notShown, sections, textOf } from '../helpers/shown.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/feed-workers.js')).withCatalogAndFeedWorkers(await original()),
);

shareCatalog();

const details = (...shows: (number | string)[]) => ({
  feed_details: true,
  shows: shows.map(String),
});
/** A feed that credits this person. */
const credited = (name: string) => rss(`<podcast:person>${name}</podcast:person>${item('g1')}`);

it('adds channel-only fields once, without repeating the catalog description', async () => {
  const { host } = serveShows({
    7001: rss(
      '<description><b>Short</b></description><itunes:type>Serial</itunes:type><podcast:txt purpose="verify">private-marker</podcast:txt><podcast:txt purpose="ai-content">false</podcast:txt>',
    ),
    7002: rss(
      '<description>Notes from\nhive number 7002.</description><itunes:type>episodic</itunes:type><item><podcast:txt purpose="ai-content">true</podcast:txt></item>',
    ),
  });
  const result = await ask(podcastGetShows, details(7001, 7002));
  expect(result.structured.results[0]?.feed).toMatchObject({
    description: '**Short**',
    show_type: 'serial',
    ai_content: false,
  });
  const second = result.structured.results[1]?.feed;
  expect(second?.description).toBeUndefined();
  expect(second?.ai_content).toBeUndefined();
  expect(second?.show_type).toBe('episodic');
  expect(result.blocks).toContainEqual({ kind: 'code', language: 'text', text: '**Short**' });
  expect(textOf(result.blocks)).toContain('Show type: serial');
  expect(textOf(result.blocks)).toContain('AI content: no');
  expect(JSON.stringify(result)).not.toContain('private-marker');
  expect(host.count).toBe(2);
});

describe('a call that fails', () => {
  it('has no catalog to look the shows up in', async () => {
    await serveNoCatalog();
    const failure = await askInVain(podcastGetShows, details(7001));
    expect(failure).toMatchObject({ code: SERVICE_UNAVAILABLE, reason: 'catalog_not_ready' });
    expect(failure.hint).toContain('mirror init');
    expect(failure.retryable).toBeUndefined();
  });

  it('waits for the catalog longer than ten seconds, and reads no feed', async () => {
    const served = serveShows({ 7001: credited('Mara') });
    const failure = await outlastCatalog(served, () => askInVain(podcastGetShows, details(7001)));
    expect(failure).toMatchObject({ code: TIMEOUT, reason: 'search_timed_out', retryable: true });
    expect(failure.hint).toMatch(/again in a few seconds/);
    expect(served.host.count).toBe(0);
  });

  it('names no show in any accepted form', async () => {
    serveShows({});
    const failure = await askInVain(podcastGetShows, details('The Hive Hour'));
    expect(failure).toMatchObject({ code: VALIDATION_ERROR, reason: 'invalid_show_reference' });
    expect(failure.hint).toContain('podcast_search_shows');
    expect(failure.retryable).toBeUndefined();
  });
});

describe('the feeds of several shows', () => {
  it('are read only when asked for', async () => {
    const { host } = serveShows({});
    const { blocks, notice, structured } = await ask(podcastGetShows, { shows: ['7001'] });
    expect(structured.results[0]).toMatchObject({ found: true, show: { feed_id: 7001 } });
    expect(structured.results[0]).not.toHaveProperty('feed');
    expect(structured).not.toHaveProperty('feed_details_deferred');
    expect(textOf(blocks)).not.toMatch(/From the feed|Feed details deferred/);
    expect(notice).toBeUndefined();
    expect(host.count).toBe(0);
  });

  it('each say how they were read, and the catalog record stands without them', async () => {
    const served = serveShows({
      7001: credited('Mara Quill'),
      7002: { status: 503 },
      7003: credited('Slow'),
      7004: TOO_LARGE,
      7005: credited('Cut').slice(0, -20),
      7006: '<html><body>Sign in</body></html>',
    });
    const shows = [7001, 7002, 7003, 7004, 7005, 7006, 7999];
    const { blocks, notice, structured } = await outlastRequest(served, feedUrl(7003), () =>
      ask(podcastGetShows, details(...shows)),
    );
    expect(structured.results.map(({ feed, found, show }) => [show?.feed_id, found, feed])).toEqual(
      [
        [
          7001,
          true,
          {
            episodes_in_feed: 1,
            funding: [],
            people: [{ name: 'Mara Quill' }],
            read_at: '2024-03-05T12:00:00Z',
            status: 'ok',
            trailers: [],
          },
        ],
        // Only what went wrong: an empty list would say that the show credits nobody.
        [7002, true, { http_status: 503, status: 'unreachable' }],
        [7003, true, { status: 'unreachable' }],
        [7004, true, { status: 'too_large' }],
        [7005, true, { status: 'truncated' }],
        [7006, true, { status: 'not_a_feed' }],
        [undefined, false, undefined],
      ],
    );
    expect(structured.feed_details_deferred).toEqual([]);
    expect(notice).toMatch(/^1 of 7 references matched no show: see guidance on that result\./);
    expect(notice).toMatch(/5 feeds could not be read, so only the catalog record is given/);
    for (const id of [7002, 7003, 7004, 7005, 7006]) expect(notice).toContain(`feed ${id} (`);
    expect(notice).toMatch(/again in a minute for feed 7002, feed 7003, feed 7005; that will not/);

    const shown = sections(blocks, 2);
    for (const [index, result] of structured.results.entries()) {
      const section = shown[index] ?? [];
      expect(notShown(result, section, ['show.description'])).toEqual([]);
      const text = textOf(section);
      expect(text.includes('From the feed')).toBe(result.found);
      expect(text.includes('Funding')).toBe(index === 0);
      expect(text.includes('People')).toBe(index === 0);
    }
    expect(textOf(blocks)).toContain('Feed details deferred: none');
  });

  it('may all fail without failing the call', async () => {
    serveShows({
      7001: TOO_LARGE,
      7002: '<html></html>',
      7003: { status: 500 },
      7004: { status: 404 },
    });
    const lasting = await ask(podcastGetShows, details(7001, 7002, 7004));
    expect(lasting.structured.results.map(({ feed, found }) => [found, feed?.status])).toEqual([
      [true, 'too_large'],
      [true, 'not_a_feed'],
      [true, 'unreachable'],
    ]);
    expect(lasting.notice).toMatch(/^3 feeds could not be read/);
    expect(lasting.notice).toContain('podcast_get_related_shows');
    expect(lasting.notice).not.toMatch(/\bcall again\b/i);
    const passing = await ask(podcastGetShows, details(7003));
    expect(passing.notice).toMatch(/^1 feed could not be read.*\bcall again in a minute\b/i);
  });

  it('have thirty seconds in all', async () => {
    const served = serveShows({ 7001: credited('Mara') });
    const { structured } = await outlastCall(served, feedUrl(7001), () =>
      ask(podcastGetShows, details(7001)),
    );
    expect(structured.results[0]?.feed).toEqual({ status: 'timed_out' });
  });

  it('are read once for a show that two references name', async () => {
    const { host } = serveShows({ 7001: credited('Mara Quill') });
    const { notice, structured } = await ask(
      podcastGetShows,
      details(7001, feedUrl(7001), 7001, 'https://podcastindex.org/podcast/7001'),
    );
    expect(structured.results.map(({ input }) => input)).toEqual([
      '7001',
      feedUrl(7001),
      'https://podcastindex.org/podcast/7001',
    ]);
    for (const { feed } of structured.results) {
      expect(feed).toMatchObject({ people: [{ name: 'Mara Quill' }], status: 'ok' });
    }
    expect(host.count).toBe(1);
    expect(notice).toBeUndefined();
  });

  it('may come from an older copy', async () => {
    const { clock } = serveShows({
      7001: [credited('Mara'), { status: 503 }],
      7002: [credited('Ilse'), credited('Ilse')],
    });
    expect((await ask(podcastGetShows, details(7001, 7002))).notice).toBeUndefined();
    clock.nowMs += 16 * 60_000;
    const { blocks, notice, structured } = await ask(podcastGetShows, details(7001, 7002));
    expect(structured.results.map(({ feed }) => [feed?.status, feed?.read_at])).toEqual([
      ['stale', '2024-03-05T12:00:00Z'],
      ['ok', '2024-03-05T12:16:00Z'],
    ]);
    expect(notice).toMatch(
      /^One feed could not be read just now.*feed 7001 at 2024-03-05T12:00:00Z/,
    );
    expect(notice).not.toContain('7002');
    expect(textOf(blocks)).toMatch(/Status: stale \| Read at: 2024-03-05T12:00:00Z/);
  });

  it('past the tenth show found are left for a call that sends them as they came back', async () => {
    const ids = SHARED_SHOWS.slice(0, 12);
    const { host } = serveShows(Object.fromEntries(ids.map((id) => [id, credited(`P${id}`)])));
    // Neither a miss nor a second name for a show takes one of the ten places.
    const first = await ask(podcastGetShows, details(7999, feedUrl(7001), ...ids));
    const read = first.structured.results.filter(({ feed }) => feed);
    expect(read.map(({ show }) => show?.feed_id)).toEqual([7001, ...ids.slice(0, 10)]);
    expect(first.structured.feed_details_deferred).toEqual([7011, 7012]);
    expect(first.structured.deferred).toEqual([]);
    expect(first.structured.results.slice(-2)).toMatchObject([{ found: true }, { found: true }]);
    expect(host.count).toBe(10);
    expect(first.notice).toMatch(/first 10 shows.*feed_details.*\b2 in feed_details_deferred/);
    expect(first.blocks.at(-1)).toMatchObject({ lines: [{ codes: ['7011', '7012'] }] });

    const rest = await ask(
      podcastGetShows,
      details(...(first.structured.feed_details_deferred ?? [])),
    );
    expect(rest.structured.results.map(({ feed }) => feed?.people)).toEqual([
      [{ name: 'P7011' }],
      [{ name: 'P7012' }],
    ]);
    expect(rest.structured.feed_details_deferred).toEqual([]);
    expect(rest.notice).toBeUndefined();
  });

  it('and references past the hundredth are two lists', async () => {
    serveShows(Object.fromEntries(SHARED_SHOWS.slice(0, 10).map((id) => [id, credited('P')])));
    const shows = [
      ...SHARED_SHOWS.map(String),
      ...SHARED_SHOWS.map(feedUrl),
      ...SHARED_SHOWS.map((id) => `https://podcastindex.org/podcast/${id}`),
      ...SHARED_SHOWS.map((id) => `id${1_500_000_000 + id}`),
    ];
    const { notice, structured } = await ask(podcastGetShows, details(...shows));
    expect(structured.results).toHaveLength(100);
    expect(structured.deferred).toEqual(shows.slice(100));
    expect(structured.feed_details_deferred).toEqual(SHARED_SHOWS.slice(10));
    expect(notice).toMatch(/\b20 in feed_details_deferred.*first 100 references.*\b20 in deferred/);
  });
});

describe('the newest date in a feed', () => {
  it('is beside the count of its episodes, wherever the feed lists that episode', async () => {
    serveShows({
      7001: rss(item('a', { day: '2023-05-02' }) + item('b', { day: '2024-02-29' }) + item('c')),
    });
    const { blocks, structured } = await ask(podcastGetShows, details(7001));
    expect(structured.results[0]?.feed).toMatchObject({
      episodes_in_feed: 3,
      newest_in_feed: '2024-02-29',
    });
    expect(textOf(blocks)).toContain('Episodes in feed: 3 | Newest in feed: 2024-02-29 |');
  });

  it('is not given when no episode has one, or the feed was not read', async () => {
    serveShows({ 7001: rss(item('a') + item('b')), 7002: { status: 503 } });
    const { blocks, structured } = await ask(podcastGetShows, details(7001, 7002));
    for (const { feed } of structured.results) expect(feed).not.toHaveProperty('newest_in_feed');
    expect(textOf(blocks).match(/Newest in feed: Not given/g)).toHaveLength(2);
  });
});

describe('both surfaces', () => {
  it('carry everything a feed says of its show, whatever the publisher wrote', async () => {
    const all = (write: (text: string, index: number) => string) => HOSTILE.map(write).join('');
    serveShows({
      7001: rss(
        [
          all(
            (text, index) =>
              `<podcast:person role="${xml(`${text} role`)}" href="${xml(`https://p.example/${index}|x\\y?z=<1>&(2)`)}">${xml(text)}</podcast:person>`,
          ),
          all(
            (text, index) =>
              `<podcast:funding url="${xml(`https://f.example/${index}|x`)}">${xml(text)}</podcast:funding>`,
          ),
          '<podcast:funding url="https://f.example/bare"/>',
          all(
            (text, index) =>
              `<podcast:trailer url="${xml(`https://r.example/${index}|.mp3`)}" pubdate="Fri, ${index + 10} Mar 2023 08:30:00 GMT">${xml(text)}</podcast:trailer>`,
          ),
          '<podcast:trailer url="https://r.example/bare.mp3"/>',
          `<podcast:medium>${xml(HOSTILE[7])}</podcast:medium>`,
          `<podcast:license url="https://l.example/a|b">${xml(HOSTILE[0])}</podcast:license>`,
          `<podcast:location geo="geo:47.6,-122.3" osm="R113314">${xml(HOSTILE[9])}</podcast:location>`,
          item('a'),
          item('b'),
        ].join(''),
      ),
    });
    const { blocks, notice, structured } = await ask(podcastGetShows, details(7001));
    expect(notice).toBeUndefined();
    const feed = structured.results[0]?.feed;
    expect(feed).toEqual({
      episodes_in_feed: 2,
      funding: [
        ...HOSTILE.map((text, index) => ({ text, url: `https://f.example/${index}|x` })),
        { url: 'https://f.example/bare' },
      ],
      license: { text: HOSTILE[0], url: 'https://l.example/a|b' },
      location: { geo: 'geo:47.6,-122.3', name: HOSTILE[9], osm: 'R113314' },
      medium: HOSTILE[7],
      people: HOSTILE.map((name, index) => ({
        link: `https://p.example/${index}|x\\y?z=<1>&(2)`,
        name,
        role: `${name} role`.toLowerCase(),
      })),
      read_at: '2024-03-05T12:00:00Z',
      status: 'ok',
      trailers: [
        ...HOSTILE.map((title, index) => ({
          published: `2023-03-${index + 10}T08:30:00Z`,
          title,
          url: `https://r.example/${index}|.mp3`,
        })),
        { url: 'https://r.example/bare.mp3' },
      ],
    });
    const [section = []] = sections(blocks, 2);
    expect(notShown(structured.results[0] ?? {}, section, ['show.description'])).toEqual([]);
    expect(listUnder(section, 'Funding').at(-1)?.text).toMatch(/^Not given/);
    expect(listUnder(section, 'Trailers').at(-1)?.text).toMatch(/^Not given.*Published: Not given/);
  });

  it('say of a feed that declares nothing that nothing was given', async () => {
    serveShows({ 7001: rss('') });
    const { blocks, structured } = await ask(podcastGetShows, details(7001));
    expect(structured.results[0]?.feed).toEqual({
      episodes_in_feed: 0,
      funding: [],
      people: [],
      read_at: '2024-03-05T12:00:00Z',
      status: 'ok',
      trailers: [],
    });
    const text = textOf(blocks);
    for (const name of ['Medium', 'Location', 'License']) {
      expect(text, name).toContain(`${name}: Not given`);
    }
    for (const name of ['People', 'Funding', 'Trailers']) {
      expect(text, name).toContain(`${name}: none`);
    }
    expect(text).toContain('Episodes in feed: 0');
  });
});

it('takes no contact of an owner or author from a feed', async () => {
  const contact =
    '<itunes:owner><itunes:name>zqname</itunes:name><itunes:email>zqa@mail.example</itunes:email></itunes:owner><podcast:locked owner="zqb@mail.example">yes</podcast:locked><managingEditor>zqc@mail.example (zqname)</managingEditor><webMaster>zqd@mail.example</webMaster><podcast:person href="mailto:zqf@mail.example">Mara Quill</podcast:person><podcast:funding url="mailto:zqg@mail.example">Write</podcast:funding>';
  serveShows({ 7001: rss(contact), 7002: rss(contact).slice(0, -20) });
  const { blocks, logged, notice, structured } = await ask(podcastGetShows, details(7001, 7002));
  expect(structured.results.map(({ feed }) => feed?.status)).toEqual(['ok', 'truncated']);
  expect(structured.results[0]?.feed).toMatchObject({
    funding: [],
    people: [{ name: 'Mara Quill' }],
  });
  // `zq` also begins what the catalog's source holds of an owner.
  expect(JSON.stringify([structured, blocks, notice, logged])).not.toMatch(/zq/);
});

describe('paged feeds', () => {
  it('reads page 1 only and sets has_more_pages on both surfaces and in notice', async () => {
    const page2 = 'https://show-7001.example/feed?page=2';
    const { host } = serveShows({
      7001: rss(
        `<atom:link href="${page2}" rel="next"/><podcast:person>Mara Quill</podcast:person>${item('e1', { day: '2024-04-02' })}${item('e2', { day: '2024-04-01' })}`,
      ),
      7002: credited('Ilse'),
    });
    const { blocks, notice, structured } = await ask(podcastGetShows, details(7001, 7002));
    expect(host.count).toBe(2);
    expect(host.unexpected).toEqual([]);
    expect(structured.results[0]?.feed).toMatchObject({
      episodes_in_feed: 2,
      has_more_pages: true,
      newest_in_feed: '2024-04-02',
      status: 'ok',
    });
    expect(structured.results[1]?.feed).not.toHaveProperty('has_more_pages');
    expect(notice).toMatch(/feed 7001.*linked pages.*page 1/i);
    expect(notice).toContain('podcast_list_episodes');
    const shown = sections(blocks, 2);
    expect(textOf(shown[0] ?? [])).toContain('More pages: yes (page 1 only)');
    expect(textOf(shown[1] ?? [])).not.toContain('More pages');
  });
});
