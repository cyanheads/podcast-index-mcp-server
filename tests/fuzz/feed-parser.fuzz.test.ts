/**
 * @fileoverview Random feeds: what a feed says comes back however it is written, a malformed
 * one is read without an error, and contact details never come out.
 * @module tests/fuzz/feed-parser.fuzz.test
 */

import * as fc from 'fast-check';
import { expect, it } from 'vitest';
import { parseFeed } from '@/services/feeds/feed-parser.js';
import { feedOf, rss } from '../helpers/feeds.js';

const seed = 20_261_222;

const words = fc
  .array(
    fc.constantFrom('hive', 'Queen', 'é', '東京', '🐝', '&', '<b>', '"', "'", ']]>', '7', '&copy'),
    { minLength: 1, maxLength: 5 },
  )
  .map((parts) => parts.join(' '));

/** One way to write text in XML. */
const style = fc.constantFrom<(text: string) => string>(
  (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
  (text) => `<![CDATA[${text.replaceAll(']]>', ']]]]><![CDATA[>')}]]>`,
  (text) => Array.from(text, (character) => `&#${character.codePointAt(0)};`).join(''),
  (text) =>
    Array.from(text, (character) => `&#x${character.codePointAt(0)?.toString(16)};`).join(''),
);

const episode = fc.record(
  {
    title: words,
    season: fc.nat(50),
    number: fc.nat(500),
    durationS: fc.integer({ min: 1, max: 20_000 }),
    publishedMs: fc
      .integer({ min: Date.UTC(1999, 0), max: Date.UTC(2040, 0) })
      .map((ms) => ms - (ms % 1_000)),
    explicit: fc.boolean(),
    aiContent: fc.boolean(),
    people: fc.array(fc.record({ name: words, role: fc.constantFrom('host', 'guest') }), {
      maxLength: 3,
    }),
  },
  { requiredKeys: ['people'] },
);

it('an episode says the same whatever the escaping, spacing and order of its elements', async () => {
  const written = fc.tuple(episode, style, fc.constantFrom('', '\n  '), fc.boolean());
  await fc.assert(
    fc.property(fc.array(written, { minLength: 1, maxLength: 4 }), (episodes) => {
      const items = episodes.map(([{ people, ...said }, write, space, isReversed], i) => {
        const elements = [
          `<guid>${write(`id-${i}`)}</guid>`,
          said.title && `<title>${write(said.title)}</title>`,
          said.season !== undefined && `<itunes:season>${said.season}</itunes:season>`,
          said.number !== undefined && `<itunes:episode>${said.number}</itunes:episode>`,
          said.durationS && `<itunes:duration>${said.durationS}</itunes:duration>`,
          said.publishedMs && `<pubDate>${new Date(said.publishedMs).toUTCString()}</pubDate>`,
          said.explicit !== undefined && `<itunes:explicit>${said.explicit}</itunes:explicit>`,
          said.aiContent !== undefined &&
            `<podcast:txt purpose="ai-content">${write(String(said.aiContent))}</podcast:txt>`,
          ...people.map(
            ({ name, role }) => `<podcast:person role="${role}">${write(name)}</podcast:person>`,
          ),
        ].filter((element) => typeof element === 'string');
        if (isReversed) elements.reverse();
        return `<item>${space}${elements.join(space)}${space}</item>`;
      });
      const expected = episodes.map(([{ people, ...said }, , , isReversed], i) => ({
        ...said,
        id: `id-${i}`,
        people: isReversed ? people.toReversed() : people,
        soundbites: [],
        transcripts: [],
      }));
      expect(feedOf(rss(items.join('')).replaceAll('><item', '>\n<item')).episodes).toEqual(
        expected,
      );
    }),
    { numRuns: 250, seed },
  );
});

it('IDs are unique, and a copy added at the top changes none below it', async () => {
  const guid = fc.constantFrom('a', 'b', 'a#2', 'a#3', 'a#2#2', 'b#2');
  const idsOf = (guids: string[]) =>
    feedOf(rss(guids.map((one) => `<item><guid>${one}</guid></item>`).join(''))).episodes.map(
      ({ id }) => id,
    );
  await fc.assert(
    fc.property(fc.array(guid, { minLength: 1, maxLength: 12 }), (guids) => {
      const ids = idsOf(guids);
      expect(new Set(ids).size).toBe(ids.length);
      // One more copy of the newest GUID, as when a host publishes an episode again.
      expect(idsOf([guids[0] as string, ...guids]).slice(1)).toEqual(ids);
    }),
    { numRuns: 400, seed },
  );
});

/** Elements that carry a contact detail, whole, so that the detail is never loose text. */
const CONTACTS = [
  '<podcast:txt purpose="verify">LEAKED</podcast:txt>',
  '<itunes:owner><itunes:name>LEAKED</itunes:name><itunes:email>LEAKED</itunes:email></itunes:owner>',
  '<itunes:email>LEAKED</itunes:email>',
  '<managingEditor>LEAKED</managingEditor>',
  '<webMaster>LEAKED</webMaster>',
  '<author>LEAKED</author>',
  '<dc:creator>LEAKED</dc:creator>',
  '<podcast:locked owner="LEAKED">LEAKED</podcast:locked>',
  '<podcast:person email="LEAKED" href="mailto:LEAKED">Ada</podcast:person>',
  '<podcast:funding url="mailto:LEAKED">Write in</podcast:funding>',
];
const FEED_TAGS =
  'channel item title guid link pubDate description content:encoded itunes:summary itunes:season podcast:person podcast:liveItem enclosure image p b a x:y'
    .split(' ')
    .flatMap((name) => [`<${name}>`, `</${name}>`]);
const soup = fc
  .array(
    fc.oneof(
      { weight: 6, arbitrary: fc.constantFrom(...FEED_TAGS) },
      { weight: 3, arbitrary: fc.constantFrom(...CONTACTS) },
      {
        weight: 3,
        arbitrary: fc.constantFrom(
          'text',
          ' ',
          '&amp;',
          '&',
          '&lt;p&gt;',
          '<![CDATA[<i>x</i>]]>',
          '<item>',
          '</item>',
          '<item xmlns:itunes="https://podcastindex.org/namespace/1.0">',
          '<own:email xmlns:own="http://www.itunes.com/dtds/podcast-1.0.dtd">LEAKED</own:email>',
          '<enclosure url="https://example.com/1.mp3" type="audio/mpeg"/>',
          '<podcast:transcript url="ftp://example.com/x"/>',
        ),
      },
    ),
    { maxLength: 50 },
  )
  .map((parts) => parts.join(''));

it('no contact detail comes out of a feed with elements missing, crossed or misplaced', async () => {
  let read = 0;
  await fc.assert(
    fc.property(soup, fc.constantFrom('', '<item><guid>a</guid>'), (parts, start) => {
      const result = parseFeed(rss(start + parts));
      expect(JSON.stringify(result)).not.toContain('LEAKED');
      if (result.ok && result.feed.episodes.length > 0) read++;
    }),
    { numRuns: 1_500, seed },
  );
  expect(read).toBeGreaterThan(500);
});

it('whatever is read from a malformed feed has the promised shape', async () => {
  const addresses = (value: unknown): string[] =>
    [
      ...JSON.stringify(value).matchAll(/"(?:url|link|pageUrl|imageUrl|chaptersUrl)":"([^"]*)/g),
    ].map(([, address = '']) => address);
  await fc.assert(
    fc.property(soup, (parts) => {
      const result = parseFeed(rss(`<item><guid>a</guid>${parts}`));
      if (!result.ok) return;
      const { episodes } = result.feed;
      expect(new Set(episodes.map(({ id }) => id)).size).toBe(episodes.length);
      for (const { id, title } of episodes) {
        expect(id).not.toBe('');
        for (const line of [id, title ?? 'x']) expect(line).toBe(line.replace(/\s+/g, ' ').trim());
      }
      for (const address of addresses(result.feed)) expect(address).toMatch(/^https?:/);
    }),
    { numRuns: 1_500, seed },
  );
});

it('any text at all is read or refused, never an error', async () => {
  const anything = fc.oneof(
    fc.string({ unit: 'binary', maxLength: 60 }),
    fc.string({
      unit: fc.constantFrom(...'<>/!?[]-="\' a:&;\0', '<rss>', '<![CDATA[', '<!--'),
      maxLength: 40,
    }),
  );
  await fc.assert(
    fc.property(anything, fc.boolean(), (body, isInFeed) => {
      expect([true, false]).toContain(parseFeed(isInFeed ? rss(body) : body).ok);
    }),
    { numRuns: 1_000, seed },
  );
});
