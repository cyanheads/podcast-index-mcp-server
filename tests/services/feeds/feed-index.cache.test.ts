/**
 * @fileoverview Which copies of publishers' files are kept, for how long they answer, how a copy is
 * renewed, and which goes first when space runs out.
 * @module tests/services/feeds/feed-index.cache.test
 */

import { describe, expect, it } from 'vitest';
import { FeedIndex, type PublisherFile } from '@/services/feeds/feed-index.js';
import { answersOf, FEED, loadOf, present, TRANSCRIPT } from '../../helpers/feed-index.js';
import { rss } from '../../helpers/feeds.js';

const details = { operation: 'details' } as const;
const passages = { limit: 1, offset: 0, operation: 'passages' } as const;
const chapters = { operation: 'chapters' } as const;

const ONE_EPISODE = rss('<title>Hive Hour</title><item><guid>a</guid></item>');
const VTT = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nBees.\n';
const CHAPTERS = '{"version":"1.2.0","chapters":[{"startTime":0,"title":"In"}]}';

/** Feeds told apart by their address. */
const feed = (name: string): PublisherFile => ({ ...FEED, url: `https://example.com/${name}` });

/** Loads a document, and fails when it is not read. */
function keep(index: FeedIndex, file: PublisherFile, text: string, readAtMs = 1_000) {
  const question = file.kind === 'feed' ? details : file.kind === 'chapters' ? chapters : passages;
  answersOf(index.load(loadOf(text, { file, questions: [question], readAtMs }), present));
}

/** Whether there is a copy, whatever its age. */
const has = (index: FeedIndex, file: PublisherFile) =>
  'readAtMs' in index.ask(file, details, Number.POSITIVE_INFINITY, present);

describe('a copy', () => {
  it('answers while it is no older than asked for', () => {
    const index = new FeedIndex();
    expect(index.ask(FEED, details, 0, present)).toEqual({ hit: false });
    keep(index, FEED, ONE_EPISODE, 1_000);
    expect(index.ask(FEED, details, 1_000, present)).toMatchObject({
      answer: { episodesInFeed: 1 },
      hit: true,
      readAtMs: 1_000,
    });
    expect(index.ask(FEED, details, 1_001, present)).toEqual({
      hit: false,
      readAtMs: 1_000,
      validators: {},
    });
  });

  it('that is too old says when it was read and which version it is', () => {
    const index = new FeedIndex();
    const validators = { etag: '"1"', lastModified: 'Tue, 05 Mar 2024 10:00:00 GMT' };
    answersOf(index.load(loadOf(ONE_EPISODE, { questions: [], validators }), present));
    expect(index.ask(FEED, details, 1_001, present)).toEqual({
      hit: false,
      readAtMs: 1_000,
      validators,
    });
  });

  it('that is renewed counts as read now, answers, and keeps what was not sent again', () => {
    const index = new FeedIndex();
    const validators = { etag: '"1"', lastModified: 'Tue, 05 Mar 2024 10:00:00 GMT' };
    answersOf(index.load(loadOf(ONE_EPISODE, { questions: [], validators }), present));
    const renewed = index.renew(
      {
        file: FEED,
        questions: [details, { ids: ['a'], operation: 'episodes' }],
        readAtMs: 5_000,
        validators: { etag: '"2"' },
      },
      present,
    );
    expect(answersOf(renewed)).toMatchObject([{ episodesInFeed: 1 }, { episodes: [{ id: 'a' }] }]);
    expect(index.ask(FEED, details, 5_000, present)).toMatchObject({ hit: true, readAtMs: 5_000 });
    expect(index.ask(FEED, details, 5_001, present)).toEqual({
      hit: false,
      readAtMs: 5_000,
      validators: { etag: '"2"', lastModified: validators.lastModified },
    });
  });

  it('that is no longer there cannot be renewed', () => {
    const request = { file: FEED, questions: [details], readAtMs: 5_000, validators: {} };
    expect(new FeedIndex().renew(request, present)).toBeUndefined();
  });

  it('is replaced by a newer version', () => {
    const index = new FeedIndex();
    keep(index, FEED, ONE_EPISODE);
    keep(index, FEED, rss('<item><guid>a</guid></item><item><guid>b</guid></item>'), 2_000);
    expect(index.ask(FEED, details, 0, present)).toMatchObject({
      answer: { episodesInFeed: 2 },
      readAtMs: 2_000,
    });
  });

  it('stays when a later version cannot be read', () => {
    const index = new FeedIndex();
    keep(index, FEED, ONE_EPISODE);
    for (const [text, reason] of [
      ['<html><body>Closed</body></html>', 'not_a_feed'],
      ['', 'not_a_feed'],
      [ONE_EPISODE.slice(0, -10), 'truncated'],
    ] as const) {
      const request = loadOf(text, { questions: [details], readAtMs: 2_000 });
      expect(index.load(request, present)).toEqual({ ok: false, reason });
    }
    expect(index.ask(FEED, details, 0, present)).toMatchObject({ hit: true, readAtMs: 1_000 });
  });

  it('is of one address, read as one type', () => {
    const index = new FeedIndex();
    keep(index, TRANSCRIPT, VTT);
    const { declaredType: _, ...untyped } = TRANSCRIPT;
    for (const other of [untyped, { ...TRANSCRIPT, declaredType: 'text/html' }, FEED]) {
      expect(index.ask(other, passages, 0, present), JSON.stringify(other)).toEqual({ hit: false });
    }
    expect(index.ask(TRANSCRIPT, passages, 0, present)).toMatchObject({ hit: true });
  });
});

describe('questions that arrive with a file', () => {
  it('each get their own answer, in order', () => {
    const request = loadOf(ONE_EPISODE, {
      questions: [{ ids: ['a', 'b'], operation: 'episodes' }, details],
    });
    expect(answersOf(new FeedIndex().load(request, present))).toMatchObject([
      { episodes: [{ id: 'a' }, undefined], episodesInFeed: 1 },
      { episodesInFeed: 1, trailers: [] },
    ]);
  });

  it('are dropped once nobody waits, and the file is kept all the same', () => {
    const index = new FeedIndex();
    const gone = new Error('The caller has gone.');
    const leave = () => {
      throw gone;
    };
    expect(() => index.load(loadOf(ONE_EPISODE, { questions: [details] }), leave)).toThrow(gone);
    expect(index.ask(FEED, details, 0, present)).toMatchObject({ hit: true });
  });
});

describe('space', () => {
  /** A document of one byte a character, with one episode: 300 bytes more. */
  const sizeBytes = ONE_EPISODE.length + 300;

  it('is made by dropping the copy used longest ago', () => {
    const index = new FeedIndex({ feedCacheBytes: sizeBytes * 3 });
    for (const name of ['a', 'b', 'c']) keep(index, feed(name), ONE_EPISODE);
    index.ask(feed('a'), details, 0, present);
    keep(index, feed('d'), ONE_EPISODE);
    expect(['a', 'b', 'c', 'd'].map((name) => has(index, feed(name)))).toEqual([
      true,
      false,
      true,
      true,
    ]);
  });

  it('counts a renewed copy as used', () => {
    const index = new FeedIndex({ feedCacheBytes: sizeBytes * 2 });
    keep(index, feed('a'), ONE_EPISODE);
    keep(index, feed('b'), ONE_EPISODE);
    index.renew({ file: feed('a'), questions: [], readAtMs: 2_000, validators: {} }, present);
    keep(index, feed('c'), ONE_EPISODE);
    expect(['a', 'b', 'c'].map((name) => has(index, feed(name)))).toEqual([true, false, true]);
  });

  it('is given back by a copy that is replaced', () => {
    const index = new FeedIndex({ feedCacheBytes: sizeBytes * 2 });
    keep(index, feed('a'), ONE_EPISODE);
    for (let times = 0; times < 5; times++) keep(index, feed('b'), ONE_EPISODE);
    expect(has(index, feed('a'))).toBe(true);
  });

  it('is not made for a file larger than all of it, which is answered and not kept', () => {
    const index = new FeedIndex({ feedCacheBytes: sizeBytes });
    keep(index, feed('a'), ONE_EPISODE);
    keep(index, feed('big'), rss('<item><guid>a</guid></item>'.repeat(20)));
    expect(has(index, feed('big'))).toBe(false);
    expect(has(index, feed('a'))).toBe(true);
    // The version it held of that file is no longer the publisher's, so it goes.
    keep(index, feed('a'), rss('<item><guid>a</guid></item>'.repeat(20)));
    expect(has(index, feed('a'))).toBe(false);
  });

  const PSC = '<psc:chapters xmlns:psc="http://podlove.org/simple-chapters">';
  it.each([
    ['plain text and an episode', ONE_EPISODE, ONE_EPISODE.length + 300],
    ['accents, at one byte each', rss('<title>Café</title>'), rss('<title>Café</title>').length],
    [
      'any other script, at two bytes for every character',
      rss('<title>蜂</title>'),
      rss('<title>蜂</title>').length * 2,
    ],
    ...[
      ['a credit', '<podcast:person>Ada</podcast:person>'],
      ['a soundbite', '<podcast:soundbite startTime="1" duration="2"/>'],
      ['a transcript link', '<podcast:transcript url="https://example.com/1"/>'],
      ['a chapter', `${PSC}<psc:chapter start="0"/></psc:chapters>`],
    ].map(([name = '', inner]): [string, string, number] => {
      const xml = rss(`<item><guid>a</guid>${inner}</item>`);
      return [`an episode with ${name}`, xml, xml.length + 300 + 100];
    }),
  ])('counts %s', (_name, xml, bytes) => {
    const fits = new FeedIndex({ feedCacheBytes: bytes });
    keep(fits, FEED, xml);
    expect(has(fits, FEED)).toBe(true);
    const tooSmall = new FeedIndex({ feedCacheBytes: bytes - 1 });
    keep(tooSmall, FEED, xml);
    expect(has(tooSmall, FEED)).toBe(false);
  });

  it('is shared by transcripts and chapters, and not with feeds', () => {
    const chapterFile: PublisherFile = {
      kind: 'chapters',
      url: 'https://files.example.com/1.json',
    };
    // One cue and one chapter, 100 bytes each.
    const together = VTT.length + 100 + CHAPTERS.length + 100;
    const both = new FeedIndex({ fileCacheBytes: together });
    const oneOf = new FeedIndex({ fileCacheBytes: together - 1 });
    for (const index of [both, oneOf]) {
      keep(index, FEED, ONE_EPISODE);
      keep(index, TRANSCRIPT, VTT);
      keep(index, chapterFile, CHAPTERS);
      expect(has(index, chapterFile)).toBe(true);
      expect(has(index, FEED)).toBe(true);
    }
    expect(has(both, TRANSCRIPT)).toBe(true);
    expect(has(oneOf, TRANSCRIPT)).toBe(false);
  });
});

describe('a question of the wrong kind of file', () => {
  it('is this server’s own fault, and names no address', () => {
    const request = loadOf(CHAPTERS, {
      file: { kind: 'chapters', url: 'https://files.example.com/1.json' },
      questions: [details],
    });
    expect(() => new FeedIndex().load(request, present)).toThrow(
      'A chapters file cannot answer "details".',
    );
  });
});

describe('page metadata (bodyBytes and finalUrl)', () => {
  it('records decoded bodyBytes and resolves relative rel="next" against finalUrl across load, ask, and renew', () => {
    const index = new FeedIndex();
    const xml = rss('<atom:link rel="next" href="?page=2"/><item><guid>a</guid></item>');
    const finalUrl = 'https://cdn.example/shows/1/feed.xml';
    const loaded = index.load(
      loadOf(xml, {
        finalUrl,
        questions: [details, { count: 10, operation: 'list', order: 'newest', skip: 0 }],
      }),
      present,
    );
    expect(loaded).toMatchObject({
      bodyBytes: new TextEncoder().encode(xml).byteLength,
      finalUrl,
      ok: true,
    });
    if (loaded.ok) {
      expect(loaded.answers[0]).toMatchObject({ episodesInFeed: 1, hasMorePages: true });
      expect(loaded.answers[1]).toMatchObject({
        nextPageUrl: 'https://cdn.example/shows/1/feed.xml?page=2',
      });
    }

    const asked = index.ask(FEED, details, 0, present);
    expect(asked).toMatchObject({
      answer: { episodesInFeed: 1, hasMorePages: true },
      bodyBytes: new TextEncoder().encode(xml).byteLength,
      finalUrl,
      hit: true,
    });

    const renewed = index.renew(
      { file: FEED, questions: [details], readAtMs: 5_000, validators: {} },
      present,
    );
    expect(renewed).toMatchObject({
      bodyBytes: new TextEncoder().encode(xml).byteLength,
      finalUrl,
      ok: true,
    });
  });
});
