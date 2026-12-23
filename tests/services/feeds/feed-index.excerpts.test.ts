/**
 * @fileoverview What a list row says about an episode beyond its fields: the excerpt of its notes,
 * the types of its transcripts, and the ID it can be found by again.
 * @module tests/services/feeds/feed-index.excerpts.test
 */

import { describe, expect, it } from 'vitest';
import { type FeedList, type FeedRow, listEpisodes } from '@/services/feeds/feed-episodes.js';
import { FeedIndex } from '@/services/feeds/feed-index.js';
import { parseQuery } from '@/services/text/query-parser.js';
import { feedOf, rss } from '../../helpers/feeds.js';
import { expectLinearCost } from '../../helpers/growth.js';

const FEED = { kind: 'feed', url: 'https://feeds.example.com/hive-hour.xml' } as const;

/** Sends a feed to a new index with one question, and returns the answer. */
function ask<Answer>(xml: string, question: Parameters<FeedIndex['ask']>[1]): Answer {
  const { buffer } = Uint8Array.from(new TextEncoder().encode(xml));
  const result = new FeedIndex().load(
    { body: buffer, file: FEED, questions: [question], readAtMs: 0, validators: {} },
    () => {},
  );
  if (!result.ok) throw new Error(`Not read: ${result.reason}`);
  return result.answers[0] as Answer;
}

/** The only row of a feed with one episode, or of a search that finds it. */
function rowOf(item: string, query?: string): FeedRow {
  const { rows } = ask<FeedList>(rss(`<item><guid>a</guid>${item}</item>`), {
    count: 10,
    operation: 'list',
    order: 'newest',
    skip: 0,
    ...(query !== undefined && { query: parseQuery(query) }),
  });
  const [row] = rows;
  if (!row || rows.length > 1) throw new Error(`${rows.length} rows`);
  return row;
}

const excerptOf = (html: string, query?: string) =>
  rowOf(`<description><![CDATA[${html}]]></description>`, query).excerpt;

const LINK = '<a href="https://example.com/guide">the guide</a>';
const IMAGE = '<img src="https://example.com/hive.png" alt="A hive">';

describe('an excerpt', () => {
  it('leaves out where links and images point, and keeps what they show', () => {
    expect(excerptOf(`Read ${LINK} about ${IMAGE} bees.`)).toBe(
      'Read [the guide] about ![A hive] bees.',
    );
  });

  it.each([
    'https://example.com/a>b',
    'https://example.com/a>)b',
    'https://example.com/a<b',
    'https://example.com/a](<b',
    String.raw`https://example.com/a\b`,
    String.raw`https://example.com/a\>)b`,
    String.raw`https://example.com/a\\`,
    'https://example.com/?a=1&amp;amp;b=2',
    'https://example.com/a (b) [c]',
  ])('leaves out the whole of %s', (url) => {
    const html = `Read <a href="${url}">the guide</a> about <img src="${url}" alt="A hive"> bees.`;
    expect(excerptOf(html)).toBe('Read [the guide] about ![A hive] bees.');
  });

  it('leaves out an address that takes nearly all the room notes have', () => {
    const address = `(&lt;${'\\'.repeat(990_000)}&gt;)`;
    expect(excerptOf(`<pre>[the guide]${address} about bees</pre>`)).toBe(
      '``` [the guide] about bees ```',
    );
  });

  it('keeps the whole address the match is in, however it is written', () => {
    const html = `<a href="https://example.com/a>)b<honeycomb\\c">Buy</a> or ${LINK}.`;
    expect(excerptOf(html, 'honeycomb')).toBe(
      String.raw`[Buy](<https://example.com/a\>)b\<honeycomb\\c>) or [the guide].`,
    );
  });

  it('keeps an address that is written out as text', () => {
    expect(excerptOf('Write to https://example.com/guide for more.')).toContain(
      'https://example.com/guide',
    );
  });

  it('keeps the one address the match is in, and no other', () => {
    const html = `<a href="https://example.com/honeycomb">Buy</a> or ${LINK}.`;
    expect(excerptOf(html, 'honeycomb')).toBe(
      '[Buy](<https://example.com/honeycomb>) or [the guide].',
    );
    // A match in the label of the same link needs no address.
    expect(excerptOf(html, 'buy')).toBe('[Buy] or [the guide].');
  });

  it('finds the match where it is once the addresses before it are gone', () => {
    const sponsor = `<a href="https://sponsor.example.com/${'x'.repeat(80)}">Ad</a> `;
    const filler = 'word '.repeat(60);
    const html = `${sponsor.repeat(12)}${filler}magnetic hive ${filler}${sponsor.repeat(12)}`;
    const excerpt = excerptOf(html, 'magnetic') ?? '';
    // Up to 80 characters come before the match, less what it takes to begin at a word.
    expect(excerpt).toMatch(/^…(?:word ){12,16}magnetic hive (?:word ){20,40}word…$/);
    expect(excerpt.length).toBeGreaterThan(200);
    expect(excerpt.length).toBeLessThanOrEqual(240);
  });

  it('finds the match where it is after letters that are read as two', () => {
    // The 400 characters before the match are 700 once folded.
    const html = `${'ßæß '.repeat(100)}magnetic hive ${'word '.repeat(60)}`;
    const excerpt = excerptOf(html, 'magnetic') ?? '';
    expect(excerpt).toMatch(/^…(?:ßæß ){18,20}magnetic hive (?:word ){20,40}word…$/);
    expect(excerptOf(html, 'ssaess')).toMatch(/^(?:ßæß ){50,60}ßæß…$/);
  });

  it('is the opening when the match is in the title alone', () => {
    const notes = `<description><![CDATA[${LINK} ${'word '.repeat(80)}]]></description>`;
    const { excerpt, matchedIn } = rowOf(`<title>Magnetic</title>${notes}`, 'magnetic');
    expect(excerpt).toMatch(/^\[the guide\] (?:word )+word…$/);
    expect(matchedIn).toEqual(['title']);
  });

  /** Preformatted text reaches the excerpt as the publisher wrote it. */
  it.each([
    ['address openings', (size: number) => '](<'.repeat(size)],
    ['address openings with text after them', (size: number) => '](<bees '.repeat(size)],
    [
      'openings before one long address',
      (size: number) => `${'](<'.repeat(size)}${'x'.repeat(size)}`,
    ],
    ['one address without an end', (size: number) => `](<${'bees '.repeat(size)}`],
    ['backslashes in an address', (size: number) => `](<${'\\'.repeat(size)}`],
    ['escapes in an address', (size: number) => `](<${'\\<\\>'.repeat(size)}`],
    ['addresses that end without a bracket', (size: number) => '](<bees>'.repeat(size)],
    ['whole addresses', (size: number) => '](<bees>)'.repeat(size)],
  ])('costs in proportion to %s', (_what, textOf) => {
    const feedWith = (repeats: number) => {
      const html = `<pre>${textOf(repeats).replaceAll('<', '&lt;')}</pre>`;
      return feedOf(
        rss(`<item><guid>a</guid><description><![CDATA[${html}]]></description></item>`),
      );
    };
    const everything = { count: 1, order: 'newest', skip: 0 } as const;
    expectLinearCost(feedWith, (feed) => listEpisodes(feed, everything, () => {}), 100);
  });
});

describe('the transcript types of a row', () => {
  it('say so when a link declares none, so that only no transcript is an empty list', () => {
    const transcript = (attributes = '') =>
      `<podcast:transcript url="https://files.example.com/${encodeURIComponent(attributes)}" ${attributes}/>`;
    expect(rowOf('').transcriptTypes).toEqual([]);
    expect(rowOf(transcript()).transcriptTypes).toEqual(['not declared']);
    expect(
      rowOf(
        transcript('type="Text/VTT"') +
          transcript() +
          transcript('type="text/vtt" language="en"') +
          transcript('type=" "'),
      ).transcriptTypes,
    ).toEqual(['text/vtt', 'not declared']);
  });
});

describe('an ID with a control character in it', () => {
  it('finds its episode, written with the character or with a space', () => {
    const xml = rss('<item><guid>part\u0007one\u0085 end</guid><title>One</title></item>');
    const ids = ['part\u0007one\u0085 end', 'part one end', ' part\n\u0001one end', 'partone end'];
    const { episodes } = ask<{ episodes: ({ id: string; title?: string } | undefined)[] }>(xml, {
      ids,
      operation: 'episodes',
    });
    expect(episodes.map((episode) => episode?.id)).toEqual([
      'part one end',
      'part one end',
      'part one end',
      undefined,
    ]);
  });
});
