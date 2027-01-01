/**
 * @fileoverview The `shows` input: what a call reads, what it leaves for the next one, and what
 * its schema turns away.
 * @module tests/mcp-server/tools/show-input.test
 */

import { describe, expect, it } from 'vitest';
import { readShowInputs, showsSchema } from '@/mcp-server/tools/show-input.js';

const inputsOf = ({ taken }: ReturnType<typeof readShowInputs>) => taken.map(({ input }) => input);

describe('readShowInputs', () => {
  it('does not merge distinct space runs in feed URLs', () => {
    const urls = ['https://a.org/a b', 'https://a.org/a  b'];
    expect(inputsOf(readShowInputs(urls, 2))).toEqual(urls);
  });
  it('retains distinct escaped addresses', () => {
    const urls = ['https://a.org/a%20b', 'https://a.org/a%20%20b'];
    expect(inputsOf(readShowInputs(urls, 2))).toEqual(urls);
  });
  it('takes the first entries and defers the rest, in order and as they were sent', () => {
    const read = readShowInputs(['5', '3', 'https://a.example.com/x', '4', '1'], 3);
    expect(read).toEqual({
      taken: [
        { input: '5', reference: { kind: 'feed_id', feedId: 5 } },
        { input: '3', reference: { kind: 'feed_id', feedId: 3 } },
        {
          input: 'https://a.example.com/x',
          reference: { kind: 'feed_url', url: 'https://a.example.com/x' },
        },
      ],
      deferred: ['4', '1'],
      hasReference: true,
    });
  });

  it('drops blanks and repeats before it counts', () => {
    const read = readShowInputs(['', '7', ' ', '7', ' 7\n', '\t', '8', '7', '9'], 2);
    expect(inputsOf(read)).toEqual(['7', '8']);
    expect(read.deferred).toEqual(['9']);
  });

  it('puts an entry on one line', () => {
    expect(inputsOf(readShowInputs([' The\nHive\t\tHour\u0000 '], 5))).toEqual(['The Hive Hour']);
  });

  it('keeps an entry with no accepted form, and says when there is no other', () => {
    expect(readShowInputs(['Hive Hour', '5'], 5)).toMatchObject({
      hasReference: true,
      taken: [{ reference: { kind: 'unrecognized' } }, { reference: { kind: 'feed_id' } }],
    });
    expect(readShowInputs(['Hive Hour', 'spotify:show:1'], 5).hasReference).toBe(false);
    expect(readShowInputs(['', ' '], 5)).toEqual({
      taken: [],
      deferred: [],
      hasReference: false,
    });
    // One that was only deferred counts: the call is not wrong, just long.
    expect(readShowInputs(['Hive Hour', '5'], 1).hasReference).toBe(true);
  });
});

describe('showsSchema', () => {
  const schema = showsSchema('The first 5 are used.');

  it('accepts one entry to a thousand', () => {
    expect(schema.safeParse(['5']).success).toBe(true);
    expect(schema.safeParse(Array(1_000).fill('5')).success).toBe(true);
    expect(schema.safeParse([]).success).toBe(false);
    expect(schema.safeParse(Array(1_001).fill('5')).success).toBe(false);
  });

  it('says that a share link with the Apple ID will do, by an example that is read as one', () => {
    const [, example = ''] =
      /\bshare link that holds the Apple ID, such as (\S+)\. /.exec(schema.description ?? '') ?? [];
    expect(readShowInputs([example], 5).taken).toEqual([
      { input: 'pod.link/1584274529', reference: { kind: 'apple_id', appleId: 1_584_274_529 } },
    ]);
  });

  it('ends its description with what the tool does with them', () => {
    expect(schema.description).toMatch(/podcast_search_shows\. The first 5 are used\.$/);
  });
});
