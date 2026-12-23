/**
 * @fileoverview The query syntax, and that its two back ends answer alike: the FTS5
 * expression is run by SQLite with the catalog's own tokenizer.
 * @module tests/services/text/query-parser.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterAll, describe, expect, it } from 'vitest';
import { foldText } from '@/services/text/normalize.js';
import {
  firstTerm,
  fts5All,
  fts5Any,
  fts5String,
  matchesText,
  parseQuery,
  toFts5,
} from '@/services/text/query-parser.js';
import { expectCostWithin } from '../../helpers/growth.js';
import { nameFields, openSearchIndex } from '../../helpers/search-index.js';

const STRAY_OR = 'An OR without a word to match on both sides was ignored.';
const READ_AND = 'AND was read as the space between words, since all words must match anyway.';
const READ_NOT =
  'NOT was read as a minus on the term after it. To search for the word, quote it: "NOT".';
const NO_GROUPS =
  'Parentheses do not group words: OR and a minus take only the one word or "quoted phrase" beside them.';
const NO_WILDCARD =
  'A * is not a wildcard: join the forms of a word with OR, or give each its own minus.';
const OPEN_QUOTE = 'The unclosed quote was read as running to the end of the query.';

function rejection(query: string): McpError {
  try {
    parseQuery(query);
  } catch (error) {
    if (error instanceof McpError) return error;
    throw error;
  }
  throw new Error(`parseQuery accepted ${JSON.stringify(query)}`);
}

describe('parseQuery', () => {
  it.each([
    ['words must all match', 'Bee  honey', [['bee'], ['honey']]],
    ['a phrase is one term', '"bee keeping" tips', [['bee keeping'], ['tips']]],
    ['OR binds tighter than the space', 'bee OR honey keeping', [['bee', 'honey'], ['keeping']]],
    ['OR joins the terms beside it', 'raw bee OR honey', [['raw'], ['bee', 'honey']]],
    ['ORs chain', 'bee OR wasp OR "paper hornet"', [['bee', 'wasp', 'paper hornet']]],
    [
      'lowercase or and and are words',
      'bee or wasp and ant',
      [['bee'], ['or'], ['wasp'], ['and'], ['ant']],
    ],
    ['quoted operators are words', '"OR" "AND"', [['or'], ['and']]],
    [
      'punctuation inside a word makes a phrase',
      'non-stop rock&roll',
      [['non stop'], ['rock roll']],
    ],
    ['repeats count once', 'bee BEE "bee"', [['bee']]],
    ['repeated alternatives count once', 'bee OR bee OR ant', [['bee', 'ant']]],
    ['repeated groups count once', 'bee OR ant bee OR ant', [['bee', 'ant']]],
    ['accents fold', 'Café Ñandú', [['cafe'], ['nandu']]],
    ['scripts without spaces become sequences', '東京 ラジオ', [['東 京'], ['ラ ジ オ']]],
    [
      'typographic quotes are quotes',
      '“bee keeping” „queen bee‟ «raw honey»',
      [['bee keeping'], ['queen bee'], ['raw honey']],
    ],
    ['fullwidth quotes are quotes', '＂bee keeping＂', [['bee keeping']]],
    ['a quote ends the word before it', 'raw"bee keeping"', [['raw'], ['bee keeping']]],
    ['a word that folds to nothing is dropped', 'الحلقة ـ المقدمة', [['الحلقة'], ['المقدمة']]],
    [
      'a trademark sign is no part of a word',
      'Magnetic™ "Hive℠ Hour"',
      [['magnetic'], ['hive hour']],
    ],
    ['pieces without a letter or digit are dropped', 'bee - & "…" 🐝 honey', [['bee'], ['honey']]],
  ])('%s', (_name, query, groups) => {
    expect(parseQuery(query)).toMatchObject({ groups, excluded: [], rereadings: [] });
  });

  it.each([
    ['a word', 'bee -wasp', [['bee']], ['wasp']],
    ['a phrase', 'bee -"paper wasp"', [['bee']], ['paper wasp']],
    ['every exclusion once', '-wasp bee -Wasp -ant', [['bee']], ['wasp', 'ant']],
    ['a query of nothing else', '-wasp -"queen bee"', [], ['wasp', 'queen bee']],
    ['a word that looks like an operator', 'bee -OR', [['bee']], ['or']],
    ['nothing for a lone minus', 'bee - wasp', [['bee'], ['wasp']], []],
  ])('excludes %s', (_name, query, groups, excluded) => {
    expect(parseQuery(query)).toMatchObject({ groups, excluded, rereadings: [] });
  });

  it.each([
    ['a trailing OR', 'bee OR', [['bee']], [], [STRAY_OR]],
    ['a leading OR', 'OR bee', [['bee']], [], [STRAY_OR]],
    ['a doubled OR', 'bee OR OR wasp', [['bee', 'wasp']], [], [STRAY_OR]],
    ['an OR before an exclusion', 'bee OR -wasp ant', [['bee'], ['ant']], ['wasp'], [STRAY_OR]],
    ['an OR after an exclusion', '-wasp OR bee', [['bee']], ['wasp'], [STRAY_OR]],
    ['an AND between terms', 'bee AND wasp AND ant', [['bee'], ['wasp'], ['ant']], [], [READ_AND]],
    ['an unclosed quote', 'raw "bee keeping', [['raw'], ['bee keeping']], [], [OPEN_QUOTE]],
    ['an unclosed excluded quote', 'raw -"bee keeping', [['raw']], ['bee keeping'], [OPEN_QUOTE]],
    [
      'all three at once',
      'bee AND wasp OR "ant',
      [['bee'], ['wasp', 'ant']],
      [],
      [READ_AND, OPEN_QUOTE],
    ],
  ])('reads %s the obvious way and says so', (_name, query, groups, excluded, rereadings) => {
    expect(parseQuery(query)).toMatchObject({ groups, excluded, rereadings });
  });

  it.each([
    ['a word', 'bee NOT wasp', [['bee']], ['wasp'], [READ_NOT]],
    ['a phrase', 'bee NOT "paper wasp" ant', [['bee'], ['ant']], ['paper wasp'], [READ_NOT]],
    ['a term with a minus', 'bee NOT -wasp', [['bee']], ['wasp'], [READ_NOT]],
    ['a word after AND', 'bee AND NOT wasp', [['bee']], ['wasp'], [READ_AND, READ_NOT]],
    ['a word after OR', 'bee OR NOT wasp', [['bee']], ['wasp'], [STRAY_OR, READ_NOT]],
    ['a word beside capitals', 'BBC NOT sport', [['bbc']], ['sport'], [READ_NOT]],
    ['a word in a script without capitals', '蜂 NOT 東京', [['蜂']], ['東 京'], [READ_NOT]],
  ])('reads NOT before %s as a minus and says so', (_name, query, groups, excluded, rereadings) => {
    expect(parseQuery(query)).toMatchObject({ groups, excluded, rereadings });
  });

  it.each([
    ['in lower case', 'bee not wasp', [['bee'], ['not'], ['wasp']]],
    ['in quotes', 'bee "NOT" wasp', [['bee'], ['not'], ['wasp']]],
    ['at the start', 'NOT alone', [['not'], ['alone']]],
    ['at the end', 'why NOT', [['why'], ['not']]],
    ['in a query of capitals', 'WHY NOT ME', [['why'], ['not'], ['me']]],
    ['before nothing but punctuation', 'why NOT !', [['why'], ['not']]],
    ['after nothing but punctuation', '... NOT me', [['not'], ['me']]],
    ['alone among punctuation', '... NOT !', [['not']]],
  ])('takes NOT %s as a word', (_name, query, groups) => {
    expect(parseQuery(query)).toMatchObject({ groups, excluded: [], rereadings: [] });
  });

  it.each<[name: string, query: string, asTitle: string[][] | undefined]>([
    ['plain words', 'do this, NOT that', [['do'], ['this'], ['not'], ['that']]],
    ['two of them', 'I am NOT you NOT me', [['i'], ['am'], ['not'], ['you'], ['me']]],
    ['a word on both sides', 'bee NOT bee', [['bee'], ['not']]],
    ['an OR', 'read OR NOT read', [['read'], ['or'], ['not']]],
    ['a phrase', '"It\'s" NOT & late', [['it'], ['s'], ['not'], ['and'], ['late']]],
    ['a minus', 'bee -ant NOT wasp', undefined],
    ['no NOT', 'bee wasp', undefined],
  ])('keeps the reading of a title for a query with %s, or has none', (_name, query, asTitle) => {
    const read = parseQuery(query);
    expect(read.asTitle?.groups.toSorted()).toEqual(asTitle?.toSorted());
    expect(read.asTitle?.excluded ?? []).toEqual([]);
  });

  it.each([
    'bee (queen wasp) OR ant',
    '(queen bee) OR (paper wasp)',
    'ant OR (queen AND bee)',
    'ant OR ("queen bee" wasp)',
    'ant -(paper wasp)',
  ])('says that the parentheses of %j hold nothing together', (query) => {
    expect(parseQuery(query).rereadings).toContain(NO_GROUPS);
  });

  it.each([
    '(bee OR wasp) honey',
    '("queen bee" OR wasp) honey',
    'ant OR (bee OR wasp)',
    '("queen bee") OR (wasp)',
    'The Hive Hour (a daily show)',
    '(raw honey) bee OR wasp',
    '"ant OR (queen bee)"',
  ])('says nothing of the parentheses of %j, which change nothing', (query) => {
    expect(parseQuery(query).rereadings).toEqual([]);
  });

  it.each([
    ['a word', 'beekeep*', [['beekeep']], []],
    ['a word among others', 'raw beekeep* honey', [['raw'], ['beekeep'], ['honey']], []],
    ['a word before a comma', 'beekeep*, honey', [['beekeep'], ['honey']], []],
    ['a word it stands on both sides of', '*keep*', [['keep']], []],
    ['a word with an accent', 'cafe\u0301*', [['cafe']], []],
    ['a word in another script', 'пчел*', [['пчел']], []],
    ['a word, in full width', 'beekeep＊', [['beekeep']], []],
    ['an alternative', 'bee OR beekeep*', [['bee', 'beekeep']], []],
    ['an excluded word', 'bee -keep*', [['bee']], ['keep']],
    ['the last word of a phrase', '"honey bee*"', [['honey bee']], []],
    ['another word of a phrase', '"bee* hive"', [['bee hive']], []],
    ['a phrase', '"honey bee"*', [['honey bee']], []],
  ])('reads a * after %s as nothing and says so', (_name, query, groups, excluded) => {
    expect(parseQuery(query)).toMatchObject({ groups, excluded, rereadings: [NO_WILDCARD] });
  });

  it.each([
    ['on its own', 'bee * hive'],
    ['on its own in a phrase', '"bee * hive"'],
    ['inside a word', 'sh*t show'],
    ['several times inside a word', 'M*A*S*H f**k'],
    ['before a word', '*bee'],
    ['after a symbol', 'c++* 🐝* bee'],
    ['after a quoted phrase and a space', '"honey bee" *'],
  ])('says nothing of a * %s: %s', (_name, query) => {
    expect(parseQuery(query).rereadings).toEqual([]);
  });

  it('says once that * is no wildcard, beside what else it says', () => {
    expect(parseQuery('bee* AND hive* "raw').rereadings).toEqual([
      READ_AND,
      NO_WILDCARD,
      OPEN_QUOTE,
    ]);
  });

  it('drops an & as punctuation, so that it takes no term', () => {
    expect(parseQuery('Mutton, Mead & Music')).toMatchObject({
      groups: [['mutton'], ['mead'], ['music']],
      rereadings: [],
    });
    const words = Array.from({ length: 32 }, (_, i) => `w${i}`);
    expect(parseQuery(words.join(' & ')).groups).toHaveLength(32);
  });

  it('takes an AND at either end as a word', () => {
    expect(parseQuery('AND then')).toMatchObject({ groups: [['and'], ['then']], rereadings: [] });
    expect(parseQuery('rock AND')).toMatchObject({ groups: [['rock'], ['and']], rereadings: [] });
    // Beside punctuation alone it still joins, so that it adds no word to match.
    expect(parseQuery('rock AND *')).toMatchObject({ groups: [['rock']], rereadings: [READ_AND] });
  });

  it.each([
    ['plain words', 'The Hive-Hour!', 'the hive hour'],
    ['one phrase', '"The Hive Hour"', 'the hive hour'],
    ['repeated words', 'Talk Talk', 'talk talk'],
    ['an &', 'War & Peace', 'war and peace'],
    ['an & in full width', 'War ＆ Peace', 'war and peace'],
    ['an & without spaces', '"R&B"', 'r and b'],
    ['the word for it', 'war and peace', 'war and peace'],
    ['the operator for it', 'War AND Peace', 'war and peace'],
    ['a letter with no accent to lose', 'ŁÓDŹ', 'lodz'],
    ['two phrases', '"hive hour" "queen bee"', undefined],
    ['a phrase and a word', '"hive hour" bee', undefined],
    ['alternatives', 'hive OR hour', undefined],
    ['an exclusion', 'hive -hour', undefined],
  ])('compares whole titles with %s: %s', (_name, query, title) => {
    expect(parseQuery(query).title).toBe(title);
  });

  it.each(['OR', 'OR OR', '- OR "…"', 'OR AND OR'])(
    'rejects %j, which holds letters but only in operators',
    (query) => {
      const error = rejection(query);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data).toMatchObject({ reason: 'invalid_query' });
      expect(error.message).toBe(
        'The query holds only operators and no word to search for. To search for an operator as a word, quote it: "OR".',
      );
      expect(parseQuery('"OR"')).toMatchObject({ groups: [['or']], rereadings: [] });
    },
  );

  it.each(['', '   ', '-', '""', '-"', '!!! ???', '🐝', '™', 'ـ'])(
    'rejects %j, which has nothing to search for',
    (query) => {
      const error = rejection(query);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data).toMatchObject({ reason: 'invalid_query' });
      expect(error.message).toBe('The query holds no letter or digit to search for.');
    },
  );

  it('accepts 1,000 characters and rejects 1,001', () => {
    expect(parseQuery('b'.repeat(1_000)).groups).toEqual([['b'.repeat(1_000)]]);
    const error = rejection('b'.repeat(1_001));
    expect(error.data).toMatchObject({ reason: 'invalid_query' });
    expect(error.message).toBe('The query has 1,001 characters; the most is 1,000.');
  });

  it('accepts 32 distinct terms, however often they repeat, and rejects 33', () => {
    const words = Array.from({ length: 33 }, (_, i) => `w${i}`);
    const most = words.slice(0, 32).join(' ');
    expect(parseQuery(`${most} ${most}`).groups).toHaveLength(32);
    const error = rejection(`${words.slice(0, 20).join(' OR ')} -${words.slice(20).join(' -')}`);
    expect(error.data).toMatchObject({ reason: 'invalid_query' });
    expect(error.message).toBe('The query has 33 distinct terms; the most is 32.');
  });
});

describe('FTS5 expressions', () => {
  it('leaves out the half a query lacks', () => {
    expect(Object.keys(toFts5(parseQuery('bee'), 'a'))).toEqual(['require']);
    expect(Object.keys(toFts5(parseQuery('-bee'), 'a'))).toEqual(['exclude']);
    expect(Object.keys(toFts5(parseQuery('bee -ant'), 'a')).sort()).toEqual(['exclude', 'require']);
  });

  it('quotes a value so that nothing in it is syntax', () => {
    expect(fts5String('a" OR b*')).toBe('"a  OR b*"');
  });

  it('nests 32 expressions no deeper than 5, since FTS5 limits depth', () => {
    const parts = Array.from({ length: 32 }, (_, i) => `t${i}`);
    for (const [expression, operator] of [
      [fts5All(parts), 'AND'],
      [fts5Any(parts), 'OR'],
    ] as const) {
      let depth = 0;
      let deepest = 0;
      for (const character of expression) {
        if (character === '(') deepest = Math.max(deepest, ++depth);
        else if (character === ')') depth--;
      }
      expect(deepest).toBe(5);
      expect(expression.match(/t\d+/g)).toEqual(parts);
      expect(expression.split(` ${operator} `)).toHaveLength(32);
    }
  });
});

describe('matching', () => {
  const index = openSearchIndex();
  afterAll(() => index.close());

  /** The answer of both back ends, which have to agree. */
  function matches(query: string, title: string, notes = ''): boolean {
    const parsed = parseQuery(query);
    const inMemory = matchesText(parsed, [foldText(title), foldText(notes)]);
    expect(index.matches(parsed, [title, notes]), 'SQLite and the in-memory matcher').toBe(
      inMemory,
    );
    return inMemory;
  }

  it.each([
    ['a whole word', 'bee', 'The Bee Hour', '', true],
    ['not a part of one', 'bee', 'Beekeeping', '', false],
    ['words in any order', 'hour bee', 'The Bee Hour', '', true],
    ['words in different fields', 'bee honey', 'The Bee Hour', 'All about honey', true],
    ['not one word of two', 'bee honey', 'The Bee Hour', 'All about wax', false],
    ['a phrase in order', '"bee hour"', 'The Bee-Hour', '', true],
    ['not a phrase out of order', '"hour bee"', 'The Bee Hour', '', false],
    ['not a phrase across fields', '"bee hour"', 'The Bee', 'Hour of honey', false],
    ['either alternative', 'wasp OR honey', 'Raw honey', '', true],
    ['neither alternative', 'wasp OR ant', 'Raw honey', '', false],
    ['an exclusion in the other field', 'bee -wax', 'The Bee Hour', 'All about wax', false],
    ['an excluded phrase only as a phrase', 'bee -"hour wax"', 'Bee hour', 'wax hour', true],
    ['only exclusions', '-wasp', 'The Bee Hour', '', true],
    ['operators inside quotes as words', '"rock AND roll"', 'Rock and Roll', '', true],
    ['FTS5 syntax as text', 'a:bee NEAR(hive) hour*', 'A bee near hive hour', '', true],
  ])('finds %s: %s', (_name, query, title, notes, expected) => {
    expect(matches(query, title, notes)).toBe(expected);
  });

  it.each([
    ['Latin accents', 'cafe munchen', 'Café München', true],
    ['decomposed accents', 'Café', 'Cafe\u0301', true],
    ['Vietnamese', 'viet nam', 'Việt Nam', true],
    ['a ligature', 'fine', 'ﬁne', true],
    ['Latin letters whose accent SQLite does not know', 'Ǿre', 'Ǿre', true],
    ['a word with a soft hyphen', 'podcast', 'pod\u00adcast', true],
    ['a name with a trademark sign', 'magnetic', 'Magnetic™', true],
    ['a trademark sign in the query', 'Magnetic™', 'Magnetic', true],
    ['a service mark in the query', 'Magnetic℠', 'Magnetic', true],
    ['a word before an emoji', 'podcast', 'Podcast🎙️', true],
    ['a word after an emoji', 'podcast', '🎙Podcast', true],
    ['an emoji in the query', 'Podcast🎙️', 'My podcast', true],
    ['a phrase across an emoji', '"bee hive"', 'Bee🐝Hive', true],
    ['the word a zero-width space ends', 'cast', 'pod\u200bcast', true],
    ['Persian without its non-joiner', 'میشود', 'می\u200cشود', true],
    ['Russian without its stress mark', 'замок', 'за́мок', true],
    ['Hindi, whose vowel signs count', 'की', 'राम की कहानी', true],
    ['Hindi with another vowel sign', 'कि', 'राम की कहानी', false],
    ['Cyrillic', 'ЙОГА', 'Йога для всех', true],
    ['Cyrillic without the breve', 'иога', 'Йога для всех', false],
    ['Greek with a final sigma', 'ΛΌΓΟΣ', 'ο λόγος', true],
    ['Greek without its accent', 'λογος', 'ο λόγος', false],
    ['Arabic without vowel marks', 'محمد', 'مُحَمَّد', true],
    ['Arabic with vowel marks', 'مُحَمَّد', 'قصة محمد', true],
    ['Arabic with a dash made of tatweel', 'الحلقة ـ المقدمة', 'الحلقة ـ المقدمة', true],
    ['Arabic with tatweel', 'محـــمد', 'محمد', true],
    ['Hebrew without points', 'שלום', 'שָׁלוֹם עולם', true],
    ['Thai inside a sentence', 'กาแฟ', 'รายการกาแฟไทย', true],
    ['Thai in another order', 'แฟกา', 'รายการกาแฟไทย', false],
    ['Japanese inside a sentence', '東京', '今日の東京ラジオ', true],
    ['Japanese in another order', '京東', '今日の東京ラジオ', false],
    ['halfwidth kana', 'ラジオ', 'ﾗｼﾞｵ', true],
    ['Korean without its particle', '커피', '커피를 마시다', true],
    ['Chinese beside Latin', 'AI', '人工智能AI播客', true],
    ['a letter with no accent to lose', 'mala lodz', 'Mała Łódź', true],
    ['the same letter in the query', 'MAŁA', 'Mala', true],
    ['the two i of Turkish', 'KIRMIZI', 'kırmızı', true],
    ['a letter typed as two', 'strasse', 'Straße', true],
    ['one of the two letters', 'stras', 'Straße', false],
    ['another way to type a letter', 'soeren', 'Søren', false],
    ['small capitals', 'alex', 'ᴀʟᴇx', true],
    ['a letter used as an apostrophe', "Hawai'i", 'Hawaiʻi', true],
    ['an & in running text, which is no word', 'war and peace', 'War & Peace', false],
  ])('agrees with SQLite on %s', (_name, query, text, expected) => {
    expect(matches(query, text)).toBe(expected);
  });

  it.each([
    ['its & typed as "and"', 'mutton mead and music', 'Mutton, Mead & Music', true],
    ['its & typed as "and", in a phrase', '"mead and music"', 'Mutton, Mead & Music', true],
    ['its & typed', '"mead & music"', 'Mutton, Mead & Music', true],
    ['its "and" typed as &', '"dungeons & dragons"', 'Dungeons and Dragons', true],
    ['its "and" left out', '"dungeons dragons"', 'Dungeons and Dragons', true],
    ['& without spaces', 'Q&A', 'Q and A with Ana', true],
    ['"and" for & without spaces', '"r and b"', 'R&B', true],
    ['a full-width &', '"r and b"', 'Ｒ＆Ｂ', true],
    ['its apostrophe and its & typed otherwise', '"ben and jerrys"', 'Ben & Jerry’s', true],
    ['the word alone', 'and', 'R&B', true],
    ['the word left out', 'rock -and', 'Rock & Roll', false],
    ['NOT before the word', 'rock NOT and', 'Rock & Roll', false],
    ['the word left out of a name without it', 'rock -and', 'Rock Roll', true],
    ['a phrase of its end and its start', '"music mutton"', 'Mutton, Mead & Music', false],
    ['a phrase with one of two typed otherwise', '"a and b & c"', 'A & B and C', false],
    ['a word that only begins with it', 'and', 'Andy & Bo’s', true],
    ['a word it is only a part of', 'and', 'Andy Bo', false],
  ])('finds a name by %s, or not: %s', (_name, query, name, expected) => {
    const parsed = parseQuery(query);
    expect(index.matchesName(parsed, name), 'SQLite').toBe(expected);
    expect(matchesText(parsed, nameFields(name)), 'the in-memory matcher').toBe(expected);
  });
});

describe('firstTerm', () => {
  it.each([
    ['the first whole word', 'Beekeepers’ hour: bee time, bee', 'bee', 18],
    ['a phrase', 'raw honey, raw bee honey', 'raw bee', 11],
    ['the first token', 'Éclair', 'eclair', 0],
    ['a word after characters that grow or vanish', 'ﬁne مُحَمَّد bee', 'bee', 13],
    ['a sequence inside unspaced text', '今日の東京ラジオ', '東 京', 3],
    ['a word after letters that became two', 'Weiße Bjørnæ œuf bee', 'bee', 17],
    ['a word that holds one', 'die weiße Straße', 'strasse', 10],
  ])('places %s', (_name, text, term, expected) => {
    expect(firstTerm(foldText(text), [term])).toBe(expected);
  });

  it('is undefined for a term the text lacks', () => {
    expect(firstTerm(foldText('Beekeepers'), ['bee'])).toBeUndefined();
    expect(firstTerm(foldText(''), ['bee'])).toBeUndefined();
  });

  it.each([
    ['words', 'слово дня '],
    ['text without spaces', '今日の東京ラジオ'],
  ])('costs little more than folding the text, in %s', (_name, filler) => {
    const text = `${filler.repeat(4_000)} улей пчела`;
    const present = ['улей', 'пчела', 'улей пчела'];
    const run = () => expect(firstTerm(foldText(text), present)).toBe(text.length - 10);
    expectCostWithin(6, run, () => foldText(text));
  });
});
