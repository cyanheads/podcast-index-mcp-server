/**
 * @fileoverview Share links that hold a show's Apple ID (and episode links on pod.link,
 * episodes.fm and Apple Podcasts) across all three show tools and all three episode tools,
 * over a small catalog and a fake network.
 * @module tests/integration/share-links.int.test
 */

import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { podcastGetEpisodes } from '@/mcp-server/tools/definitions/podcast-get-episodes.tool.js';
import { podcastGetRelatedShows } from '@/mcp-server/tools/definitions/podcast-get-related-shows.tool.js';
import { podcastGetShows } from '@/mcp-server/tools/definitions/podcast-get-shows.tool.js';
import { podcastGetTranscript } from '@/mcp-server/tools/definitions/podcast-get-transcript.tool.js';
import { podcastListEpisodes } from '@/mcp-server/tools/definitions/podcast-list-episodes.tool.js';
import { podcastSearchTranscripts } from '@/mcp-server/tools/definitions/podcast-search-transcripts.tool.js';
import { rss } from '../helpers/feeds.js';
import {
  ask,
  askInVain,
  feedUrl,
  item,
  serveShows,
  shareCatalog,
  smallFeed,
  transcriptLink,
  VALIDATION_ERROR,
  vtt,
} from '../helpers/live-tools.js';
import { sections, textOf } from '../helpers/shown.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/feed-workers.js')).withCatalogAndFeedWorkers(await original()),
);

shareCatalog({
  7001: { itunesId: 1_056_838_077 },
  7002: { itunesId: 0, url: 'https://pod.link/1775699172.rss' },
  7003: { itunesId: 1_600_000_001, popularityScore: 2, title: 'Lower Ranked' },
  7004: { itunesId: 1_600_000_001, popularityScore: 9, title: 'Best Ranked' },
});

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const b64url = (text: string) => Buffer.from(text, 'utf8').toString('base64url');
const md5 = (text: string) => createHash('md5').update(text).digest('hex');

/** Show 7001 as each service links it. */
const LINKS = [
  'https://pod.link/1056838077/episode/MDhmNDgxOWM',
  'https://castro.fm/itunes/1056838077',
  'https://overcast.fm/itunes1056838077/hive-hour',
  'https://episodes.fm/1056838077',
  'https://pca.st/itunes/1056838077',
  'https://podfollow.com/1056838077/view',
  'https://plinkhq.com/i/1056838077?to=page',
  'https://www.podcastrepublic.net/podcast/1056838077',
];

describe('a share link that holds the Apple ID', () => {
  it('explains a shared ID before alias deduplication, only once per distinct reference', async () => {
    const { host } = serveShows({ 7004: smallFeed('Best Ranked') });
    const link = 'pod.link/1600000001';
    const shows = ['7004', link, link];
    const listed = await ask(podcastListEpisodes, { shows });
    expect(listed.structured.feeds).toHaveLength(1);
    const related = await ask(podcastGetRelatedShows, { shows });
    for (const { notice } of [listed, related]) {
      expect(notice).toContain(link);
      expect(notice?.split(link)).toHaveLength(2);
      expect(notice).toMatch(/feed 7004.*1 other feed.*podcast_get_shows/);
    }
    expect(host.count).toBe(1);
  });

  it('reads only the best-ranked feed for details, even under multiple aliases', async () => {
    const { host } = serveShows({
      7003: smallFeed('Lower Ranked'),
      7004: smallFeed('Best Ranked'),
    });
    const { structured } = await ask(podcastGetShows, {
      shows: ['1600000001', 'pod.link/1600000001', '1600000001'],
      feed_details: true,
    });
    expect(structured.results.map(({ show, feed }) => [show?.feed_id, feed?.status])).toEqual([
      [7004, 'ok'],
      [7004, 'ok'],
    ]);
    expect(host.count).toBe(1);
    expect(host.requests(feedUrl(7003))).toHaveLength(0);
  });

  it('finds the show, each link with an answer of its own, and notes an episode link', async () => {
    serveShows({});
    const shows = await ask(podcastGetShows, { shows: LINKS });
    expect(
      shows.structured.results.map(({ input, matched_by: by, show }) => [input, by, show?.feed_id]),
    ).toEqual(LINKS.map((link) => [link, 'apple_id', 7001]));
    expect(shows.notice).toMatch(
      /podcast_get_episodes.*podcast_search_transcripts.*podcast_get_transcript/,
    );
    const related = await ask(podcastGetRelatedShows, { shows: LINKS });
    expect(related.structured.inputs.map(({ feed_id: id, input }) => [input, id])).toEqual(
      LINKS.map((link) => [link, 7001]),
    );
    expect(related.notice).toMatch(
      /podcast_get_episodes.*podcast_search_transcripts.*podcast_get_transcript/,
    );
  });

  it('is the same show as its plain ID, whose episodes are listed once', async () => {
    const { host } = serveShows({ 7001: smallFeed('Hive Hour') });
    const { notice, structured } = await ask(podcastListEpisodes, {
      shows: ['1056838077', ...LINKS, 'id1056838077', '7001'],
    });
    expect(structured.feeds.map(({ feed_id: id }) => id)).toEqual([7001]);
    expect(structured.episodes.map(({ episode }) => episode)).toEqual(['7001/g1']);
    expect(notice).toMatch(
      /podcast_get_episodes.*podcast_search_transcripts.*podcast_get_transcript/,
    );
    expect(host.count).toBe(1);
  });

  it('for a show the catalog does not have says which ID that was', async () => {
    serveShows({});
    const { structured } = await ask(podcastGetShows, { shows: ['https://pod.link/001999999999'] });
    expect(structured.results[0]).toMatchObject({ found: false });
    expect(structured.results[0]?.guidance).toMatch(
      /^No show has Apple Podcasts ID 1999999999 in /,
    );
  });

  it('is not the feed address that a service has for the same number', async () => {
    serveShows({});
    const { structured } = await ask(podcastGetShows, {
      shows: ['https://pod.link/1775699172.rss', 'https://pod.link/1775699172'],
    });
    expect(structured.results).toMatchObject([
      { found: true, matched_by: 'feed_url', show: { feed_id: 7002 } },
      { found: false },
    ]);
  });

  it('notices Apple Podcasts ?i= links on all three show tools, and stays quiet on show-only links', async () => {
    serveShows({ 7001: smallFeed('Hive Hour') });
    const appleEp =
      'https://podcasts.apple.com/us/podcast/episode-280-cridle-tickle/id1056838077?i=1000807033345';
    for (const call of [
      () => ask(podcastGetShows, { shows: [appleEp] }),
      () => ask(podcastListEpisodes, { shows: [appleEp] }),
      () => ask(podcastGetRelatedShows, { shows: [appleEp] }),
    ]) {
      const result = await call();
      expect(result.notice).toMatch(/only the show.*podcast_list_episodes/i);
    }

    // Plain pod.link/<n> and Apple link without ?i= emit no episode-link notice.
    const plain = await ask(podcastGetShows, {
      shows: ['https://pod.link/1056838077', 'https://podcasts.apple.com/podcast/id1056838077'],
    });
    expect(plain.notice).toBeUndefined();
  });

  it('names share links holding the Apple ID in invalid_show_reference and miss guidance', async () => {
    serveShows({});
    for (const tool of [podcastGetShows, podcastListEpisodes, podcastGetRelatedShows] as const) {
      const failure = await askInVain(tool, { shows: ['The Hive Hour'] });
      expect(failure).toMatchObject({ code: VALIDATION_ERROR, reason: 'invalid_show_reference' });
      expect(failure.message).toMatch(/share link that holds the Apple ID/);
      expect(failure.hint).toMatch(/share link that holds the Apple ID/);
    }
    const mixed = await ask(podcastGetShows, { shows: ['The Hive Hour', '7001'] });
    expect(mixed.structured.results[0]?.guidance).toMatch(/share link that holds the Apple ID/);
  });
});

describe('episode share links on episode tools', () => {
  it('explains each shared Apple ID link even after deduplication or a missing episode', async () => {
    serveShows({ 7004: smallFeed('Best Ranked') });
    const first = `episodes.fm/1600000001/episode/${b64('g1')}`;
    const second = `pod.link/1600000001/episode/${md5('g1')}`;
    const episodes = ['7004/g1', first, first, second];
    for (const call of [
      () => ask(podcastGetEpisodes, { episodes }),
      () => ask(podcastSearchTranscripts, { episodes, query: 'honey' }),
    ]) {
      const { notice, structured } = await call();
      expect(structured.results).toHaveLength(1);
      expect(notice?.split(first)).toHaveLength(2);
      expect(notice).toContain(second);
      expect(notice).toMatch(/feed 7004.*1 other feed.*podcast_get_shows/);
    }
    for (const episode of [second, `pod.link/1600000001/episode/${b64('absent')}`]) {
      const { notice } = await ask(podcastGetTranscript, { episode });
      expect(notice).toContain(episode);
      expect(notice).toMatch(/feed 7004.*1 other feed.*podcast_get_shows/);
    }
    const plain = await ask(podcastGetEpisodes, { episodes: ['7004/g1'] });
    expect(plain.notice).toBeUndefined();
  });

  const SLASH_GUID = 'gid://art19-episode-locator/V0/Nnbbnt3_8tsgdS3lcA-HfPgyQ3yfN0IV2HEtGqKtND8';
  const MD5_GUID = '560776fc-e337-11ef-93dc-638793d73d19';
  const FALLBACK_TOKEN = 'a0c0'.repeat(8);
  const FALLBACK_GUID = 'kG4'.repeat(8);
  const T_URL = 'https://t.example/ep.vtt';

  const makeFeed = () =>
    rss(
      [
        '<title>Hive Hour</title>',
        item('ep-one', {
          day: '2024-04-01',
          rest: transcriptLink(T_URL, 'text/vtt', 'en'),
          title: 'Episode One',
        }),
        item(SLASH_GUID, {
          day: '2024-03-15',
          rest: transcriptLink(T_URL, 'text/vtt', 'en'),
          title: 'Slash GUID Episode',
        }),
        item(MD5_GUID, {
          day: '2024-03-01',
          rest: transcriptLink(T_URL, 'text/vtt', 'en'),
          title: 'MD5 Episode',
        }),
        item(FALLBACK_GUID, {
          day: '2024-02-01',
          title: 'Fallback Base64 Episode',
        }),
      ].join(''),
    );

  it('resolves base64, base64url, percent-encoded, slash GUID, MD5, and 32-hex base64 fallback in podcast_get_episodes', async () => {
    const { host } = serveShows({ 7001: makeFeed() });
    const slashLink = `pod.link/1056838077/episode/${encodeURIComponent(b64(SLASH_GUID))}`;
    const urlLink = `https://www.EPISODES.FM/1056838077/EPISODE/${b64url('ep-one')}/?utm=1#frag`;
    const md5Link = `https://pod.link/1056838077/episode/${md5(MD5_GUID).toUpperCase()}`;
    const fallbackLink = `episodes.fm/1056838077/episode/${FALLBACK_TOKEN}`;
    const missingMd5 = `pod.link/1056838077/episode/${md5('does-not-exist')}`;

    const { blocks, structured } = await ask(podcastGetEpisodes, {
      episodes: [slashLink, urlLink, md5Link, fallbackLink, missingMd5],
    });
    expect(host.count).toBe(1);
    expect(
      structured.results.map(({ episode, found, input, miss, title }) => ({
        episode,
        found,
        input,
        miss,
        title,
      })),
    ).toEqual([
      {
        episode: `7001/${SLASH_GUID}`,
        found: true,
        input: slashLink,
        miss: undefined,
        title: 'Slash GUID Episode',
      },
      {
        episode: '7001/ep-one',
        found: true,
        input: urlLink,
        miss: undefined,
        title: 'Episode One',
      },
      {
        episode: `7001/${MD5_GUID}`,
        found: true,
        input: md5Link,
        miss: undefined,
        title: 'MD5 Episode',
      },
      {
        episode: `7001/${FALLBACK_GUID}`,
        found: true,
        input: fallbackLink,
        miss: undefined,
        title: 'Fallback Base64 Episode',
      },
      {
        episode: missingMd5,
        found: false,
        input: undefined,
        miss: 'not_listed',
        title: undefined,
      },
    ]);
    // Unresolved MD5 omits input completely; resolved links carry input on both surfaces.
    expect(structured.results[4]).not.toHaveProperty('input');
    const shown = sections(blocks, 2);
    expect(textOf(shown[0] ?? [])).toContain(slashLink);
    expect(textOf(shown[0] ?? [])).toContain(`7001/${SLASH_GUID}`);
    expect(textOf(shown[2] ?? [])).toContain(md5Link);
    expect(textOf(shown[2] ?? [])).toContain(`7001/${MD5_GUID}`);
    expect(textOf(shown[4] ?? [])).toContain(missingMd5);
    expect(textOf(shown[4] ?? [])).not.toContain('Input:');
  });

  it('resolves MD5 and base64 links in podcast_search_transcripts and podcast_get_transcript with canonical episode and input', async () => {
    const { host } = serveShows({ 7001: makeFeed() });
    host.serve(T_URL, vtt(['Mara', 'Golden honey in every hive.']));
    const md5Link = `pod.link/1056838077/episode/${md5(MD5_GUID)}`;
    const b64Link = `episodes.fm/1056838077/episode/${b64('ep-one')}`;
    const silentMd5 = `pod.link/1056838077/episode/${md5(FALLBACK_GUID)}`;
    const missingMd5 = `pod.link/1056838077/episode/${md5('missing')}`;

    const searched = await ask(podcastSearchTranscripts, {
      episodes: [md5Link, b64Link, silentMd5, missingMd5],
      query: 'honey',
    });
    expect(
      searched.structured.results.map(({ episode, input, status }) => ({ episode, input, status })),
    ).toEqual([
      { episode: `7001/${MD5_GUID}`, input: md5Link, status: 'searched' },
      { episode: '7001/ep-one', input: b64Link, status: 'searched' },
      { episode: `7001/${FALLBACK_GUID}`, input: silentMd5, status: 'no_transcript' },
      { episode: missingMd5, input: undefined, status: 'not_listed' },
    ]);
    expect(searched.structured.results[3]).not.toHaveProperty('input');
    const searchSections = sections(searched.blocks, 2);
    expect(textOf(searchSections[0] ?? [])).toContain(`7001/${MD5_GUID}`);
    expect(textOf(searchSections[0] ?? [])).toContain(md5Link);
    expect(textOf(searchSections[2] ?? [])).toContain(`7001/${FALLBACK_GUID}`);
    expect(textOf(searchSections[2] ?? [])).toContain(silentMd5);
    expect(textOf(searchSections[3] ?? [])).not.toContain('Input:');

    const read = await ask(podcastGetTranscript, { episode: md5Link });
    expect(read.structured).toMatchObject({
      episode: `7001/${MD5_GUID}`,
      found: true,
      input: md5Link,
      title: 'MD5 Episode',
    });
    expect(textOf(read.blocks)).toContain(`7001/${MD5_GUID}`);
    expect(textOf(read.blocks)).toContain(md5Link);

    const missed = await ask(podcastGetTranscript, { episode: missingMd5 });
    expect(missed.structured).toMatchObject({ episode: missingMd5, found: false });
    expect(missed.structured).not.toHaveProperty('input');
    expect(textOf(missed.blocks)).not.toContain('Input:');
    expect(host.count).toBe(2); // 1 feed + 1 transcript cached
  });

  it('deduplicates across {feed_id}/{guid}, base64, and MD5 links after resolution with 1 feed request', async () => {
    const { host } = serveShows({ 7001: makeFeed() });
    host.serve(T_URL, vtt(['Mara', 'Sweet honey.']));
    const plain = `7001/${MD5_GUID}`;
    const b64Link = `https://pod.link/1056838077/episode/${b64(MD5_GUID)}`;
    const md5Link = `https://episodes.fm/1056838077/episode/${md5(MD5_GUID)}`;

    // Plain first: returns once without input, 1 HTTP request.
    const first = await ask(podcastGetEpisodes, { episodes: [plain, b64Link, md5Link] });
    expect(first.structured.results).toHaveLength(1);
    expect(first.structured.results[0]).toMatchObject({ episode: plain, found: true });
    expect(first.structured.results[0]).not.toHaveProperty('input');
    expect(host.count).toBe(1);

    // MD5 first: returns once with MD5 link as input, still uses cached feed (no refetch).
    const second = await ask(podcastGetEpisodes, { episodes: [md5Link, b64Link, plain] });
    expect(second.structured.results).toHaveLength(1);
    expect(second.structured.results[0]).toMatchObject({
      episode: plain,
      found: true,
      input: md5Link,
    });
    expect(host.count).toBe(1);

    // Same in podcast_search_transcripts: 1 transcript fetch total.
    const searched = await ask(podcastSearchTranscripts, {
      episodes: [md5Link, plain, b64Link],
      query: 'honey',
    });
    expect(searched.structured.results).toHaveLength(1);
    expect(searched.structured.results[0]).toMatchObject({
      episode: plain,
      input: md5Link,
      status: 'searched',
    });
    expect(host.count).toBe(2);
  });

  it('combines with #21 paged feeds: stops at page 2 for MD5 hit, and reports unread pages for MD5 miss', async () => {
    const p2 = `${feedUrl(7001)}?page=2`;
    const p3 = `${feedUrl(7001)}?page=3`;
    const { host } = serveShows({
      7001: rss(
        `<title>Paged</title><atom:link href="${p2}" rel="next"/>${item('ep-1', { day: '2024-04-02' })}`,
      ),
    });
    host.serve(
      p2,
      rss(
        `<atom:link href="${p3}" rel="next"/>${item('ep-2', { day: '2024-03-01', title: 'Page Two' })}`,
      ),
    );
    host.serve(p3, rss(item('ep-3', { day: '2024-02-01', title: 'Page Three' })));

    const md5Page2 = `pod.link/1056838077/episode/${md5('ep-2')}`;
    const hit = await ask(podcastGetEpisodes, { episodes: [md5Page2] });
    expect(host.count).toBe(2);
    expect(host.requests(p3)).toHaveLength(0);
    expect(hit.structured.results[0]).toMatchObject({
      episode: '7001/ep-2',
      found: true,
      input: md5Page2,
      title: 'Page Two',
    });

    // Unresolved MD5 when page 2 fails: keeps sent link, no input, unread-page guidance.
    const failP2 = `${feedUrl(7004)}?page=2`;
    const served2 = serveShows({
      7004: rss(`<atom:link href="${failP2}" rel="next"/>${item('ep-a', { day: '2024-04-01' })}`),
    });
    served2.host.serve(failP2, { status: 500 });
    const md5Miss = `pod.link/1600000001/episode/${md5('ep-old')}`;
    const miss = await ask(podcastGetEpisodes, { episodes: [md5Miss] });
    expect(miss.structured.results[0]).toMatchObject({
      episode: md5Miss,
      found: false,
      miss: 'not_listed',
    });
    expect(miss.structured.results[0]).not.toHaveProperty('input');
    expect(miss.structured.results[0]?.guidance).toMatch(/linked pages were not read/i);

    // Paged 32-hex fallback: page 1 has fallbackId, page 2 has no MD5 match -> fallback promoted after page 2.
    const fbP2 = `${feedUrl(7001)}?fb-page=2`;
    const served3 = serveShows({
      7001: rss(
        `<atom:link href="${fbP2}" rel="next"/>${item(FALLBACK_GUID, { day: '2024-04-02', title: 'Fallback On Page 1' })}`,
      ),
    });
    served3.host.serve(fbP2, rss(item('other-ep', { day: '2024-03-01' })));
    const fbLink = `pod.link/1056838077/episode/${FALLBACK_TOKEN}`;
    const fbHit = await ask(podcastGetEpisodes, { episodes: [fbLink] });
    expect(served3.host.count).toBe(2);
    expect(fbHit.structured.results[0]).toMatchObject({
      episode: `7001/${FALLBACK_GUID}`,
      found: true,
      input: fbLink,
      title: 'Fallback On Page 1',
    });
  });

  it('picks the best-ranked catalog feed for shared Apple IDs, reports unknown Apple IDs, rejects malformed tokens, and preserves deferred as sent', async () => {
    const { host } = serveShows({
      7003: rss(item('ep-shared', { title: 'From Lower' })),
      7004: rss(item('ep-shared', { title: 'From Best' })),
    });
    const bestLink = `pod.link/1600000001/episode/${b64('ep-shared')}`;
    const unknownLink = `pod.link/1999999999/episode/${b64('ep-x')}`;
    const badToken = 'pod.link/1600000001/episode/%ZZ';

    const { structured } = await ask(podcastGetEpisodes, {
      episodes: [bestLink, unknownLink, badToken],
    });
    expect(structured.results[0]).toMatchObject({
      episode: '7004/ep-shared',
      found: true,
      input: bestLink,
      title: 'From Best',
    });
    expect(structured.results[1]).toMatchObject({
      episode: unknownLink,
      found: false,
      miss: 'not_in_catalog',
    });
    expect(structured.results[1]?.guidance).toMatch(/Apple Podcasts ID 1999999999/);
    expect(structured.results[2]).toMatchObject({
      episode: badToken,
      found: false,
      miss: 'invalid_reference',
    });
    expect(host.requests(feedUrl(7003))).toHaveLength(0);
    expect(host.requests(feedUrl(7004))).toHaveLength(1);

    // All malformed tokens fail with invalid_episode_reference
    const badAll = await askInVain(podcastGetEpisodes, { episodes: [badToken] });
    expect(badAll).toMatchObject({ code: VALIDATION_ERROR, reason: 'invalid_episode_reference' });

    // Deferred entries remain as sent
    const many = Array.from(
      { length: 26 },
      (_, i) => `pod.link/1600000001/episode/${b64(`ep-${i}`)}`,
    );
    const paged = await ask(podcastGetEpisodes, { episodes: many });
    expect(paged.structured.deferred).toEqual([many[25]]);
  });

  it('gives Apple-specific guidance or error for Apple Podcasts ?i= links on all three episode tools', async () => {
    const { host } = serveShows({ 7001: makeFeed() });
    host.serve(T_URL, vtt(['Mara', 'Golden honey.']));
    const appleEp =
      'https://podcasts.apple.com/us/podcast/episode-280-cridle-tickle/id1056838077?i=1000807033345';

    // Mixed batch in podcast_get_episodes & podcast_search_transcripts
    const mixedGet = await ask(podcastGetEpisodes, { episodes: ['7001/ep-one', appleEp] });
    expect(mixedGet.structured.results[1]).toMatchObject({
      episode: appleEp,
      found: false,
      miss: 'invalid_reference',
    });
    expect(mixedGet.structured.results[1]?.guidance).toMatch(
      /Apple.*episode number.*podcast_list_episodes.*title/i,
    );

    const mixedSearch = await ask(podcastSearchTranscripts, {
      episodes: ['7001/ep-one', appleEp],
      query: 'honey',
    });
    expect(mixedSearch.structured.results[1]).toMatchObject({
      episode: appleEp,
      status: 'invalid_reference',
    });
    expect(mixedSearch.structured.results[1]?.guidance).toMatch(
      /Apple.*episode number.*podcast_list_episodes.*title/i,
    );

    // All-invalid in podcast_get_episodes, podcast_search_transcripts, and single in podcast_get_transcript
    for (const fail of [
      () => askInVain(podcastGetEpisodes, { episodes: [appleEp] }),
      () => askInVain(podcastSearchTranscripts, { episodes: [appleEp], query: 'honey' }),
      () => askInVain(podcastGetTranscript, { episode: appleEp }),
    ]) {
      const failure = await fail();
      expect(failure).toMatchObject({
        code: VALIDATION_ERROR,
        reason: 'invalid_episode_reference',
      });
      expect(failure.message).toMatch(/Apple.*episode number/i);
      expect(failure.hint).toMatch(/podcast_list_episodes.*title/i);
    }
  });
});
