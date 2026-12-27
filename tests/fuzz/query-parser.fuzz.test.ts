/**
 * @fileoverview Random queries and texts: a query is parsed or rejected as `invalid_query`,
 * and SQLite and the in-memory matcher give one answer.
 * @module tests/fuzz/query-parser.fuzz.test
 */

import { McpError } from '@cyanheads/mcp-ts-core/errors';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { foldKey, foldText } from '@/services/text/normalize.js';
import {
  firstTerm,
  matchesText,
  type ParsedQuery,
  parseQuery,
} from '@/services/text/query-parser.js';
import { offsetsOf } from '../helpers/offsets.js';
import { nameFields, openSearchIndex } from '../helpers/search-index.js';

const seed = 20_261_222;

/** The parsed query, or `undefined` when it is rejected the documented way. */
function parsed(query: string): ParsedQuery | undefined {
  try {
    return parseQuery(query);
  } catch (error) {
    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).data?.reason).toBe('invalid_query');
    return;
  }
}

/** Few letters per script, so that random queries often hit random texts. */
const word = fc.oneof(
  ...[
    [...'aáàbcçnñoöAÉ', 'e\u0301', 'ﬁ', '1'],
    [...'कखगमराल', 'की', 'कि', 'कु', 'क्ष'],
    [...'абвгийё', 'Й'],
    [...'αβγσςώωΣ'],
    [...'محدبق', 'مُ', 'حَ', 'دّ', 'مـ'],
    [...'กขคงแาิ', 'กำ'],
    [...'東京日本ラジオー', 'ガ'],
    [...'한국어', 'a'],
    ['ﾎﾞ', 'ﾊﾟ', 'ｰ', 'ｲ', 'b'],
    ['🎙', '❤️', '🥕', '5️⃣', 'b', 'o'],
    ['™', '\u00ad', '\u2060', '\u200b', '\u200f', 'b', 'o'],
    ['می', '\u200c', 'ـ', 'شود'],
    ['у́', 'о', 'н̶', 'и', 'й', 'n̶'],
    [...'łlŁøoØßsæaeœıiIþthᴀ', 'ǿ', 'ǽ'],
    [...'ʻʼʿaiok', '’'],
  ].map((letters) => fc.string({ unit: fc.constantFrom(...letters), minLength: 1, maxLength: 3 })),
);
const textOf = (words: fc.Arbitrary<string>) =>
  fc
    .array(fc.tuple(words, fc.constantFrom(' ', ' ', '-', ', ', '\n', '’')), { maxLength: 12 })
    .map((parts) => parts.flat().join(''));
const queryOf = (words: fc.Arbitrary<string>) =>
  fc
    .array(
      fc.oneof(
        { weight: 6, arbitrary: words },
        { weight: 2, arbitrary: fc.tuple(words, words).map((pair) => `"${pair.join(' ')}"`) },
        { weight: 2, arbitrary: words.map((one) => `-${one}`) },
        { weight: 1, arbitrary: words.map((one) => `−${one}`) },
        { weight: 1, arbitrary: words.map((one) => `–${one}`) },
        { weight: 3, arbitrary: fc.constant('OR') },
        {
          weight: 1,
          arbitrary: fc.constantFrom(
            'AND',
            'NOT',
            'or',
            'NEAR',
            '"',
            '-',
            '–',
            '\u00ad',
            '*',
            'a:b',
            '^',
            '(',
          ),
        },
      ),
      { minLength: 1, maxLength: 5 },
    )
    .map((pieces) => pieces.join(' '));
/** A query and a name that draw on the same few words, `&`, "and" and an apostrophe among them. */
const nameSearch = fc.array(word, { maxLength: 4, minLength: 2 }).chain((pool) => {
  const words = fc.constantFrom(...pool, '&', 'and', 'AND', '＆', "a's", 'a&b');
  return fc.tuple(queryOf(words), textOf(words));
});
/** A query and a two-field text that draw on the same few words. */
const search = fc.array(word, { maxLength: 6, minLength: 3 }).chain((pool) => {
  const words = fc.constantFrom(...pool);
  return fc.tuple(queryOf(words), textOf(words), textOf(words));
});

describe('random queries', () => {
  const index = openSearchIndex();
  afterAll(() => index.close());

  it('match the same texts in SQLite and in memory', async () => {
    let hits = 0;
    let misses = 0;
    await fc.assert(
      fc.property(search, ([written, title, notes]) => {
        const terms = parsed(written);
        if (!terms) return;
        const inMemory = matchesText(terms, [foldText(title), foldText(notes)]);
        expect(index.matches(terms, [title, notes])).toBe(inMemory);
        if (inMemory) hits++;
        else misses++;
      }),
      { numRuns: 1_000, seed },
    );
    // Agreement would mean little if nearly every query had the same answer.
    expect(Math.min(hits, misses)).toBeGreaterThan(100);
  });

  it('match the same names in SQLite and in memory, however these spell "and"', async () => {
    let hits = 0;
    let misses = 0;
    await fc.assert(
      fc.property(nameSearch, ([written, name]) => {
        const terms = parsed(written);
        if (!terms) return;
        const inMemory = matchesText(terms, nameFields(name));
        expect(index.matchesName(terms, name)).toBe(inMemory);
        if (inMemory) hits++;
        else misses++;
      }),
      { numRuns: 1_000, seed },
    );
    expect(Math.min(hits, misses)).toBeGreaterThan(100);
  });

  it('find a name by its own words, and by those with & and "and" exchanged', async () => {
    const names = fc.array(fc.oneof(word, fc.constantFrom('&', 'and')), { maxLength: 8 });
    await fc.assert(
      fc.property(names, (words) => {
        const name = words.join(' ');
        const swapped = [
          name,
          words.map((one) => (one === '&' ? 'and' : one)).join(' '),
          words.map((one) => (one === 'and' ? '&' : one)).join(' '),
        ];
        for (const written of swapped.flatMap((text) => [text, `"${text}"`])) {
          const terms = parsed(written);
          if (terms) expect(index.matchesName(terms, name), `${written} for ${name}`).toBe(true);
        }
      }),
      { numRuns: 500, seed },
    );
  });

  it('never reach SQLite as syntax, whatever characters they hold', async () => {
    const anything = fc.oneof(
      fc.string({ unit: 'binary', maxLength: 40 }),
      fc.string({
        unit: fc.constantFrom(...'ab"\'()*:^+-{},. \0\n', ' OR ', ' AND ', 'NOT', 'NEAR('),
        maxLength: 30,
      }),
    );
    await fc.assert(
      fc.property(anything, anything, (written, title) => {
        const terms = parsed(written);
        if (terms) expect(() => index.matches(terms, [title, ''])).not.toThrow();
      }),
      { numRuns: 1_000, seed },
    );
  });

  it('hold only terms that are folded already, and none the caller did not write', async () => {
    await fc.assert(
      fc.property(queryOf(word), (written) => {
        const terms = parsed(written);
        if (!terms) return;
        const whole = foldText(written);
        for (const variant of [
          terms,
          terms.asTitle,
          terms.asUnicodeDashTitle,
          terms.asTitle?.asUnicodeDashTitle,
        ]) {
          if (!variant) continue;
          const allTerms = new Set([...variant.groups.flat(), ...variant.excluded]);
          expect(allTerms.size).toBeLessThanOrEqual(32);
          for (const term of allTerms) {
            expect(foldKey(term)).toBe(term);
            expect(firstTerm(whole, [term]), `${term} in ${written}`).toBeDefined();
          }
          expect(() => index.matches(variant, [written, ''])).not.toThrow();
        }
      }),
      { numRuns: 500, seed },
    );
  });
});

describe('random texts', () => {
  it('have an offset for every token, at which that token begins', async () => {
    await fc.assert(
      fc.property(textOf(word), (original) => {
        const folded = foldText(original);
        const tokens = folded.text.split(' ').filter(Boolean);
        const offsets = offsetsOf(folded);
        expect(offsets).toHaveLength(tokens.length);
        for (const [i, token] of tokens.entries()) {
          // A ligature or a composed sequence can hold several tokens' worth of one character.
          const from = offsets[i] ?? Number.NaN;
          const next = offsets.find((offset) => offset > from) ?? original.length;
          expect(foldKey(original.slice(from, next)).split(' ')).toContain(token);
        }
      }),
      { numRuns: 700, seed },
    );
  });

  it('hold the words SQLite finds in them, each with one offset, in any Unicode at all', async () => {
    const index = openSearchIndex();
    // Characters that vanish, join, compose or separate, among the ones they act on.
    const tricky = fc.constantFrom(
      ...[...'aé5 -™℠ﬁ½🎙🥕❤йиήςकガ東한ـ', '\ufe0f', '\u20e3', '\u200b', '\u200c', '\u200d'],
      ...['\u200f', '\u00ad', '\u2060', '\ufeff', '\u0301', '\u0336', 'مُ', 'שָׁ', 'กำ'],
      ...['ﾎﾞ', 'ｰ', '\u1112\u1161\u11ab', '\0', '\ud83d'],
      ...['ß', 'Ł', 'æ', 'ʻ', 'ʼ', 'ᴀ', 'ŉ', '\u05b8', '\u0327'],
    );
    const anything = fc.oneof(
      fc.string({ maxLength: 20, unit: 'binary' }),
      fc.string({ maxLength: 20, unit: 'grapheme' }),
      fc.string({ maxLength: 12, unit: tricky }),
    );
    await fc.assert(
      fc.property(anything, (original) => {
        const folded = foldText(original);
        const words = folded.text.split(' ').filter(Boolean);
        expect(foldText(folded.text).text, 'folded twice').toBe(folded.text);
        expect(index.tokensOf(original)).toEqual(words);
        const offsets = offsetsOf(folded);
        expect(offsets).toHaveLength(words.length);
        expect(offsets).toEqual(offsets.toSorted((a, b) => a - b));
        // The same characters in a text long enough to be cut before it is searched.
        const long = Array.from({ length: 12 }, () => original).join(' 東 ');
        const each = original.length + 3;
        expect(offsetsOf(foldText(long))).toEqual(
          Array.from({ length: 12 }, (_, i) => [
            ...offsets.map((offset) => offset + i * each),
            ...(i < 11 ? [original.length + 1 + i * each] : []),
          ]).flat(),
        );
      }),
      { numRuns: 700, seed },
    );
    index.close();
  });
});
