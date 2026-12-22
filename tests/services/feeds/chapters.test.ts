/**
 * @fileoverview The JSON chapters file.
 * @module tests/services/feeds/chapters.test
 */

import { describe, expect, it } from 'vitest';
import { parseChapters } from '@/services/feeds/chapters.js';
import { expectLinearCost } from '../../helpers/growth.js';

const chaptersOf = (...chapters: unknown[]) => {
  const result = parseChapters(JSON.stringify({ version: '1.2.0', chapters }));
  if (!result.ok) throw new Error('Not read as a chapters file.');
  return result.chapters;
};

describe('parseChapters', () => {
  it('reads every field of a chapter', () => {
    expect(
      chaptersOf({
        startTime: 65.5,
        endTime: 120,
        title: 'The queen bee',
        url: 'https://example.com/queen',
        img: 'https://example.com/queen.jpg',
      }),
    ).toEqual([
      { startS: 65.5, endS: 120, title: 'The queen bee', url: 'https://example.com/queen' },
    ]);
  });

  it('puts them in time order, and keeps the order of those that start together', () => {
    expect(
      chaptersOf(
        { startTime: 90, title: 'c' },
        { startTime: 0, title: 'a' },
        { startTime: 90, title: 'd' },
        { startTime: 9, title: 'b' },
      ).map(({ title }) => title),
    ).toEqual(['a', 'b', 'c', 'd']);
  });

  it('reads times written as text', () => {
    expect(chaptersOf({ startTime: '0' }, { startTime: '00:01:30.250', endTime: '1:45' })).toEqual([
      { startS: 0 },
      { startS: 90.25, endS: 105 },
    ]);
  });

  it('leaves out entries that are not to be shown or have no start', () => {
    expect(
      chaptersOf(
        { startTime: 1, title: 'shown' },
        { startTime: 2, title: 'artwork change', toc: false },
        { startTime: 3, title: 'also shown', toc: true },
        { title: 'no start' },
        { startTime: -4 },
        { startTime: null },
        null,
        'text',
        [5],
      ),
    ).toEqual([
      { startS: 1, title: 'shown' },
      { startS: 3, title: 'also shown' },
    ]);
  });

  it('leaves out single values that cannot be read', () => {
    expect(
      chaptersOf(
        { startTime: 5, endTime: 5, title: 7, url: 'mailto:host@example.com' },
        { startTime: 9, endTime: 3, title: '  ', url: '/relative' },
      ),
    ).toEqual([{ startS: 5 }, { startS: 9 }]);
  });

  it('cleans titles to one line of well-formed text', () => {
    expect(chaptersOf({ startTime: 0, title: ' Q&amp;A\n with \ud83d ' })).toEqual([
      { startS: 0, title: 'Q&A with \u{FFFD}' },
    ]);
  });

  it('accepts a file that lists none', () => {
    expect(parseChapters('{"chapters":[]}')).toEqual({ ok: true, chapters: [] });
  });

  it.each([
    '',
    'Not found',
    '<!DOCTYPE html><title>x</title>',
    '{"chapters":[',
    '{}',
    '[]',
    'null',
    '7',
    '{"chapters":{"startTime":0}}',
    '[{"startTime":0}]',
  ])('does not take %j for a chapters file', (text) => {
    expect(parseChapters(text)).toEqual({ ok: false });
  });

  it('costs in proportion to the file', () => {
    expectLinearCost(
      (size) =>
        JSON.stringify({
          chapters: Array.from({ length: size }, (_, i) => ({ startTime: size - i, title: 'x' })),
        }),
      parseChapters,
      100,
    );
  });
});
