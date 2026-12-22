/**
 * @fileoverview How much an element, an episode and a show may hold, and what a namespace declared
 * inside a feed leaves behind.
 * @module tests/services/feeds/feed-parser.limits.test
 */

import { describe, expect, it } from 'vitest';
import { parseFeed } from '@/services/feeds/feed-parser.js';
import { feedOf, onlyEpisode, rss } from '../../helpers/feeds.js';

const attributes = (count: number) => Array.from({ length: count }, (_, i) => ` a${i}=""`).join('');

describe('the attributes of one element', () => {
  it('may be 256, on every element of a feed', () => {
    const item = `<item${attributes(256)}><guid${attributes(256)}>1</guid><x${attributes(256)}/></item>`;
    expect(feedOf(rss(item.repeat(5))).episodes).toHaveLength(5);
  });

  it.each([
    ['an item', `<item${attributes(257)}><guid>1</guid></item>`],
    ['a field', `<item><guid${attributes(257)}>1</guid></item>`],
    ['an element that is not read', `<x${attributes(257)}/>`],
    ['markup in the notes', `<item><description><p${attributes(257)}>a</p></description></item>`],
    ['an element that never ends', `<item${attributes(100_000)}`],
  ])('are too many past that, on %s', (_name, channel) => {
    expect(parseFeed(rss(channel))).toEqual({ ok: false, reason: 'too_large' });
  });
});

describe('a value of one line', () => {
  /** Channel elements that hold `value` in one place each. */
  const PLACES: [name: string, channel: (value: string) => string][] = [
    ['the title of the show', (value) => `<title>${value}</title>`],
    ['someone the show credits', (value) => `<podcast:person>${value}</podcast:person>`],
    ['the title of an episode', (value) => `<item><title>${value}</title></item>`],
    ['the ID of an episode', (value) => `<item><guid>${value}</guid></item>`],
    [
      'the role of someone credited',
      (value) => `<item><podcast:person role="${value}">Ada</podcast:person></item>`,
    ],
    [
      'the title of a chapter',
      (value) =>
        `<item><guid>1</guid><psc:chapters xmlns:psc="http://podlove.org/simple-chapters"><psc:chapter start="1" title="${value}"/></psc:chapters></item>`,
    ],
  ];

  it.each(PLACES)('may have 10,000 characters: %s', (_name, channel) => {
    const value = 'a'.repeat(10_000);
    expect(JSON.stringify(feedOf(rss(channel(value))))).toContain(value);
    expect(parseFeed(rss(channel(`${value}a`)))).toEqual({ ok: false, reason: 'too_large' });
  });

  it('may be an address of as many', () => {
    const url = `https://e.example/${'a'.repeat(9_982)}`;
    const item = (address: string) => rss(`<item><link>${address}</link></item>`);
    expect(onlyEpisode(item(url)).pageUrl).toBe(url);
    expect(parseFeed(item(`${url}a`))).toEqual({ ok: false, reason: 'too_large' });
  });

  it('is measured as it is kept', () => {
    const image = `data:image/png;base64,${'A'.repeat(20_000)}`;
    const episode = onlyEpisode(
      rss(`<item><title>a${' \n'.repeat(10_000)}b</title><itunes:image href="${image}"/></item>`),
    );
    expect(episode).toMatchObject({ title: 'a b' });
    expect(episode).not.toHaveProperty('imageUrl');
  });
});

describe('one episode', () => {
  it('may have notes of close to a million characters, and a picture inside them of any size', () => {
    const notes = 'a'.repeat(999_000);
    const picture = `<img src="data:image/png;base64,${'A'.repeat(2_000_000)}">`;
    const item = `<item><guid>1</guid><description><![CDATA[<p>${notes}</p>${picture}]]></description></item>`;
    expect(onlyEpisode(rss(item)).notes).toBe(notes);
  });

  it.each([
    ['its notes alone', `<description>${'a'.repeat(1_000_001)}</description>`],
    [
      'its notes with the rest',
      `<description>${'a'.repeat(999_999)}</description><title>two</title>`,
    ],
    ['the marks its notes become', `<description>${'&lt;li&gt;a'.repeat(300_000)}</description>`],
    ['the people it credits', `<podcast:person>${'a'.repeat(9_999)}</podcast:person>`.repeat(101)],
  ])('is too large with over a million: %s', (_name, fields) => {
    expect(parseFeed(rss(`<item>${fields}</item>`))).toEqual({ ok: false, reason: 'too_large' });
  });
});

it('a show is too large when what it says of itself is over a million characters', () => {
  const person = `<podcast:person>${'a'.repeat(9_999)}</podcast:person>`;
  expect(feedOf(rss(person.repeat(100))).people).toHaveLength(100);
  expect(parseFeed(rss(person.repeat(101)))).toEqual({ ok: false, reason: 'too_large' });
});

it('a language of over 100 characters is none', () => {
  const feed = (language: string) =>
    feedOf(
      rss(
        `<language>${language}</language><item><podcast:transcript url="https://e.example/t" language="${language}"/></item>`,
      ),
    );
  const language = `x-${'a'.repeat(98)}`;
  expect(feed(language)).toMatchObject({ language, episodes: [{ transcripts: [{ language }] }] });
  expect(feed(`${language}a`)).not.toHaveProperty('language');
  expect(feed(`${language}a`).episodes[0]?.transcripts).toEqual([{ url: 'https://e.example/t' }]);
});

it('gives a prefix back its meaning after an element that used it for something else', () => {
  const inner = '<p:x xmlns:p="urn:other" xmlns:q="urn:more"><p:title>No</p:title></p:x>';
  const xml = rss(
    `${inner}<item>${inner}<guid>1</guid><p:season>3</p:season><q:season>9</q:season></item>`,
    'xmlns:p="http://www.itunes.com/dtds/podcast-1.0.dtd"',
  );
  expect(feedOf(xml).episodes).toMatchObject([{ id: '1', season: 3 }]);
});
