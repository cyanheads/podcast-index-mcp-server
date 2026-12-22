/**
 * @fileoverview What a caller may send for a show, and what each form is read as.
 * @module tests/services/catalog/show-reference.test
 */

import { describe, expect, it } from 'vitest';
import { parseShowReference, type ShowReference } from '@/services/catalog/show-reference.js';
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
