/**
 * @fileoverview Text folding: what counts as the same word, and where each word began.
 * @module tests/services/text/normalize.test
 */

import { afterAll, describe, expect, it } from 'vitest';
import {
  collapseWhitespace,
  displayTerm,
  foldKey,
  foldText,
  hash48,
  isSearchable,
  joinApostrophes,
  normalizeText,
} from '@/services/text/normalize.js';
import { findTerm } from '@/services/text/query-parser.js';
import { openSearchIndex } from '../../helpers/search-index.js';

describe('normalizeText', () => {
  it.each([
    ['leaves ASCII as it is', "Don't Panic -- S2:E4", "Don't Panic -- S2:E4"],
    ['folds case and Latin accents, since SQLite knows fewer', 'CAFE\u0301 Ǿre', 'cafe øre'],
    ['unifies compatibility forms', 'ﬁne ＡＢＣ １２', 'fine abc 12'],
    ['drops Hebrew points', 'שָׁלוֹם', 'שלום'],
    ['drops Arabic vowel marks', 'مُحَمَّد', 'محمد'],
    ['drops tatweel', 'محـــمد', 'محمد'],
    ['drops the stress marks of Russian', 'за́мок', 'замок'],
    ['keeps the marks that make another letter', 'की йод', 'की йод'],
    ['puts spaces around each Han character', '東京fm', ' 東  京 fm'],
    ['separates kana with the long-vowel mark', 'ラー', ' ラ  ー '],
    ['separates Hangul syllables', '한국', ' 한  국 '],
    ['separates Thai marks from their letters', 'กำ', ' ก  ํ  า '],
  ])('%s', (_name, text, expected) => {
    expect(normalizeText(text)).toBe(expected);
  });
});

describe('the words of a text', () => {
  const index = openSearchIndex();
  afterAll(() => index.close());

  it.each<[name: string, text: string, words: string[]]>([
    ['an emoji after a word', 'Podcast🎙️', ['podcast']],
    ['an emoji before a word', '🎙Podcast', ['podcast']],
    ['an emoji with a variation selector', '❤️Podcast', ['podcast']],
    ['an emoji newer than SQLite', '🥕Ink', ['ink']],
    ['an emoji between two words', 'Bee🐝hive', ['bee', 'hive']],
    ['a family of joined emoji', 'our 👩‍👧‍👦 show', ['our', 'show']],
    ['a keycap, which is a digit', '5️⃣Podcast', ['5', 'podcast']],
    ['a trademark sign', 'Magnetic™', ['magnetic']],
    ['a service mark', 'Magnetic℠ Hour', ['magnetic', 'hour']],
    ['a soft hyphen', 'pod\u00adcast', ['podcast']],
    ['a word joiner', 'pod\u2060cast', ['podcast']],
    ['a byte-order mark', '\ufeffpod\ufeffcast', ['podcast']],
    ['a Persian non-joiner', 'می\u200cشود', ['میشود']],
    ['direction marks', '\u200fשלום\u200e \u202bעולם\u202c', ['שלום', 'עולם']],
    ['a zero-width space, which separates', 'pod\u200bcast', ['pod', 'cast']],
    ['a Russian stress mark', 'сотру́дничества', ['сотрудничества']],
    ['letters struck through', 'n̶o̶t̶', ['not']],
    ['a Latin accent SQLite does not know', 'Ǽon ǯ', ['æon', 'ʒ']],
    ['Cyrillic letters that differ by a mark', 'й и', ['й', 'и']],
    ['half-width katakana with voicing marks', 'ﾎﾞｰｲ', ['ボ', 'ー', 'イ']],
    ['a dash made of tatweel', 'الحلقة ـ المقدمة', ['الحلقة', 'المقدمة']],
    ['nothing but symbols', '🎙️ ™ — ـ', []],
  ])('are the same in SQLite and in memory with %s', (_name, text, words) => {
    const folded = foldText(text);
    expect(folded.text.split(' ').filter(Boolean)).toEqual(words);
    expect(index.tokensOf(text)).toEqual(words);
    expect(folded.offsets).toHaveLength(words.length);
  });
});

describe('foldText', () => {
  it.each([
    ['ASCII case and punctuation', "The Bee-Keeper's  HOUR!", ' the bee keeper s hour '],
    ['Latin accents, composed or not', 'Café Cafe\u0301 Ñandú', ' cafe cafe nandu '],
    ['several accents on one letter', 'Việt Nam', ' viet nam '],
    ['the dotted capital I', 'İstanbul', ' istanbul '],
    ['Greek final sigma', 'ΟΔΟΣ οδός', ' οδοσ οδόσ '],
    ['underscores', 'snake_case', ' snake case '],
    ['Japanese', 'テレビ東京', ' テ レ ビ 東 京 '],
    ['a mix of scripts', 'Tokyo東京2024', ' tokyo 東 京 2024 '],
    [
      'words with invisible characters inside',
      'pod\u00adcast bee\u200dkeeper\ufeff',
      ' podcast beekeeper ',
    ],
  ])('folds %s', (_name, text, expected) => {
    expect(foldText(text).text).toBe(expected);
  });

  it.each(['', '   ', '?!…', '🐝🐝'])('holds a lone space and no tokens for %j', (text) => {
    expect(foldText(text)).toMatchObject({ text: ' ', offsets: [] });
  });

  it.each([
    ['Devanagari vowel signs', 'की', 'कि'],
    ['the Cyrillic short i', 'й', 'и'],
    ['a Greek accent', 'ώ', 'ω'],
    ['Japanese voicing marks', 'ガ', 'カ'],
  ])('keeps words apart that differ in %s', (_name, one, other) => {
    expect(foldText(one).text).not.toBe(foldText(other).text);
  });

  it.each([
    ['ASCII', 'Hello, big  world', [0, 7, 12]],
    ['letters that decompose', 'Cafe\u0301 au lait', [0, 6, 9]],
    ['a ligature that grows', 'ﬁne day', [0, 4]],
    ['characters outside the basic plane', '🐝 bee 🐝 time', [3, 10]],
    ['scripts without spaces', 'fm 東京 radio', [0, 3, 4, 6]],
    ['marks that are dropped', 'مُحَمَّد علي', [0, 9]],
    ['invisible characters', '\u200epod\u00adcast é', [1, 10]],
    ['half-width katakana with voicing marks', 'ﾎﾞｰｲ ﾊﾟﾝ', [0, 2, 3, 5, 7]],
    ['emoji', '🎙️Bee 5️⃣hive', [3, 7, 10]],
    ['conjoining Hangul jamo', '\u1112\u1161\u11ab\u1100\u116e\u11a8 ok', [0, 3, 7]],
  ])('places the tokens of %s in the original', (_name, text, expected) => {
    expect(foldText(text).offsets).toEqual(expected);
  });
});

describe('foldKey', () => {
  it('is equal for titles that differ in case, accents and punctuation', () => {
    expect(foldKey('  Éclair & Friends: ')).toBe('eclair friends');
    expect(foldKey('ECLAIR, friends')).toBe('eclair friends');
  });

  it('is empty when nothing can be matched', () => {
    expect(foldKey('—')).toBe('');
  });
});

describe('isSearchable', () => {
  it.each([
    ['bee', true],
    ['7', true],
    ['東', true],
    ['', false],
    ['-- ?', false],
    ['🐝', false],
    ['\u0301', false],
  ])('%j → %s', (text, expected) => {
    expect(isSearchable(text)).toBe(expected);
  });
});

describe('displayTerm', () => {
  it.each([
    ['東 京 fm radio', '東京 fm radio'],
    ['テ レ ビ', 'テレビ'],
    ['bee keeping', 'bee keeping'],
  ])('writes %j as %j', (term, expected) => {
    expect(displayTerm(term)).toBe(expected);
  });
});

describe('collapseWhitespace', () => {
  it('turns every run of whitespace and control characters into one space', () => {
    expect(collapseWhitespace(' \n a\t\tb\u00a0 c\r\n')).toBe('a b c');
    expect(collapseWhitespace('\u0000a\u001b \u0007b')).toBe('a b');
  });
});

describe('joinApostrophes', () => {
  it.each([
    ['the one on a keyboard', "It's", 'Its'],
    ['a typographic one', 'It’s', 'Its'],
    ['an opening quote', 'It‘s', 'Its'],
    ['a grave accent', 'It`s', 'Its'],
    ['an acute accent', 'It´s', 'Its'],
    ['a prime', 'It′s', 'Its'],
    ['a full-width one', 'It＇s', 'Its'],
    ['a modifier letter', 'Itʼs', 'Its'],
    ['a modifier prime', 'Itʹs', 'Its'],
    ['a Hawaiian okina', 'Hawaiʻi', 'Hawaii'],
    ['an Arabic hamza', 'Qurʾan', 'Quran'],
    ['an Arabic ayn', 'Kaʿba', 'Kaba'],
    ['a Hebrew geresh', 'ג׳ורג׳', 'גורג׳'],
  ])('takes out %s', (_name, text, expected) => {
    expect(joinApostrophes(text)).toBe(expected);
  });

  it.each([
    ['after a digit', "The 90's Hour", 'The 90s Hour'],
    ['after a letter with an accent', "Café's Jose\u0301's", 'Cafés Jose\u0301s'],
    ['in Ukrainian', "П'ять хвилин", 'Пять хвилин'],
    ['several in one word', "Rock'n'Roll", 'RocknRoll'],
    ['in a name', "Dana O'Brell", 'Dana OBrell'],
    ['after a letter that elides, before a consonant', "C'mon, N'Sync", 'Cmon, NSync'],
    ['at the end of a longer word that elides', "Aujourd'hui dell'arte", 'Aujourdhui dellarte'],
  ])('takes one out %s', (_name, text, expected) => {
    expect(joinApostrophes(text)).toBe(expected);
  });

  it.each([
    ['French', "D'une île à l'autre, c'est l'été qu'on n'y a pas"],
    ['French with accents and ligatures', 'L’École d’État, l’œuvre, l’Âge'],
    ['French with a silent h', "L'Heure d'histoire"],
    ['Italian', "L'arte c'è, d'Italia"],
    ['a name written the same way', "D'Angelo"],
  ])('leaves an elision as it is: %s', (_name, text) => {
    expect(joinApostrophes(text)).toBe(text);
  });

  it.each(["'Tis the Dogs'", "Rockin' Out", "'90s", '5 ’ 6', "👑's", 'Its', ''])(
    'leaves %j, where none is inside a word',
    (text) => {
      expect(joinApostrophes(text)).toBe(text);
    },
  );
});

describe('hash48', () => {
  /**
   * Stored in every catalog, so a change makes existing ones unreadable. The values come from
   * a separate implementation in Python.
   */
  it.each([
    ['', 31463940555155],
    ['hive hour', 936100489872],
    ['東 京', 95035958281638],
  ])('keeps the stored value of %j', (text, expected) => {
    expect(hash48(text)).toBe(expected);
  });

  it.each([
    ['a', 0xe40c292c],
    ['foobar', 0xbf9cf968],
  ])('holds the published FNV-1a value of %j in its upper half', (text, fnv1a) => {
    expect(Math.floor(hash48(text) / 2 ** 24)).toBe(fnv1a & 0xffffff);
  });

  it('gives 20,000 similar titles 20,000 different 48-bit integers', () => {
    const hashes = Array.from({ length: 20_000 }, (_, i) => hash48(`show ${i}`));
    expect(new Set(hashes).size).toBe(20_000);
    expect(hashes.every((hash) => Number.isInteger(hash) && hash >= 0 && hash < 2 ** 48)).toBe(
      true,
    );
  });
});

describe('offsets where Hangul letters compose', () => {
  it.each([
    ['ㅅㅏ랑해 bee', [0, 2, 3, 5]],
    ['가ㄳ bee', [0, 3]],
    ['\uac00\u11a8 bee', [0, 3]],
    ['하\u2060ᆫ bee', [0, 4]],
  ])('gives %j one offset per token', (text, offsets) => {
    expect(foldText(text).offsets).toEqual(offsets);
  });

  it('finds a match after them where it is', () => {
    expect(findTerm(foldText('ㅅㅏ랑해 bee'), 'bee')).toBe(5);
  });
});

describe('a mark of another script after an accented Latin letter', () => {
  it.each(['é\u05b8', 'é\u064e', '\u020f\u05a3', 'é\u093c'])(
    'folds %j to the token SQLite stores',
    (text) => {
      const index = openSearchIndex();
      try {
        expect(foldText(text).text.trim().split(' ')).toEqual(index.tokensOf(text));
      } finally {
        index.close();
      }
    },
  );
});
