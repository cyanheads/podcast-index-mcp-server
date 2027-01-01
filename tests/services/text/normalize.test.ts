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
  nameSpellings,
  normalizeText,
  titleKey,
} from '@/services/text/normalize.js';
import { firstTerm } from '@/services/text/query-parser.js';
import { expectLinearCost } from '../../helpers/growth.js';
import { offsetsOf } from '../../helpers/offsets.js';
import { openSearchIndex } from '../../helpers/search-index.js';

describe('normalizeText', () => {
  it.each([
    ['leaves ASCII as it is', "Don't Panic -- S2:E4", "Don't Panic -- S2:E4"],
    ['folds case and Latin accents, since SQLite knows fewer', 'CAFE\u0301 Ǿre', 'cafe ore'],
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
    ['a Latin accent SQLite does not know', 'Ǽon ǯ', ['aeon', 'ʒ']],
    ['letters that no accent makes', 'Ło\u0301dź GRØNN Straẞe', ['lodz', 'gronn', 'strasse']],
    ['a small capital', 'ᴀʟᴇx', ['alex']],
    ['a letter used as an apostrophe', 'Hawaiʻi ʼn Itʼs', ['hawai', 'i', 'n', 'it', 's']],
    ['Cyrillic letters that differ by a mark', 'й и ї і ў у', ['й', 'и', 'ї', 'і', 'ў', 'у']],
    [
      'Greek accents, dialytika and polytonic marks',
      'Ελλάδα Ελλα\u0301δα Μαΐου ἀγαθός τῇ ᾼ ῥυθμός',
      ['ελλαδα', 'ελλαδα', 'μαιου', 'αγαθοσ', 'τη', 'α', 'ρυθμοσ'],
    ],
    [
      'Russian yo composed, decomposed and stressed',
      'Чёрный ЧЁРНЫЙ е\u0308 ё\u0301',
      ['черный', 'черный', 'е', 'е'],
    ],
    ['half-width katakana with voicing marks', 'ﾎﾞｰｲ', ['ボ', 'ー', 'イ']],
    ['a dash made of tatweel', 'الحلقة ـ المقدمة', ['الحلقة', 'المقدمة']],
    ['nothing but symbols', '🎙️ ™ — ـ', []],
  ])('are the same in SQLite and in memory with %s', (_name, text, words) => {
    const folded = foldText(text);
    expect(folded.text.split(' ').filter(Boolean)).toEqual(words);
    expect(index.tokensOf(text)).toEqual(words);
    expect(offsetsOf(folded)).toHaveLength(words.length);
  });
});

describe('foldText', () => {
  it('indexes distinct C, C++, C# and F# tokens and preserves version and cue offsets', () => {
    expect(new Set(['C', 'C++', 'C#', 'F#', 'csharp', 'cplusplus'].map(foldKey)).size).toBe(6);
    expect(foldKey('Ｃ＋＋20 C#!')).toBe(`${foldKey('C++')} 20 ${foldKey('C♯')}`);
    expect(offsetsOf(foldText('Ｃ＋＋20 C#! ok'))).toEqual([0, 3, 6, 10]);
    expect(offsetsOf(foldText('C++20 C#! ok'))).toEqual([0, 3, 6, 10]);
  });
  it('keeps hashtags, censored words, grades and ordinary punctuation as separators', () => {
    expect(foldKey('America’s#1 #metoo f### A+++ A+ Q+A T+ F#!k S#!T c#9')).toBe(
      'america s 1 metoo f a a q a t f k s t c 9',
    );
  });
  it.each([
    ['ASCII case and punctuation', "The Bee-Keeper's  HOUR!", ' the bee keeper s hour '],
    ['Latin accents, composed or not', 'Café Cafe\u0301 Ñandú', ' cafe cafe nandu '],
    ['several accents on one letter', 'Việt Nam', ' viet nam '],
    ['the dotted capital I', 'İstanbul', ' istanbul '],
    ['Greek final sigma and accents', 'ΟΔΟΣ οδός', ' οδοσ οδοσ '],
    [
      'Greek capitals, tonos, dialytika and polytonic marks',
      'Ελλάδα ΕΛΛΑΔΑ Μαΐου ἀγαθός τῇ ᾼ ῥυθμός',
      ' ελλαδα ελλαδα μαιου αγαθοσ τη α ρυθμοσ ',
    ],
    [
      'Russian yo in either case, decomposed or stressed',
      'Чёрный ЧЁРНЫЙ Черный е\u0308 ё\u0301',
      ' черный черный черный е е ',
    ],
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
    const folded = foldText(text);
    expect(folded.text).toBe(' ');
    expect(offsetsOf(folded)).toEqual([]);
  });

  it.each([
    ['Devanagari vowel signs', 'की', 'कि'],
    ['the Cyrillic short i', 'й', 'и'],
    ['the Ukrainian yi', 'ї', 'і'],
    ['the Belarusian short u', 'ў', 'у'],
    ['Japanese voicing marks', 'ガ', 'カ'],
  ])('keeps words apart that differ in %s', (_name, one, other) => {
    expect(foldText(one).text).not.toBe(foldText(other).text);
  });

  it.each([
    ['ASCII', 'Hello, big  world', [0, 7, 12]],
    ['letters that decompose', 'Cafe\u0301 au lait', [0, 6, 9]],
    ['a ligature that grows', 'ﬁne day', [0, 4]],
    ['letters that become two', 'œuf ßæþ Straße æ ok', [0, 4, 8, 15, 17]],
    ['a letter used as an apostrophe', 'Hawaiʻi ʻokina bee', [0, 6, 9, 15]],
    ['characters outside the basic plane', '🐝 bee 🐝 time', [3, 10]],
    ['scripts without spaces', 'fm 東京 radio', [0, 3, 4, 6]],
    ['marks that are dropped', 'مُحَمَّد علي', [0, 9]],
    ['invisible characters', '\u200epod\u00adcast é', [1, 10]],
    ['half-width katakana with voicing marks', 'ﾎﾞｰｲ ﾊﾟﾝ', [0, 2, 3, 5, 7]],
    ['emoji', '🎙️Bee 5️⃣hive', [3, 7, 10]],
    ['conjoining Hangul jamo', '\u1112\u1161\u11ab\u1100\u116e\u11a8 ok', [0, 3, 7]],
    ['Greek accents and polytonic marks', 'Ελλάδα Ελλα\u0301δα τῇ ᾼ ῥυθμός', [0, 7, 15, 18, 20]],
    ['Russian yo composed, decomposed and stressed', 'Чёрный е\u0308 ё\u0301 ок', [0, 7, 10, 13]],
  ])('places the tokens of %s in the original', (_name, text, expected) => {
    expect(offsetsOf(foldText(text))).toEqual(expected);
  });
});

describe('a Latin letter that no accent makes', () => {
  const index = openSearchIndex();
  afterAll(() => index.close());

  it.each([
    ['ı', 'I', 'i'],
    ['ø', 'Ø', 'o'],
    ['ł', 'Ł', 'l'],
    ['æ', 'Æ', 'ae'],
    ['đ', 'Đ', 'd'],
    ['ß', 'ẞ', 'ss'],
    ['ð', 'Ð', 'd'],
    ['œ', 'Œ', 'oe'],
    ['ə', 'Ə', 'e'],
    ['þ', 'Þ', 'th'],
    ['ɛ', 'Ɛ', 'e'],
    ['ɔ', 'Ɔ', 'o'],
    ['ŋ', 'Ŋ', 'n'],
    ['ɩ', 'Ɩ', 'i'],
    ['ħ', 'Ħ', 'h'],
    ['ɗ', 'Ɗ', 'd'],
    ['ɓ', 'Ɓ', 'b'],
    ['ƙ', 'Ƙ', 'k'],
    ['ƴ', 'Ƴ', 'y'],
  ])('is read as people type it: %s and %s as %s', (small, capital, typed) => {
    const plain = `b${typed}e ${typed}`;
    for (const letter of [small, capital]) {
      const text = `b${letter}e ${letter}`;
      expect(foldKey(text)).toBe(plain);
      expect(index.tokensOf(text)).toEqual(plain.split(' '));
      expect(offsetsOf(foldText(text))).toEqual([0, 4]);
    }
  });

  it.each([
    ['ǿ', 'o'],
    ['Ǿ', 'o'],
    ['ǽ', 'ae'],
    ['ǣ', 'ae'],
    ['ɔ\u0301', 'o'],
    ['Ə\u0301', 'e'],
    ['ł\u0336', 'l'],
  ])('is read the same with an accent of its own: %s as %s', (letter, typed) => {
    expect(foldKey(letter)).toBe(typed);
    expect(index.tokensOf(letter)).toEqual([typed]);
  });

  it('is a plain letter in small capitals', () => {
    expect(foldKey('ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘꞯʀꜱᴛᴜᴠᴡʏᴢ')).toBe('abcdefghijklmnopqrstuvwyz');
  });

  it.each([
    ['Ǆ', 'dz'],
    ['ĳ', 'ij'],
    ['ﬁ', 'fi'],
    ['ſ', 's'],
  ])('leaves the ligature %s as Unicode reads it', (letter, typed) => {
    expect(foldKey(letter)).toBe(typed);
  });

  it.each(['ʋ', 'ʃ', 'ǝ', 'ŧ', 'ƒ', 'ɲ', 'ʔ', 'ᴎ'])(
    'stays as it is when nobody types another for it: %s',
    (letter) => {
      expect(foldKey(letter)).toBe(letter);
    },
  );

  it('folds the dotted and the dotless i of Turkish to one letter, in either case', () => {
    for (const city of ['İstanbul', 'ISTANBUL', 'istanbul', 'ıstanbul']) {
      expect(foldKey(city)).toBe('istanbul');
    }
    for (const light of ['ışık', 'Işık', 'IŞIK', 'isik']) expect(foldKey(light)).toBe('isik');
  });

  it('is folded once: a folded text folds to itself', () => {
    const letters =
      'ıøłæđßðœəþɛɔŋɩħɗɓƙƴ ᴀʟᴇx Hawaiʻi ʼn ǿ ﬁ ʋ é 東京 Ελλάδα τῇ ᾼ Μαΐου Чёрный е\u0308 й ї ў';
    const once = foldKey(letters);
    expect(foldKey(once)).toBe(once);
    expect(foldKey(normalizeText(normalizeText(letters)))).toBe(once);
  });

  it.each([
    ['one that becomes one', 'ł'],
    ['one that becomes two', 'ß'],
    ['one with an accent', 'ǿ'],
    ['a small capital', 'ᴀ'],
    ['a letter used as an apostrophe', 'ʻ'],
    ['each between spaces', 'ø '],
    ['Greek polytonic letters', 'ἀῇᾼ '],
    ['Russian yo decomposed', 'е\u0308 '],
    ['digits and percent signs', '99% '],
    ['digits and spaces without percent', '1 '],
    ['digits and dots without percent', '0.5 '],
    ['per cent words', '99 per cent '],
    ['localized ampersands and percent', 'a & 10% '],
  ])('costs in proportion to the text when it is nothing else: %s', (_name, letter) => {
    const make = (size: number) => letter.repeat(size);
    expectLinearCost(make, foldKey, 200);
    expectLinearCost(make, titleKey, 200);
    expectLinearCost(make, (text) => nameSpellings(text, 'es'), 200);
  });

  it('costs in proportion on pathological line-break and digit/space runs', () => {
    for (const make of [
      (size: number) => `${'§1 x'.repeat(size)}\ny`,
      (size: number) => '  \r\n'.repeat(size),
      (size: number) => `${'9'.repeat(size)}${' '.repeat(size)}`,
      (size: number) => `${'9'.repeat(size)} per cent`,
    ]) {
      expectLinearCost(make, foldKey, 100);
      expectLinearCost(make, titleKey, 100);
      expectLinearCost(make, (text) => nameSpellings(text, 'de'), 100);
    }
  });
});

describe('an accent with an optional mark of another script on the same letter', () => {
  it.each([
    ['é\u05b8', 'e'],
    ['é\u064e', 'e'],
    ['ß\u064e\u0327', 'ss'],
    ['æ\u064e\u0301', 'ae'],
  ])('is ignored all the same: %j', (text, plain) => {
    expect(foldKey(text)).toBe(plain);
  });

  it('leaves letters that a mark of their own script makes', () => {
    // The Arabic alef with madda, and the Cyrillic short i, each written as two characters.
    expect(foldKey('\u0627\u0653')).toBe('\u0622');
    expect(foldKey('\u0438\u0306')).toBe('\u0439');
  });
});

describe('a letter used as an apostrophe', () => {
  it.each(['ʻ', 'ʼ', 'ʹ', 'ʾ', 'ʿ', '\u0374'])('splits a word as ’ does: %s', (letter) => {
    for (const text of ['Hawai*i', '*okina', "rock *n' roll", 'здоров*я']) {
      expect(foldKey(text.replaceAll('*', letter))).toBe(foldKey(text.replaceAll('*', '’')));
    }
  });
});

describe('the tokens of a long text', () => {
  it.each([
    ['letters that become two', 'Weiße œuf Bjørn ', [0, 6, 10]],
    ['words', 'Слово дня, café! ', [0, 6, 11]],
    ['letters that are words', '東京のラジオ', [0, 1, 2, 3, 4, 5]],
    ['words around a character that shows nothing', 'мёд\ufeffок улей ', [0, 7]],
    ['a mark after a space, which it is placed at', 'улей \u0940 пчела ', [0, 4, 7]],
    ['Hangul letters that compose', 'ㅅㅏ랑 улей ', [0, 2, 4]],
  ])('are placed as in a short one: %s', (_name, part, offsets) => {
    expect(offsetsOf(foldText(part))).toEqual(offsets);
    expect(offsetsOf(foldText(part.repeat(40)))).toEqual(
      Array.from({ length: 40 }, (_, i) => offsets.map((at) => at + i * part.length)).flat(),
    );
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

describe('titleKey', () => {
  it.each([
    ['War & Peace', 'war and peace'],
    ['war AND peace', 'war and peace'],
    ['War＆Peace', 'war and peace'],
    ['War ﹠ Peace', 'war and peace'],
    ['R&B', 'r and b'],
    ['& Juliet', 'and juliet'],
    ['Kot & Łoś', 'kot and los'],
    ['War, Peace', 'war peace'],
    ['99% Invisible', '99 percent invisible'],
    ['99 percent invisible', '99 percent invisible'],
    ['99 per cent invisible', '99 percent invisible'],
    ['99 Per-Cent Invisible', '99 percent invisible'],
    ['99%Invisible', '99 percent invisible'],
    ['100 % Realtalk', '100 percent realtalk'],
    ['0.5% Club', '0 5 percent club'],
    ['0,5% Club', '0 5 percent club'],
    ['0.5 per cent club', '0 5 percent club'],
    ['99％ Invisible', '99 percent invisible'],
    ['99﹪ Invisible', '99 percent invisible'],
    ['９９％ Invisible', '99 percent invisible'],
    ['10% Happier', '10 percent happier'],
    ['50% & 50 per cent', '50 percent and 50 percent'],
    ['a%b mp3%', 'a b mp3'],
    ['%', ''],
    ['dollars per cent', 'dollars per cent'],
    ['Ελλάδα', 'ελλαδα'],
    ['ΕΛΛΑΔΑ', 'ελλαδα'],
    ['Чёрный', 'черный'],
    ['&', 'and'],
    ['—', ''],
  ])('reads %j as %j', (title, key) => {
    expect(titleKey(title)).toBe(key);
  });

  it('keeps two titles apart that differ by a word', () => {
    expect(titleKey('Inside & Out')).not.toBe(titleKey('Inside Out'));
    expect(titleKey('99% Invisible')).not.toBe(titleKey('99 Invisible'));
  });
});

describe('nameSpellings', () => {
  it.each<[name: string, text: string, spellings: string[]]>([
    ['a plain name once', 'The Hive-Hour!', ['the hive hour']],
    ['a name with & twice', 'Mutton, Mead & Music', ['mutton mead music', 'mutton mead and music']],
    ['a name with "and" twice', 'War AND Peace', ['war and peace', 'war peace']],
    ['one with both three times', 'A & B and C', ['a b and c', 'a and b and c', 'a b c']],
    ['a name with & and no spaces', 'R&B', ['r b', 'r and b']],
    ['a full-width &', 'Ｒ＆Ｂ', ['r b', 'r and b']],
    ['a small &', 'R﹠B', ['r b', 'r and b']],
    ['an & at the start', '& Juliet', ['juliet', 'and juliet']],
    ['an & at the end', 'Juliet &', ['juliet', 'juliet and']],
    ['two of them', 'A & B & C', ['a b c', 'a and b and c']],
    ['an & beside letters that fold', 'Kot & Łoś', ['kot los', 'kot and los']],
    ['an & between words of an unspaced script', '東京&大阪', ['東 京 大 阪', '東 京 and 大 阪']],
    ['a name with an apostrophe twice', "It's Time", ['it s time', 'its time']],
    ['one with a letter for it twice', 'Hawaiʻi', ['hawai i', 'hawaii']],
    ['"and" with styled letters', '𝐁𝐞𝐞 𝐀𝐧𝐝 ᴀɴᴅ Wax', ['bee and and wax', 'bee wax']],
    [
      'no word that only holds "and"',
      'Andy’ll Stand, Band',
      ['andy ll stand band', 'andyll stand band'],
    ],
    ['a name of nothing else', '&', ['and']],
    ['the word alone', 'And', ['and']],
    [
      '99% Invisible with percent and per cent',
      '99% Invisible',
      ['99 invisible', '99 percent invisible', '99 per cent invisible'],
    ],
    [
      'missing trailing space after %',
      '99%Invisible',
      ['99 invisible', '99 percent invisible', '99 per cent invisible'],
    ],
    [
      'optional whitespace before %',
      '100 % Realtalk',
      ['100 realtalk', '100 percent realtalk', '100 per cent realtalk'],
    ],
    [
      'decimal with dot before %',
      '0.5% Club',
      ['0 5 club', '0 5 percent club', '0 5 per cent club'],
    ],
    [
      'decimal with comma before %',
      '0,5% Club',
      ['0 5 club', '0 5 percent club', '0 5 per cent club'],
    ],
    [
      'full-width percent',
      '99％ Invisible',
      ['99 invisible', '99 percent invisible', '99 per cent invisible'],
    ],
    [
      'small percent',
      '99﹪ Invisible',
      ['99 invisible', '99 percent invisible', '99 per cent invisible'],
    ],
    [
      'full-width digits and percent',
      '９９％ Invisible',
      ['99 invisible', '99 percent invisible', '99 per cent invisible'],
    ],
    [
      'all % replaced together',
      '50% - 100%',
      ['50 100', '50 percent 100 percent', '50 per cent 100 per cent'],
    ],
    ['bare % not expanded', '% Invisible', ['invisible']],
    ['% after letters not expanded', 'a%b mp3%', ['a b mp3']],
    [
      'word "percent" without % stays single-spelling',
      '100 Percent Financed Podcast',
      ['100 percent financed podcast'],
    ],
    ['nothing to search for', '🐝 — !', []],
    ['nothing', '', []],
  ])('gives %s: %s', (_name, text, spellings) => {
    expect(nameSpellings(text)).toEqual(spellings);
  });

  it.each<[language: string, name: string, expected: string[]]>([
    [
      'de',
      'Retrogames & Technik',
      ['retrogames technik', 'retrogames and technik', 'retrogames und technik'],
    ],
    [
      'de-de',
      'Retrogames ＆ Technik',
      ['retrogames technik', 'retrogames and technik', 'retrogames und technik'],
    ],
    [
      'de-AT',
      'Retrogames ﹠ Technik',
      ['retrogames technik', 'retrogames and technik', 'retrogames und technik'],
    ],
    ['es', 'Café & Té', ['cafe te', 'cafe and te', 'cafe y te', 'cafe e te']],
    ['es-mx', 'Café & Té', ['cafe te', 'cafe and te', 'cafe y te', 'cafe e te']],
    [
      'fr',
      'Café Crème & Croissants',
      ['cafe creme croissants', 'cafe creme and croissants', 'cafe creme et croissants'],
    ],
    [
      'fr-fr',
      'Café Crème & Croissants',
      ['cafe creme croissants', 'cafe creme and croissants', 'cafe creme et croissants'],
    ],
    ['pt', 'Pão & Café', ['pao cafe', 'pao and cafe', 'pao e cafe']],
    ['pt-br', 'Pão & Café', ['pao cafe', 'pao and cafe', 'pao e cafe']],
    ['it', 'Pane & Vino', ['pane vino', 'pane and vino', 'pane e vino']],
    ['nl', 'Brood & Kaas', ['brood kaas', 'brood and kaas', 'brood en kaas']],
    [
      'da',
      'Børsmorgen & Nyheder',
      ['borsmorgen nyheder', 'borsmorgen and nyheder', 'borsmorgen og nyheder'],
    ],
    [
      'no',
      'Børsmorgen & Økonominyhetene',
      [
        'borsmorgen okonominyhetene',
        'borsmorgen and okonominyhetene',
        'borsmorgen og okonominyhetene',
      ],
    ],
    [
      'nb-no',
      'Børsmorgen & Økonominyhetene',
      [
        'borsmorgen okonominyhetene',
        'borsmorgen and okonominyhetene',
        'borsmorgen og okonominyhetene',
      ],
    ],
    [
      'nn',
      'Børsmorgen & Økonominyhetene',
      [
        'borsmorgen okonominyhetene',
        'borsmorgen and okonominyhetene',
        'borsmorgen og okonominyhetene',
      ],
    ],
    ['sv', 'Kaffe & Kaka', ['kaffe kaka', 'kaffe and kaka', 'kaffe och kaka']],
    ['ja', '東京&大阪', ['東 京 大 阪', '東 京 and 大 阪']],
    ['en', 'War & Peace', ['war peace', 'war and peace']],
  ])('reads & in %s for %j', (language, name, expected) => {
    expect(nameSpellings(name, language)).toEqual(expected);
  });

  it('never strips localized conjunctions from names without &', () => {
    expect(nameSpellings('Retrogames und Technik', 'de')).toEqual(['retrogames und technik']);
    expect(nameSpellings('E.T.', 'fr')).toEqual(['e t']);
    expect(nameSpellings('Café y Té', 'es')).toEqual(['cafe y te']);
  });

  it('combines %, & (localized) and apostrophes with bounded spellings and as-written first', () => {
    const spellings = nameSpellings("MC Bogy & B-Lash's - 100% Realtalk", 'de-de');
    expect(spellings[0]).toBe('mc bogy b lash s 100 realtalk');
    expect(spellings).toContain('mc bogy und b lashs 100 percent realtalk');
    expect(spellings).toContain('mc bogy und b lashs 100 per cent realtalk');
    expect(spellings).toContain('mc bogy and b lash s 100 percent realtalk');
    expect(spellings.length).toBeLessThanOrEqual(18);
  });

  it('gives a name with everything six spellings, the one as written first', () => {
    const spellings = nameSpellings("Ben & Jerry's Q and A");
    expect(spellings[0]).toBe('ben jerry s q and a');
    expect(spellings.toSorted()).toEqual([
      'ben and jerry s q and a',
      'ben and jerrys q and a',
      'ben jerry s q a',
      'ben jerry s q and a',
      'ben jerrys q a',
      'ben jerrys q and a',
    ]);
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
    expect(offsetsOf(foldText(text))).toEqual(offsets);
  });

  it('finds a match after them where it is', () => {
    expect(firstTerm(foldText('ㅅㅏ랑해 bee'), ['bee'])).toBe(5);
  });
});

describe('a long run of marks', () => {
  /** A Devanagari vowel sign, which is part of its word. */
  const SIGN = '\u0940';

  it('stays one word, the same in SQLite and in memory', () => {
    const index = openSearchIndex();
    try {
      const text = `bee क${SIGN.repeat(100)} hive${'\u0301'.repeat(100)} hour`;
      const folded = foldText(text);
      const words = ['bee', `क${SIGN.repeat(30)}`, 'hive', 'hour'];
      expect(folded.text.trim().split(' ')).toEqual(words);
      expect(index.tokensOf(text)).toEqual(words);
      expect(offsetsOf(folded)).toEqual([0, 4, 106, 211]);
    } finally {
      index.close();
    }
  });

  it('is kept whole up to 30 marks and what is typed between them', () => {
    const word = `क${SIGN.repeat(30)}`;
    expect(foldKey(word)).toBe(word);
  });

  it.each<[name: string, run: string]>([
    ['marks of two classes', '\u0301\u0323'],
    ['marks between joiners', '\u0301\u200d\u0323\u200d'],
    ['marks between half-width voicing marks', '\uff9e\u0323'],
    ['marks between enclosing ones', '\u0301\u20dd\u0323'],
  ])('costs in proportion to its %s', (_name, run) => {
    const make = (size: number) => `bee ${run.repeat(size)} hive`;
    expectLinearCost(make, foldKey, 100);
    expectLinearCost(make, (text) => foldText(text).offsetOf(1), 100);
  });

  it('costs in proportion where separators stand between tone marks', () => {
    const make = (size: number) => `hive ${'.\u302e\u20dd'.repeat(size)}`;
    expectLinearCost(make, (text) => foldText(text).offsetOf(1), 100);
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
