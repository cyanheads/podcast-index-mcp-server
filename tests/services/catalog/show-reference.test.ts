/**
 * @fileoverview What a caller may send for a show, and what each form is read as.
 * @module tests/services/catalog/show-reference.test
 */

import { describe, expect, it } from 'vitest';
import {
  type EpisodeLink,
  parseEpisodeLink,
  parseShowReference,
  type ShowReference,
} from '@/services/catalog/show-reference.js';
import { expectLinearCost } from '../../helpers/growth.js';

type Cases = [input: string, reference: ShowReference][];

const guid = '917393e3-1b1e-5cef-ace4-edaa54e1f810';
const link = (url: string, platform?: string): ShowReference => ({
  kind: 'feed_url',
  url,
  ...(platform !== undefined && { platform }),
});

describe('a number', () => {
  it.each<Cases[number]>([
    ['920666', { kind: 'feed_id', feedId: 920_666 }],
    ['  920666\n', { kind: 'feed_id', feedId: 920_666 }],
    // Podcast Index is far below 70 million, and Apple starts above 73 million.
    ['69999999', { kind: 'feed_id', feedId: 69_999_999 }],
    ['70000000', { kind: 'apple_id', appleId: 70_000_000 }],
    ['1584274529', { kind: 'apple_id', appleId: 1_584_274_529 }],
    ['id1584274529', { kind: 'apple_id', appleId: 1_584_274_529 }],
    ['ID304', { kind: 'apple_id', appleId: 304 }],
    ['9007199254740991', { kind: 'apple_id', appleId: 9_007_199_254_740_991 }],
    // Past the integers a double holds, where it would become another number.
    ['9007199254740993', { kind: 'unrecognized' }],
    ['id9007199254740993', { kind: 'unrecognized' }],
    ['-5', { kind: 'unrecognized' }],
    ['1.5', { kind: 'unrecognized' }],
    ['1e6', { kind: 'unrecognized' }],
  ])('%j is %o', (input, reference) => {
    expect(parseShowReference(input)).toEqual(reference);
  });
});

describe('a GUID', () => {
  it.each([
    guid,
    guid.toUpperCase(),
    guid.replaceAll('-', ''),
    `urn:uuid:${guid}`,
    `URN:UUID:${guid}`,
    ` ${guid} `,
  ])('%j is read in its usual form', (input) => {
    expect(parseShowReference(input)).toEqual({ kind: 'podcast_guid', guid });
  });

  it.each([guid.slice(1), `${guid}0`, guid.replace('9', 'g')])('%j is none', (input) => {
    expect(parseShowReference(input)).toEqual({ kind: 'unrecognized' });
  });
});

describe('a link to Apple Podcasts', () => {
  it.each([
    'https://podcasts.apple.com/us/podcast/hive-hour/id1584274529',
    'https://podcasts.apple.com/podcast/id1584274529/',
    'https://podcasts.apple.com/us/podcast/an-episode/id1584274529?i=1000640000000',
    'podcasts.apple.com/podcast/id1584274529',
    'https://itunes.apple.com/us/podcast/id1584274529?mt=2',
    'HTTPS://WWW.Podcasts.Apple.com/podcast/id1584274529',
    'HTTPS://PODCASTS.APPLE.COM/US/PODCAST/HIVE-HOUR/ID1584274529',
    'https://embed.podcasts.apple.com/us/podcast/hive-hour/id1584274529',
    'https://geo.itunes.apple.com/us/podcast/hive-hour/id1584274529?mt=2',
    'https://geo.podcasts.apple.com/us/podcast/hive-hour/id1584274529',
    'https://embed.itunes.apple.com/us/podcast/hive-hour/id1584274529',
    // The show's own name starts like an ID.
    'https://podcasts.apple.com/us/podcast/id2020-in-review/id1584274529',
    'https://itunes.apple.com/WebObjects/MZStore.woa/wa/viewPodcast?id=1584274529',
  ])('%s holds the ID', (input) => {
    expect(parseShowReference(input)).toEqual({ kind: 'apple_id', appleId: 1_584_274_529 });
  });

  it.each([
    'https://podcasts.apple.com/us/browse',
    'https://podcasts.apple.com/us/podcast/id2020-in-review',
    'https://itunes.apple.com/lookup?id=12ab',
    'https://podcasts.apple.com/podcast/id99999999999999999999',
  ])('%s holds none', (input) => {
    expect(parseShowReference(input)).toEqual({ kind: 'unrecognized' });
  });

  it.each([
    // Apple hosts feeds of its own there, and these are shows' addresses in the catalog.
    'https://applehosted.podcasts.apple.com/apple_keynotes/apple_keynotes.xml',
    'https://applehosted.podcasts.apple.com/eaas/us/special_event/gladwell/gladwell.xml',
    'http://ax.itunes.apple.com/WebObjects/MZStoreServices.woa/ws/RSS/topsongs/limit=10/xml',
    'https://itunesu.itunes.apple.com/feed/id1027539753',
    'https://podcasts.apple.com.example.org/podcast/id1584274529',
    'https://music.apple.com/us/album/id1584274529',
  ])('%s is none, but an address', (input) => {
    expect(parseShowReference(input)).toEqual(link(input));
  });
});

describe('a share link that holds the Apple ID', () => {
  /** Every service, with its address up to the ID. */
  const services = [
    'pod.link/',
    'castro.fm/itunes/',
    'overcast.fm/itunes',
    'episodes.fm/',
    'pca.st/itunes/',
    'podfollow.com/',
    'plinkhq.com/i/',
    'podcastrepublic.net/podcast/',
  ];
  const beforeId = services.flatMap((start) => [
    start,
    `https://${start}`,
    `http://www.${start}`,
    `HTTPS://WWW.${start.toUpperCase()}`,
    `https://${start}000`,
  ]);
  const afterId = ['', '/', '?view=apps&sort=popularity', '/view', '/hive-hour?i=1#top', '#top'];

  it.each(beforeId)('%s<n> is read as that ID, whatever comes after it', (start) => {
    for (const end of afterId) {
      expect(parseShowReference(`${start}1056838077${end}`), end).toEqual({
        kind: 'apple_id',
        appleId: 1_056_838_077,
      });
    }
  });

  it.each(services)('%s<n> past the integers a double holds is no reference', (start) => {
    expect(parseShowReference(`https://${start}9007199254740991`)).toEqual({
      kind: 'apple_id',
      appleId: 9_007_199_254_740_991,
    });
    expect(parseShowReference(`https://${start}9007199254740993`)).toEqual({
      kind: 'unrecognized',
    });
  });

  it.each(services)('%s with anything but a whole number is an address', (start) => {
    for (const end of ['1056838077.rss', '1056838077abc', 'x1056838077', '1056838077%20', '']) {
      const input = `https://${start}${end}`;
      expect(parseShowReference(input)).toEqual(link(input));
    }
  });

  it.each([
    // The feed address of show 7221202.
    'https://pod.link/1775699172.rss',
    'https://pod.link/the-daily',
    'https://pod.link/aHR0cHM6Ly9mZWVkcy5leGFtcGxlLmNvbS9mZWVk',
    'https://pod.link/show/1056838077',
    'https://castro.fm/1056838077',
    'https://castro.fm/podcast/07258187-e1ff-4848-8d9e-43ae26ff075e',
    'https://castro.fm/episode/AbCdEf',
    'https://overcast.fm/1056838077',
    'https://overcast.fm/itunes/1056838077',
    'https://overcast.fm/p4858784-6rZxwl',
    'https://overcast.fm/+AbCdEfGh',
    'https://pca.st/1056838077',
    'https://pca.st/2y6anpge',
    'https://pca.st/podcast/5a031570-ad31-0138-e6a4-0acc26574db2',
    'https://plinkhq.com/1056838077',
    'https://podcastrepublic.net/1056838077',
    // Other hosts, and Castbox, whose numbers are its own.
    'https://blog.pod.link/1056838077',
    'https://notpod.link/1056838077',
    'https://pod.link.example.org/1056838077',
    'https://example.org/pod.link/1056838077',
    'https://castbox.fm/channel/id1056838077',
  ])('%s is none, but an address', (input) => {
    expect(parseShowReference(input)).toEqual(link(input));
  });

  it('costs in proportion to its length', () => {
    for (const start of ['pod.link/', 'https://podcasts.apple.com/id']) {
      expectLinearCost((size) => `${start}${'1'.repeat(size)}x`, parseShowReference, 100);
      expectLinearCost((size) => `${start}${'1/id'.repeat(size)}x`, parseShowReference, 100);
    }
  });
});

describe('a link to Podcast Index', () => {
  it.each([
    'https://podcastindex.org/podcast/920666',
    'https://www.podcastindex.org/podcast/920666/',
    'podcastindex.org/podcast/920666?episode=1',
  ])('%s holds the feed ID', (input) => {
    expect(parseShowReference(input)).toEqual({ kind: 'feed_id', feedId: 920_666 });
  });

  it.each([
    'https://podcastindex.org/search?q=hive',
    'https://podcastindex.org/podcast/hive',
    'https://podcastindex.org/podcast/99999999999999999999',
  ])('%s holds none', (input) => {
    expect(parseShowReference(input)).toEqual({ kind: 'unrecognized' });
  });

  it('is only for its own host', () => {
    const input = 'https://feeds.podcastindex.org/podcast/920666';
    expect(parseShowReference(input)).toEqual(link(input));
  });
});

describe('an address', () => {
  it.each([
    'https://feeds.example.com/hive.xml',
    'http://feeds.example.com:8080/rss?id=5&format=full#top',
    'feed://feeds.example.com/hive.xml',
    'feeds.example.com/hive.xml',
    'feeds.example.com:8080/rss',
    'https://bücher.example/rss',
  ])('%s is taken as it is', (input) => {
    expect(parseShowReference(`  ${input} `)).toEqual(link(input));
  });

  it.each([
    ['https://open.spotify.com/show/4rOoJ6Egrf8K2IrywzwOMk', 'Spotify'],
    ['open.spotify.com/show/4rOoJ6Egrf8K2IrywzwOMk', 'Spotify'],
    // Some of these links are feeds, so they are still looked up.
    ['https://www.youtube.com/feeds/videos.xml?channel_id=UC_example', 'YouTube'],
    ['https://youtu.be/dQw4w9WgXcQ', 'YouTube'],
    ['https://music.youtube.com/playlist?list=PL_example', 'YouTube'],
    ['https://music.amazon.com/podcasts/0a1b2c3d', 'Amazon Music'],
    ['https://music.amazon.co.uk/podcasts/0a1b2c3d', 'Amazon Music'],
    ['https://notspotify.com/feed.xml', undefined],
    ['https://spotify.com.example.org/feed.xml', undefined],
    ['https://example.org/spotify.com/feed.xml', undefined],
  ])('%s names the platform %s', (input, platform) => {
    expect(parseShowReference(input)).toEqual(link(input, platform));
  });

  it('of Spotify can also be its own kind of URI', () => {
    expect(parseShowReference('spotify:show:4rOoJ6Egrf8K2IrywzwOMk')).toEqual({
      kind: 'unrecognized',
      platform: 'Spotify',
    });
  });
});

describe('any other text', () => {
  it.each([
    '',
    '   ',
    'The Hive Hour',
    'AC/DC',
    'Dr. Bee/Mr. Hive',
    'example.com',
    'localhost/feed.xml',
    '.example/feed.xml',
    'host@example.com/feed.xml',
    'https://',
    '__proto__',
  ])('%j is no reference', (input) => {
    expect(parseShowReference(input)).toEqual({ kind: 'unrecognized' });
  });

  it('with a host of over 1,000 characters is no reference', () => {
    const host = `${'a.'.repeat(600)}example.com`;
    expect(parseShowReference(`https://${host}/feed.xml`)).toEqual({ kind: 'unrecognized' });
    expect(parseShowReference(`${host}/feed.xml`)).toEqual({ kind: 'unrecognized' });
  });

  it('costs in proportion to its length', () => {
    const marks = (size: number) => 'a\u0301\u0323'.repeat(size);
    expectLinearCost((size) => `http://${marks(size)}`, parseShowReference, 100);
    expectLinearCost((size) => `a.${marks(size)}/feed`, parseShowReference, 100);
  });
});

describe('an episode share link', () => {
  const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
  const b64url = (text: string) => Buffer.from(text, 'utf8').toString('base64url');

  it.each<[string, EpisodeLink]>([
    [
      'pod.link/1309300649/episode/NWM3OWU2ZGEtYTdjNS00OWViLTgwMDItMjczZmNhNjIzYTUy',
      {
        kind: 'share_guid',
        appleId: 1_309_300_649,
        id: '5c79e6da-a7c5-49eb-8002-273fca623a52',
      },
    ],
    [
      'https://www.EPISODES.FM/001309300649/EPISODE/NWM3OWU2ZGEtYTdjNS00OWViLTgwMDItMjczZmNhNjIzYTUy/?utm=1#top',
      {
        kind: 'share_guid',
        appleId: 1_309_300_649,
        id: '5c79e6da-a7c5-49eb-8002-273fca623a52',
      },
    ],
    [
      'pod.link/1200361736/episode/Z2lkOi8vYXJ0MTktZXBpc29kZS1sb2NhdG9yL1YwL05uYmJudDNfOHRzZ2RTM2xjQS1IZlBneVEzeWZOMElWMkhFdEdxS3RORDg=',
      {
        kind: 'share_guid',
        appleId: 1_200_361_736,
        id: 'gid://art19-episode-locator/V0/Nnbbnt3_8tsgdS3lcA-HfPgyQ3yfN0IV2HEtGqKtND8',
      },
    ],
    [
      // Percent-encoded = (%3D), + (%2B), / (%2F) for standard base64 of "ep>?/" -> "ZXA+Py8="
      'https://pod.link/1584274529/episode/ZXA%2BPy8%3D',
      { kind: 'share_guid', appleId: 1_584_274_529, id: 'ep>?/' },
    ],
    [
      // Base64url (- and _) without padding for "ep>?/" -> "ZXA-Py8"
      `https://episodes.fm/1584274529/episode/${b64url('ep>?/')}`,
      { kind: 'share_guid', appleId: 1_584_274_529, id: 'ep>?/' },
    ],
    [
      // Whitespace and control characters in decoded GUID collapse like feed-parser.ts
      `pod.link/1584274529/episode/${b64('  ep\t\n\u0007one  ')}`,
      { kind: 'share_guid', appleId: 1_584_274_529, id: 'ep one' },
    ],
    [
      'pod.link/1740187810/episode/97572e9f77b22be6e785d2c4c7178c6b',
      {
        kind: 'share_md5',
        appleId: 1_740_187_810,
        md5: '97572e9f77b22be6e785d2c4c7178c6b',
      },
    ],
    [
      'HTTPS://WWW.POD.LINK/1740187810/Episode/97572E9F77B22BE6E785D2C4C7178C6B/?a=1#b',
      {
        kind: 'share_md5',
        appleId: 1_740_187_810,
        md5: '97572e9f77b22be6e785d2c4c7178c6b',
      },
    ],
    [
      // 32-hex token whose base64 bytes happen to be valid UTF-8 carries fallbackId
      `https://pod.link/1584274529/episode/${'a0c0'.repeat(8)}`,
      {
        kind: 'share_md5',
        appleId: 1_584_274_529,
        md5: 'a0c0'.repeat(8),
        fallbackId: 'kG4'.repeat(8),
      },
    ],
    [
      'https://podcasts.apple.com/us/podcast/episode-280-cridle-tickle/id1584274529?i=1000807033345',
      {
        kind: 'apple_episode',
        appleId: 1_584_274_529,
        episodeId: '1000807033345',
        title: 'episode-280-cridle-tickle',
      },
    ],
    [
      'geo.itunes.apple.com/us/podcast/show/id1584274529?i=1000807033345&mt=2#top',
      { kind: 'apple_episode', appleId: 1_584_274_529, episodeId: '1000807033345', title: 'show' },
    ],
    [
      'https://podcasts.apple.com/fr/podcast/%ZZ/id1584274529?i=1000',
      { kind: 'apple_episode', appleId: 1_584_274_529, episodeId: '1000' },
    ],
    [
      'https://embed.podcasts.apple.com/WebObjects/MZStore.woa/wa/viewPodcast?id=1584274529&i=1000',
      { kind: 'apple_episode', appleId: 1_584_274_529, episodeId: '1000' },
    ],
  ])('parses %s', (input, expected) => {
    expect(parseEpisodeLink(input)).toEqual(expected);
  });

  it.each([
    'https://pod.link/1309300649',
    'https://pod.link/1309300649.rss',
    'https://pod.link/1309300649/episode/',
    'https://pod.link/1309300649/episode/not-valid!',
    'https://pod.link/1309300649/episode/%ZZ',
    'https://pod.link/1309300649/episode/%E0%A4%A',
    'https://pod.link/1309300649/episode/abcde',
    'https://pod.link/1309300649/episode/YWJj=',
    'https://pod.link/1309300649/episode/YW+j-w==',
    'https://pod.link/1309300649/episode/%2F%2F8%3D', // invalid UTF-8 (0xff 0xff)
    'https://pod.link/1309300649/episode/ICAg', // whitespace only
    'https://pod.link/1309300649/episode/AA==', // control char only
    'https://pod.link/1309300649/episode/YWJj/extra',
    'https://pod.link/99999999999999999999/episode/YWJj',
    'https://castro.fm/itunes/1056838077/episode/YWJj',
    'https://podcasts.apple.com/us/podcast/hive-hour/id1584274529',
    'https://podcasts.apple.com/us/podcast/hive-hour/id1584274529?i=abc',
    'https://podcasts.apple.com/us/podcast/hive-hour/id1584274529?i=',
    'https://podcasts.apple.com/us/browse?i=1000807033345',
    'https://overcast.fm/itunes1056838077/hive-hour?i=1#top',
    '7001/g1',
    '',
  ])('rejects %j cleanly', (input) => {
    expect(parseEpisodeLink(input)).toBeUndefined();
  });

  it('costs in proportion to its length', () => {
    expectLinearCost(
      (size) => `https://pod.link/1309300649/episode/${'AAAA'.repeat(size)}!`,
      parseEpisodeLink,
      100,
    );
    expectLinearCost(
      (size) => `https://pod.link/${'1'.repeat(size)}/episode/${'a'.repeat(size)}`,
      parseEpisodeLink,
      100,
    );
  });
});
