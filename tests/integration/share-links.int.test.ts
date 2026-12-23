/**
 * @fileoverview Links of podcast services that hold a show's Apple ID, through each of the three
 * tools that take `shows`, over a small catalog and a fake network.
 * @module tests/integration/share-links.int.test
 */

import { describe, expect, it, vi } from 'vitest';
import { podcastGetRelatedShows } from '@/mcp-server/tools/definitions/podcast-get-related-shows.tool.js';
import { podcastGetShows } from '@/mcp-server/tools/definitions/podcast-get-shows.tool.js';
import { podcastListEpisodes } from '@/mcp-server/tools/definitions/podcast-list-episodes.tool.js';
import { ask, serveShows, shareCatalog, smallFeed } from '../helpers/live-tools.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/feed-workers.js')).withCatalogAndFeedWorkers(await original()),
);

shareCatalog({
  7001: { itunesId: 1_056_838_077 },
  7002: { itunesId: 0, url: 'https://pod.link/1775699172.rss' },
});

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
  it('finds the show, each link with an answer of its own', async () => {
    serveShows({});
    const { structured } = await ask(podcastGetShows, { shows: LINKS });
    expect(
      structured.results.map(({ input, matched_by: by, show }) => [input, by, show?.feed_id]),
    ).toEqual(LINKS.map((link) => [link, 'apple_id', 7001]));
    const related = await ask(podcastGetRelatedShows, { shows: LINKS });
    expect(related.structured.inputs.map(({ feed_id: id, input }) => [input, id])).toEqual(
      LINKS.map((link) => [link, 7001]),
    );
  });

  it('is the same show as its plain ID, whose episodes are listed once', async () => {
    const { host } = serveShows({ 7001: smallFeed('Hive Hour') });
    const { structured } = await ask(podcastListEpisodes, {
      shows: ['1056838077', ...LINKS, 'id1056838077', '7001'],
    });
    expect(structured.feeds.map(({ feed_id: id }) => id)).toEqual([7001]);
    expect(structured.episodes.map(({ episode }) => episode)).toEqual(['7001/g1']);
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
});
