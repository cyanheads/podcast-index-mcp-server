/**
 * @fileoverview Text folding shared by the catalog index and the in-memory matcher, so
 * one query means the same thing against SQLite's FTS5 and against an episode's notes.
 * @module services/text/normalize
 */

const NON_ASCII = /\P{ASCII}/u;

/**
 * Scripts written without spaces between words, plus Hangul, whose words carry their
 * particles. Each character becomes a token of its own, so text matches by sequence.
 * U+30FC, the long-vowel mark, belongs to no single script.
 */
const UNSPACED_SCRIPTS = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\u{30fc}]`;
const UNSPACED = new RegExp(UNSPACED_SCRIPTS, 'gu');
const GAP_BETWEEN_UNSPACED = new RegExp(`(?<=${UNSPACED_SCRIPTS}) (?=${UNSPACED_SCRIPTS})`, 'gu');

/**
 * Hebrew points, Arabic vowel marks, and accents that compose with no letter, such as Russian
 * stress marks: readers leave them out, so a match must not need them.
 */
const OPTIONAL_MARKS =
  /[\u{0300}-\u{036f}\u{0591}-\u{05bd}\u{05bf}\u{05c1}\u{05c2}\u{05c4}\u{05c5}\u{05c7}\u{0610}-\u{061a}\u{064b}-\u{065f}\u{0670}\u{06d6}-\u{06dc}\u{06df}-\u{06e8}\u{06ea}-\u{06ed}]/gu;

/** The Arabic tatweel, which only makes a word longer. A letter to Unicode, so it goes once the others are composed. */
const TATWEEL = '\u{640}';

/** Accents fold on Latin and Greek letters: elsewhere a mark makes a different word. */
const ACCENTS = /([\p{Script=Latin}\p{Script=Greek}])[\u{0300}-\u{036f}]+/gu;

/**
 * Characters that show nothing and separate nothing, so a word is the same with or without
 * them: soft hyphens, joiners, direction marks, and the selectors that follow an emoji.
 */
const INVISIBLE_CHARACTERS = String.raw`\u{34f}\u{180b}-\u{180f}\u{fe00}-\u{fe0f}\u{ad}\u{61c}\u{200c}-\u{200f}\u{202a}-\u{202e}\u{2060}-\u{206f}\u{feff}\u{e0000}-\u{e0fff}`;
const INVISIBLE = new RegExp(`[${INVISIBLE_CHARACTERS}]+`, 'gu');

/** Half-width katakana voicing marks: letters whose compatibility forms are marks. */
const VOICING_MARKS = String.raw`\u{ff9e}\u{ff9f}`;

/**
 * More marks in a row than any writing uses, with what shows nothing between them. A word keeps
 * its first 30, the limit Unicode's Stream-Safe Text Format sets for normalizing text.
 */
const LONG_MARKS = new RegExp(
  String.raw`([\p{M}${VOICING_MARKS}${INVISIBLE_CHARACTERS}]{30})[\p{M}${VOICING_MARKS}${INVISIBLE_CHARACTERS}]+`,
  'gu',
);

/** ™ and ℠, whose compatibility forms are letters: `Podcast™` would become the word `podcasttm`. */
const TRADEMARKS = /[\u{2120}\u{2122}]/gu;

/** FTS5 treats private-use characters as token characters. Keep C++ distinct even from “cplusplus”. */
const PLUS_PLUS = '\uE001';
const SHARP = '\uE002';
const WORD_CHARACTERS = String.raw`\p{L}\p{N}\p{Mn}\p{Mc}${PLUS_PLUS}${SHARP}`;
const SEPARATORS = new RegExp(`[^${WORD_CHARACTERS}]+`, 'gu');
const ASCII_SEPARATORS = /[^a-z0-9]+/g;
const TOKEN = new RegExp(`[${WORD_CHARACTERS}]+`, 'gu');
const SPACES = / +/g;
const SEARCHABLE = /[\p{L}\p{N}]/u;

/**
 * A base character with its marks. Conjoining Hangul jamo stay together, and so do half-width
 * katakana and their voicing marks: NFKC composes across both.
 */
const CLUSTER = new RegExp(
  String.raw`(?:[\u{1100}-\u{115f}][\u{1160}-\u{11a7}]*[\u{11a8}-\u{11ff}]*|\P{M})[\p{M}${VOICING_MARKS}${INVISIBLE_CHARACTERS}]*|\p{M}+`,
  'gu',
);
/** A cluster whose base is a Hangul letter, which a Hangul mark after other text is not. */
const HANGUL_LETTER = /^(?=\p{L})\p{Script=Hangul}/u;

/** Letters publishers write for an apostrophe, the Hawaiian okina and the Arabic hamza among them. */
const APOSTROPHE_LETTERS = '\u{2b9}\u{2bb}\u{2bc}\u{2be}\u{2bf}';

/** What publishers write for an apostrophe: quotes, accents and primes, and those letters. */
const APOSTROPHE = String.raw`['\u{60}\u{b4}${APOSTROPHE_LETTERS}\u{5f3}\u{2018}\u{2019}\u{2032}\u{ff07}]`;

const SYMBOL = new RegExp(
  String.raw`(?<![\p{L}\p{N}\p{M}]|${APOSTROPHE})(\p{Script=Latin})(\+\+(?!\+)|[#♯](?![#♯]|[!@$%^&*]*[\p{L}\p{N}\p{M}]))`,
  'gu',
);
const NEEDS_FOLD = /\P{ASCII}|#|\+\+/u;

/**
 * The start of `l'air`, `c'est` or `qu'il`, before a vowel or h. Joined, these would make other
 * words: `dune` is in 100 titles, and `d'une` in 407.
 */
const ELISION = `(?<![${WORD_CHARACTERS}])(?:[cdjlmnst]|qu)${APOSTROPHE}(?=[aeiouyhæœà-åè-ïò-öù-ý])`;
/** An apostrophe between a letter or digit, with its marks, and a letter. */
const INNER_APOSTROPHE = new RegExp(
  String.raw`${APOSTROPHE}(?<=[\p{L}\p{N}]\p{M}*${APOSTROPHE})(?<!${ELISION})(?=\p{L})`,
  'giu',
);

/** Text with the apostrophes inside its words taken out, the way many people type them: `It's` as `Its`. */
export function joinApostrophes(text: string): string {
  return text.replace(INNER_APOSTROPHE, '');
}

/**
 * Lower-case letters that Unicode takes for no plain letter with an accent, each followed by what
 * people type for it: first those of alphabets, then small capitals, which are plain letters in
 * another style. Every letter has one reading, the one most publishers use who write without it.
 */
const TYPED_LETTERS =
  'ıi øo łl æae đd ßss ðd œoe əe þth ɛe ɔo ŋn ɩi ħh ɗd ɓb ƙk ƴy ᴀa ʙb ᴄc ᴅd ᴇe ꜰf ɢg ʜh ɪi ᴊj ᴋk ʟl ᴍm ɴn ᴏo ᴘp ꞯq ʀr ꜱs ᴛt ᴜu ᴠv ᴡw ʏy ᴢz';

/** What stands for a letter once accents are gone. One used as an apostrophe ends a word, as `’` does. */
const READINGS: ReadonlyMap<string, string> = new Map([
  ...TYPED_LETTERS.split(' ').map((pair) => [pair.charAt(0), pair.slice(1)] as const),
  ...Array.from(APOSTROPHE_LETTERS, (letter) => [letter, ' '] as const),
]);
const READ_LETTERS = new RegExp(`[${[...READINGS.keys()].join('')}]`, 'gu');

/** Compatibility forms unified: full-width letters, ligatures and styled letters become plain ones. */
export function unifyForms(text: string): string {
  return text.replace(TRADEMARKS, ' ').replace(LONG_MARKS, '$1').normalize('NFKC');
}

/**
 * Folds text that is not all ASCII: words in one case, without optional marks, between spaces.
 * Optional marks go while letters are composed, since a mark that makes a letter is among them, and
 * before Latin accents, which another script's mark would otherwise keep apart from their letter.
 */
function fold(text: string): string {
  return unifyForms(text)
    .replace(INVISIBLE, '')
    .toLowerCase()
    .replaceAll('ς', 'σ')
    .normalize('NFC')
    .replace(
      SYMBOL,
      (_, letter: string, suffix: string) => `${letter}${suffix === '++' ? PLUS_PLUS : SHARP} `,
    )
    .replaceAll('ё', 'е')
    .replace(OPTIONAL_MARKS, '')
    .normalize('NFD')
    .replace(ACCENTS, '$1')
    .replace(READ_LETTERS, (letter) => READINGS.get(letter) as string)
    .normalize('NFC')
    .replaceAll(TATWEEL, '')
    .replace(SEPARATORS, ' ')
    .replace(UNSPACED, ' $& ');
}

/**
 * The form handed to FTS5. It is folded already, so the tokenizer has only to split it, and
 * the index holds the tokens {@link foldText} gives. Left to itself, FTS5 takes symbols newer
 * than its character table, 🎙 among them, for letters. ASCII text it reads the same way.
 */
export function normalizeText(text: string): string {
  return NEEDS_FOLD.test(text) ? fold(text) : text;
}

/** Text folded for in-memory matching. */
export interface FoldedText {
  /** Where a token begins in the original string, counting tokens from 0. Costs little more than folding did. */
  offsetOf(token: number): number | undefined;
  /** Tokens as ` tok tok tok `, so a term is present when `includes(` + '` term `' + `)` is. A lone space when there are none. */
  readonly text: string;
}

/** Folds text for {@link matchesText}-style matching. Linear in the text. */
export function foldText(original: string): FoldedText {
  const tokens = NEEDS_FOLD.test(original)
    ? fold(original).replace(SPACES, ' ')
    : original.toLowerCase().replace(ASCII_SEPARATORS, ' ');
  const trimmed = tokens.trim();
  return {
    offsetOf: (token) => tokenOffset(original, token),
    text: trimmed ? ` ${trimmed} ` : ' ',
  };
}

/** How many tokens stand before `at`, the index of a space in a {@link FoldedText}'s `text`. */
export function tokensBefore(text: string, at: number): number {
  let tokens = 0;
  for (let i = text.indexOf(' '); i < at; i = text.indexOf(' ', i + 1)) tokens++;
  return tokens;
}

/** Text of up to this length is folded one character cluster at a time, which takes many times as long. */
const CLUSTERWISE_CHARS = 64;

/**
 * What text can be cut in front of, with each part folded on its own: whitespace, and letters that
 * are a word each and compose with nothing before them. U+FEFF counts as whitespace in a pattern,
 * but it shows nothing, so it is part of a word.
 */
const CUTTABLE = /[^\S\u{feff}]|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Finds one token by folding one half of what is left of the text at a time. */
function tokenOffset(original: string, token: number): number | undefined {
  let from = 0;
  let to = original.length;
  let ahead = token;
  while (to - from > CLUSTERWISE_CHARS) {
    const cut = cutNearMiddle(original, from, to);
    if (cut === undefined) break;
    const { text } = foldText(original.slice(from, cut));
    const tokens = tokensBefore(text, text.length - 1);
    if (ahead < tokens) {
      to = cut;
    } else {
      ahead -= tokens;
      from = cut;
    }
  }
  const offset = tokenOffsets(original.slice(from, to))[ahead];
  return offset === undefined ? undefined : from + offset;
}

/** The first place to cut after the middle, else the last one before it. */
function cutNearMiddle(text: string, from: number, to: number): number | undefined {
  const middle = (from + to) >> 1;
  for (let i = middle; i < to; i++) if (CUTTABLE.test(text.charAt(i))) return i;
  for (let i = middle - 1; i > from; i--) if (CUTTABLE.test(text.charAt(i))) return i;
  return;
}

/**
 * Where every token begins. Folds one character cluster at a time, recording where each folded unit
 * came from. Clusters fold independently, except that Hangul letters typed one by one compose into
 * a syllable (`ㅅㅏ` is `사`): a cluster that does so joins the one before it. The tokens are
 * therefore the ones folding the whole string gives.
 */
function tokenOffsets(original: string): number[] {
  if (!NON_ASCII.test(original)) {
    return Array.from(original.toLowerCase().matchAll(/[a-z0-9]+/g), (match) => match.index);
  }
  const pieces: { folded: string; index: number; text: string }[] = [];
  for (const { 0: text, index } of original.matchAll(CLUSTER)) {
    const folded = normalizeText(text).toLowerCase();
    const previous = pieces.at(-1);
    if (previous && HANGUL_LETTER.test(text) && HANGUL_LETTER.test(previous.text)) {
      const joined = normalizeText(previous.text + text);
      if (joined.length < previous.folded.length + folded.length) {
        previous.text += text;
        previous.folded = joined;
        continue;
      }
    }
    pieces.push({ folded, index, text });
  }
  let folded = '';
  const source: number[] = [];
  for (const piece of pieces) {
    for (let i = 0; i < piece.folded.length; i++) source.push(piece.index);
    folded += piece.folded;
  }
  return Array.from(folded.matchAll(TOKEN), (match) => source[match.index] as number);
}

/** Folded tokens joined by single spaces: equal for two strings that differ only in case, Latin accents or punctuation. */
export function foldKey(text: string): string {
  return foldText(text).text.trim();
}

/** A number followed by `%` (after `unifyForms`, so `％`, `﹪` and full-width digits are ASCII). */
const NUMBER_PERCENT = /(?<![\p{L}\p{N}\p{M}])(\p{Nd}+)\s*%/gu;

/** `<number> per cent` inside an already-folded key, canonicalized beside `<number>%` in {@link titleKey}. */
const NUMBER_PER_CENT = /(?<=^| )(\p{Nd}+) per cent(?=$| )/gu;

/** What `&` is said aloud as in each mapped base language, beside English `and`. */
const AMPERSAND_WORDS: ReadonlyMap<string, readonly string[]> = new Map([
  ['da', ['og']],
  ['de', ['und']],
  ['es', ['y', 'e']],
  ['fr', ['et']],
  ['it', ['e']],
  ['nb', ['og']],
  ['nl', ['en']],
  ['nn', ['og']],
  ['no', ['og']],
  ['pt', ['e']],
  ['sv', ['och']],
]);

/** Matches the leading letter run of a language tag, matching `baseLanguage()` without importing `language-names`. */
const BASE_LANGUAGE = /[\p{L}\p{M}]+/u;

function conjunctionsFor(language?: string | null): readonly string[] {
  if (!language) return [];
  const base = BASE_LANGUAGE.exec(language)?.[0]?.toLowerCase();
  return base ? (AMPERSAND_WORDS.get(base) ?? []) : [];
}

/**
 * The key whole titles are compared by: folded, with `&` read as `and` (language-independently)
 * and `<number>%` or `<number> per cent` read as `<number> percent`. Were `&` or `%` dropped,
 * `Inside & Out` would equal `Inside Out` and `99% Invisible` would equal `99 Invisible`.
 */
export function titleKey(title: string): string {
  const text = NON_ASCII.test(title) ? unifyForms(title) : title;
  const expanded = text.replaceAll('&', ' and ').replace(NUMBER_PERCENT, '$1 percent ');
  const folded = foldKey(expanded);
  return folded.includes(' per cent') ? folded.replace(NUMBER_PER_CENT, '$1 percent') : folded;
}

/**
 * Every way a title or a person's name is searched for, folded and each once: as written, with
 * `<number>%` as `percent` and `per cent`, with `&` as `and` (plus the language's conjunction(s)
 * when mapped) and without either, and each without its apostrophes. The first spelling is the
 * folded text as written whenever it is non-empty. A name with none of them has one spelling,
 * and one with nothing to search for has none.
 */
export function nameSpellings(name: string, language?: string | null): string[] {
  const spellings = new Set<string>();
  const localized = conjunctionsFor(language);
  for (const raw of new Set([name, joinApostrophes(name)])) {
    const text = NON_ASCII.test(raw) ? unifyForms(raw) : raw;
    const withPercent = text.includes('%') ? text.replace(NUMBER_PERCENT, '$1 percent ') : text;
    const percentForms =
      withPercent !== text
        ? [text, withPercent, text.replace(NUMBER_PERCENT, '$1 per cent ')]
        : [text];
    for (const form of percentForms) {
      const hasAmp = form.includes('&');
      const withAnd = hasAmp ? foldKey(form.replaceAll('&', ' and ')) : foldKey(form);
      const words = withAnd.split(' ');
      if (words.includes('and')) {
        spellings.add(foldKey(form));
        spellings.add(withAnd);
        spellings.add(words.filter((word) => word !== 'and').join(' '));
        if (hasAmp) {
          for (const word of localized) {
            spellings.add(foldKey(form.replaceAll('&', ` ${word} `)));
          }
        }
      } else {
        spellings.add(withAnd);
      }
    }
  }
  spellings.delete('');
  return [...spellings];
}

/** Whether text holds a letter or digit, without which nothing can match it. */
export function isSearchable(text: string): boolean {
  return SEARCHABLE.test(text);
}

/** A folded term as a person would write it: characters of unspaced scripts rejoined. */
export function displayTerm(term: string): string {
  return term.replace(GAP_BETWEEN_UNSPACED, '').replaceAll(PLUS_PLUS, '++').replaceAll(SHARP, '#');
}

/** Collapses every run of whitespace and control characters to one space, for values shown on one line. */
export function collapseWhitespace(text: string): string {
  return text.replace(/[\s\p{Cc}]+/gu, ' ').trim();
}

/** Every line break Unicode knows as LF, and no other control character but the tab, for text of several lines. */
export function cleanLines(text: string): string {
  return text.replace(/\r\n?|[\v\f\u{85}\u{2028}\u{2029}]/gu, '\n').replace(/[^\P{Cc}\t\n]+/gu, '');
}

/**
 * A 48-bit FNV-1a hash over two lanes: exact as a JavaScript number, six bytes in SQLite,
 * and the same on every runtime. Not collision-free, so every hit is confirmed by comparison.
 */
export function hash48(text: string): number {
  let high = 0x811c9dc5;
  let low = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    high = Math.imul(high ^ unit, 0x01000193);
    low = Math.imul(low ^ (unit + 0x9e37), 0x85ebca6b);
    low ^= low >>> 13;
  }
  return ((high >>> 0) & 0xffffff) * 0x1000000 + ((low >>> 0) & 0xffffff);
}
