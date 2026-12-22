/**
 * @fileoverview A document that breaks its parser: what is reported, and that nothing is quoted.
 * No document is known to do it, so the parsers here fail when they meet a certain word.
 * @module tests/services/feeds/feed-index.faults.test
 */

import { describe, expect, it, vi } from 'vitest';
import { describeFault, FeedIndex } from '@/services/feeds/feed-index.js';
import { answersOf, FEED, loadOf, present, TRANSCRIPT } from '../../helpers/feed-index.js';
import { rss } from '../../helpers/feeds.js';

const { failOn } = vi.hoisted(() => ({
  /** A parser that throws an error quoting a document that holds the word POISON. */
  failOn: <Rest extends unknown[], Result>(parse: (text: string, ...rest: Rest) => Result) =>
    ((text, ...rest) => {
      if (!text.includes('POISON')) return parse(text, ...rest);
      throw Object.assign(new RangeError(`Cannot read ${text}`), { code: 'ERR_POISON' });
    }) satisfies typeof parse,
}));

vi.mock('@/services/feeds/feed-parser.js', async (original) => {
  const { parseFeed } = await original<typeof import('@/services/feeds/feed-parser.js')>();
  return { parseFeed: failOn(parseFeed) };
});
vi.mock('@/services/feeds/chapters.js', async (original) => {
  const { parseChapters } = await original<typeof import('@/services/feeds/chapters.js')>();
  return { parseChapters: failOn(parseChapters) };
});
vi.mock('@/services/feeds/transcript-parser.js', async (original) => {
  const { parseTranscript } =
    await original<typeof import('@/services/feeds/transcript-parser.js')>();
  return { parseTranscript: failOn(parseTranscript) };
});

const details = { operation: 'details' } as const;
const DOCUMENT = rss('<title>POISON</title><managingEditor>olive@owner.example</managingEditor>');

describe('a broken parser', () => {
  it.each([
    ['a feed', FEED, details, 'not_a_feed'],
    [
      'chapters',
      { kind: 'chapters', url: 'https://files.example.com/1.json' },
      { operation: 'chapters' },
      'unreadable',
    ],
    ['a transcript', TRANSCRIPT, { limit: 1, offset: 0, operation: 'passages' }, 'unreadable'],
  ] as const)(
    'costs %s, and names the error and its place without a word of the file',
    (_name, file, question, reason) => {
      const result = new FeedIndex().load(
        loadOf(DOCUMENT, { file, questions: [question] }),
        present,
      );
      expect(result).toEqual({ fault: expect.any(String), ok: false, reason });
      const { fault = '' } = result as { fault?: string };
      expect(fault).toMatch(/^RangeError \(ERR_POISON\) at .+:\d+:\d+/);
      expect(fault).not.toMatch(/POISON<|olive|owner|Cannot read|rss/);
      expect(fault).not.toContain('\n');
    },
  );

  it('leaves the other files and the copy from before as they are', () => {
    const index = new FeedIndex();
    const good = rss('<title>Hive Hour</title><item><guid>a</guid></item>');
    answersOf(index.load(loadOf(good, { questions: [details] }), present));
    index.load(loadOf(DOCUMENT, { questions: [details], readAtMs: 2_000 }), present);
    expect(index.ask(FEED, details, 0, present)).toMatchObject({ hit: true, readAtMs: 1_000 });
    const other = { ...FEED, url: 'https://feeds.example.com/other.xml' };
    const next = index.load(loadOf(good, { file: other, questions: [details] }), present);
    expect(answersOf(next)).toMatchObject([{ episodesInFeed: 1 }]);
  });
});

describe('what is reported of an error', () => {
  it('is its name and at most five places', () => {
    const error = new TypeError('The secret word is honey.');
    error.stack = [
      'TypeError: The secret word is honey.',
      ...Array.from(
        { length: 8 },
        (_, line) => `    at step${line} (/srv/feed-parser.js:${line}:7)`,
      ),
    ].join('\n');
    expect(describeFault(error)).toBe(
      'TypeError at step0 (/srv/feed-parser.js:0:7) at step1 (/srv/feed-parser.js:1:7) at step2 (/srv/feed-parser.js:2:7) at step3 (/srv/feed-parser.js:3:7) at step4 (/srv/feed-parser.js:4:7)',
    );
  });

  it('is no line of its message, one shaped like a place included', () => {
    const error = new SyntaxError('Unexpected text:\n    at olive@owner.example:1:2\nend');
    expect(describeFault(error)).toMatch(/^SyntaxError at .+:\d+:\d+/);
    expect(describeFault(error)).not.toContain('olive');
    // Without the message in it, nothing says where the places begin.
    error.stack = 'SyntaxError\n    at olive@owner.example:1:2';
    expect(describeFault(error)).toBe('SyntaxError');
  });

  it('is only its type when it is no error at all', () => {
    expect(describeFault('honey')).toBe('string');
    expect(describeFault(undefined)).toBe('undefined');
  });
});
