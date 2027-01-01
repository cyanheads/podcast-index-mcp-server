/**
 * @fileoverview The query syntax every searching tool shares (words, `"phrases"`, `OR`,
 * `-word`), and its two back ends: an FTS5 expression for the catalog, and an in-memory
 * match for episodes and transcripts.
 * @module services/text/query-parser
 */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { joinCatalan, type SearchFieldText, type SearchText } from './catalan.js';
import {
  foldKey,
  isSearchable,
  nameSpellings,
  titleKey,
  tokensBefore,
  unifyForms,
} from './normalize.js';
import { termAlternatives } from './spellings.js';

const MAX_TERMS = 32;
const MAX_CHARACTERS = 1_000;

/**
 * A quoted phrase with its optional leading dash (at start or after whitespace) and closing quote,
 * or a run without spaces or quotes.
 */
const PIECE = /(?:(?<=^|\s)([-\u2010-\u2015\u2212]))?"([^"]*)("?)|[^\s"]+/g;
const LEADING_DASH = /^[-\u2010-\u2015\u2212]/;
const UNICODE_DASH = /^[\u2010-\u2015\u2212]/;
const WHITESPACE = /\s/;
const NON_ASCII = /\P{ASCII}/u;
const CAPITAL_NOT = /(?<![\p{L}\p{N}\p{M}])NOT(?![\p{L}\p{N}\p{M}])/gu;
const UNICODE_DASH_PREFIX = /(?<=^|\s)[\u2010-\u2015\u2212](?=\S)/gu;
const NON_WORD_LEAD = /[^\p{L}\p{N}\p{M}&%]+/uy;
const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;

export const LOWERCASE_OR_NOTICE =
  'Lowercase "or" was searched for as a word; uppercase OR joins alternatives.';

/** A parsed query. Terms are folded: tokens joined by single spaces. */
export interface ParsedQuery {
  /** Extra indexed words grouped by the one input term they represent. */
  alternatives?: Map<string, string[]>;
  /**
   * The query with uppercase `NOT` kept as a regular word, for when a show or episode title holds
   * capital `NOT`. Set when `NOT` excluded a term directly, no ASCII `-` was used, and the result
   * stays within `MAX_TERMS`.
   */
  asTitle?: ParsedQuery;
  /**
   * The query with leading Unicode dashes kept as punctuation, for when a show's exact title holds
   * that dash (`Foo –Bar`). Set when a Unicode dash excluded a term and no ASCII `-` was used.
   */
  asUnicodeDashTitle?: ParsedQuery;
  /** Caller spelling for terms whose punctuation would otherwise be lost. */
  dotted?: Map<string, string>;
  /** Terms no result may hold. */
  excluded: string[];
  /** A quoted exclusion can have the same folded text as an expanded positive term. */
  excludedAlternatives?: Map<string, string[]>;
  /** An exclusion can use a different spelling than a required term. */
  excludedSpellings?: Map<string, string>;
  /** Expanded inside each OR group before duplicate groups are removed. Quotes bind per occurrence. */
  expandedGroups?: string[][];
  /** Every group must match. The terms inside one group are alternatives. */
  groups: string[][];
  /** Whether lowercase `or` stood between two positive searchable terms (so its notice was emitted). */
  hasLowercaseOr?: true;
  /** Folded phrases with an explicit Catalan middle dot, paired with their keyboard spelling. */
  joined?: Map<string, string>;
  /** Folded targets directly negated by an operator `NOT` (used to verify raw titles). */
  notTargets?: string[];
  /** Sentences saying where the query was read other than as written. */
  rereadings: string[];
  /** Raw plain words, the only input eligible for a spacing correction. */
  spacing?: string;
  spellingNotices?: string[];
  /** The query as a `titleKey`, to compare with whole titles. Set only for plain words or one phrase. */
  title?: string;
  /** Folded targets excluded by a leading Unicode dash (used to verify raw titles). */
  unicodeDashTargets?: string[];
}

type QueryTerms = Pick<ParsedQuery, 'excluded' | 'groups'>;

const invalidQuery = (message: string) => validationError(message, { reason: 'invalid_query' });

/** Whether every letter that has a case is a capital, so that `NOT` stands out from nothing: `WHY NOT ME`. */
function isAllCapitals(text: string): boolean {
  const words = text.replace(/\b(?:AND|NOT|OR)\b/g, '');
  return /\p{Lu}/u.test(words) && !/\p{Ll}/u.test(words);
}

/** A `*` on the end of a word or a quoted phrase, where other searches take it for any ending. */
const TRAILING_STAR = /[\p{L}\p{N}\p{M}]"?\*+(?![\p{L}\p{N}\p{M}*])/u;

/** Parentheses without others inside, with the operator before them and the one after. */
const PARENTHESES = /(\b(?:OR|NOT)\s*|(?<=^|\s)[-\u2010-\u2015\u2212])?\(([^()]+)\)(\s*OR\b)?/g;

/**
 * Whether the query has parentheses that were meant to hold words together. Nothing here reads
 * them, so an operator beside them takes one word: `(deep learning) OR (neural nets)`.
 */
function hasLostGroup(text: string): boolean {
  const onePerPhrase = text.replace(/"[^"]*"?/g, 'x');
  return [...onePerPhrase.matchAll(PARENTHESES)].some(([, before, inner = '', after]) => {
    const words = inner.trim().split(/\s+/);
    if (before !== undefined && !before.startsWith('OR')) return words.length > 1;
    const isJoined = before !== undefined || after !== undefined;
    return isJoined && words.some((word, i) => i > 0 && word !== 'OR' && words[i - 1] !== 'OR');
  });
}

interface PieceToken {
  folded?: string;
  original?: string;
  piece: RegExpExecArray;
  plain?: string;
  startsAtBoundary: boolean;
  term: string;
}

interface ParseOptions {
  allCaps: boolean;
  literalNot: boolean;
  literalUnicodeDash: boolean;
  throwOnErrors: boolean;
}

interface InternalParseResult {
  hasAsciiMinus: boolean;
  notTargets: string[];
  parsed: ParsedQuery;
  unicodeDashTargets: string[];
}

function parsePieces(
  pieces: readonly PieceToken[],
  isWord: readonly boolean[],
  firstWord: number,
  lastWord: number,
  text: string,
  { allCaps, literalNot, literalUnicodeDash, throwOnErrors }: ParseOptions,
): InternalParseResult | undefined {
  const groups: number[][] = [];
  const excluded = new Set<string>();
  const isPositive = new Array<boolean>(pieces.length).fill(false);
  const notTargets = new Set<string>();
  const unicodeDashTargets = new Set<string>();

  let joinable = false;
  let pendingOr = false;
  let strayOr = false;
  let readAnd = false;
  let pendingNot = false;
  let readNot = false;
  let allCapsNot = false;
  let readUnicodeDash = false;
  let openQuote = false;
  let hasAsciiMinus = false;
  let phrases = 0;
  const terms = new Set<string>();

  for (const [index, { folded, piece, startsAtBoundary, term }] of pieces.entries()) {
    const phrase = piece[2];
    if (phrase === undefined && piece[0] === 'OR') {
      if (joinable && !pendingOr) pendingOr = true;
      else strayOr = true;
      continue;
    }
    if (phrase === undefined && piece[0] === 'AND' && index > 0 && index < pieces.length - 1) {
      readAnd = true;
      continue;
    }
    const isBetweenWords = index > firstWord && index < lastWord;
    if (phrase === undefined && piece[0] === 'NOT' && isBetweenWords && !literalNot) {
      if (allCaps) {
        allCapsNot = true;
      } else {
        pendingNot = true;
        readNot = true;
        continue;
      }
    }
    if (phrase !== undefined && piece[3] === '') openQuote = true;
    const rawDash =
      phrase !== undefined
        ? piece[1]
        : startsAtBoundary && LEADING_DASH.test(piece[0])
          ? piece[0][0]
          : undefined;
    const isUnicodeDash = rawDash !== undefined && UNICODE_DASH.test(rawDash);
    const hasDash = rawDash !== undefined && (!isUnicodeDash || !literalUnicodeDash);
    if (!isWord[index]) continue;
    terms.add(folded ?? term);

    const fromNot = pendingNot;
    const negated = hasDash || fromNot;
    pendingNot = false;
    if (hasDash) {
      if (isUnicodeDash) {
        readUnicodeDash = true;
        unicodeDashTargets.add(term);
      } else {
        hasAsciiMinus = true;
      }
    }
    if (fromNot && !hasDash) notTargets.add(term);
    if (phrase !== undefined) phrases++;
    if (negated) {
      if (pendingOr) strayOr = true;
      pendingOr = false;
      joinable = false;
      excluded.add(term);
      continue;
    }
    isPositive[index] = true;
    if (pendingOr) groups.at(-1)?.push(index);
    else groups.push([index]);
    pendingOr = false;
    joinable = true;
  }
  if (pendingOr) strayOr = true;

  if (terms.size === 0) {
    if (!throwOnErrors) return undefined;
    throw invalidQuery(
      strayOr
        ? 'The query holds only operators and no word to search for. To search for an operator as a word, quote it: "OR".'
        : 'The query holds no letter or digit to search for.',
    );
  }
  if (terms.size > MAX_TERMS) {
    if (!throwOnErrors) return undefined;
    throw invalidQuery(`The query has ${terms.size} distinct terms; the most is ${MAX_TERMS}.`);
  }

  const hasLowercaseOr = pieces.some(
    ({ piece }, index) =>
      piece[2] === undefined &&
      piece[0] === 'or' &&
      isPositive[index] &&
      index > 0 &&
      index < pieces.length - 1 &&
      isPositive[index - 1] &&
      isPositive[index + 1],
  );

  const isPlain =
    excluded.size === 0 &&
    groups.every((group) => group.length === 1) &&
    (phrases === 0 || groups.length === 1);
  const title = titleKey(text);
  const notTargetList = [...notTargets];
  const unicodeDashTargetList = [...unicodeDashTargets];
  const joined = new Map<string, string>();
  const dotted = new Map<string, string>();
  const alternatives = new Map<string, string[]>();
  const byOccurrence = new Map<number, string[]>();
  const excludedAlternatives = new Map<string, string[]>();
  const excludedSpellings = new Map<string, string>();
  const notices = new Set<string>();
  for (const [index, { original, piece, term, plain }] of pieces.entries()) {
    const raw = (piece[2] ?? piece[0]).replace(LEADING_DASH, '').trim();
    const labels = isPositive[index] ? dotted : excludedSpellings;
    if (/[\uE001\uE002]/u.test(term)) labels.set(term, original ?? raw);
    if (piece[2] === undefined && (isPositive[index] || excluded.has(term))) {
      const extra = termAlternatives(raw, term, notices, terms);
      if (extra.length) {
        if (isPositive[index]) byOccurrence.set(index, extra);
        (isPositive[index] ? alternatives : excludedAlternatives).set(term, extra);
      }
      if (extra.length && term.includes(' ')) labels.set(term, raw);
    }
    if (!plain) continue;
    joined.set(term, plain);
    labels.set(term, raw);
  }

  const at = (index: number) => (pieces[index] as PieceToken).term;
  const parsed: ParsedQuery = {
    ...(joined.size && { joined }),
    ...(dotted.size && { dotted }),
    ...(alternatives.size && {
      alternatives,
      expandedGroups: distinct(
        groups.map((group) => group.flatMap((i) => [at(i), ...(byOccurrence.get(i) ?? [])])),
      ),
    }),
    ...(excludedAlternatives.size && { excludedAlternatives }),
    ...(excludedSpellings.size && { excludedSpellings }),
    ...(notices.size && { spellingNotices: [...notices] }),
    ...(isPlain &&
      !phrases &&
      !literalNot &&
      !literalUnicodeDash &&
      !pieces.some(({ piece }) => /^(?:AND|OR|NOT)$/.test(piece[0])) && { spacing: text }),
    groups: distinct(groups.map((group) => group.map(at))),
    excluded: [...excluded],
    rereadings: [
      ...(strayOr ? ['An OR without a word to match on both sides was ignored.'] : []),
      ...(readAnd
        ? ['AND was read as the space between words, since all words must match anyway.']
        : []),
      ...(readNot
        ? ['NOT was read as a minus on the term after it. To search for the word, quote it: "NOT".']
        : []),
      ...(allCapsNot
        ? [
            'NOT was searched for as a word because the query is all capitals. To leave a word out, put - before it.',
          ]
        : []),
      ...(readUnicodeDash
        ? [
            'A dash before a term was read as - to exclude it. To search for the term instead, put a space after the dash or quote it.',
          ]
        : []),
      ...(hasLowercaseOr ? [LOWERCASE_OR_NOTICE] : []),
      ...(hasLostGroup(text)
        ? [
            'Parentheses do not group words: OR and a minus take only the one word or "quoted phrase" beside them.',
          ]
        : []),
      ...(TRAILING_STAR.test(text)
        ? ['A * is not a wildcard: join the forms of a word with OR, or give each its own minus.']
        : []),
      ...(openQuote ? ['The unclosed quote was read as running to the end of the query.'] : []),
    ],
    ...(isPlain && { title }),
    ...(hasLowercaseOr && { hasLowercaseOr: true }),
    ...(notTargetList.length > 0 && { notTargets: notTargetList }),
    ...(unicodeDashTargetList.length > 0 && { unicodeDashTargets: unicodeDashTargetList }),
  };

  return {
    hasAsciiMinus,
    notTargets: notTargetList,
    parsed,
    unicodeDashTargets: unicodeDashTargetList,
  };
}

/**
 * Parses a query a caller typed.
 * @throws {McpError} `invalid_query` when it is over 1,000 characters or 32 distinct terms,
 *   or holds no word to search for.
 */
export function parseQuery(query: string): ParsedQuery {
  if (query.length > MAX_CHARACTERS) {
    throw invalidQuery(
      `The query has ${query.length.toLocaleString('en-US')} characters; the most is ${MAX_CHARACTERS.toLocaleString('en-US')}.`,
    );
  }
  const text = unifyForms(query).replace(/[“”„‟«»]/g, '"');
  // Compatibility folding can change offsets. Only reuse the original token after checking it.
  const originals =
    text !== query && /[+#♯＋＃]/u.test(query)
      ? Array.from(
          query
            .replace(/[“”„‟«»＂]/g, '"')
            .replaceAll('－', '-')
            .matchAll(PIECE),
        )
      : [];
  const pieces: PieceToken[] = Array.from(text.matchAll(PIECE), (piece) => ({
    piece,
    startsAtBoundary: piece.index === 0 || WHITESPACE.test(text[piece.index - 1] ?? ''),
    term: foldKey(piece[2] ?? piece[0]),
  }));
  for (const [i, source] of originals.entries()) {
    const token = pieces[i];
    if (token && unifyForms(source[0]) === token.piece[0])
      token.original = (source[2] ?? source[0]).replace(LEADING_DASH, '').trim();
  }
  if (text.includes('·') || text.includes('•')) {
    // Keep a literal phrase such as "el la" distinct from el·la even in one query.
    const spellings = new Map<string, Set<string>>();
    for (const token of pieces) {
      const raw = token.piece[2] ?? token.piece[0];
      const plain = foldKey(joinCatalan(raw, 'query'));
      if (plain !== token.term) token.plain = plain;
      const forms = spellings.get(token.term) ?? new Set<string>();
      forms.add(plain);
      spellings.set(token.term, forms);
    }
    for (const token of pieces) {
      if (token.plain && spellings.get(token.term)?.size !== 1) {
        // Distinct matching keys still count as one folded input term.
        token.folded = token.term;
        token.term = token.plain;
      }
    }
  }
  const isWord = pieces.map(({ term }) => isSearchable(term));
  const firstWord = isWord.indexOf(true);
  const lastWord = isWord.lastIndexOf(true);
  const allCaps = isAllCapitals(text);

  const primary = parsePieces(pieces, isWord, firstWord, lastWord, text, {
    allCaps,
    literalNot: false,
    literalUnicodeDash: false,
    throwOnErrors: true,
  }) as InternalParseResult;

  const { hasAsciiMinus, notTargets, parsed, unicodeDashTargets } = primary;

  if (!hasAsciiMinus && notTargets.length > 0) {
    const asTitleResult = parsePieces(pieces, isWord, firstWord, lastWord, text, {
      allCaps,
      literalNot: true,
      literalUnicodeDash: false,
      throwOnErrors: false,
    });
    if (asTitleResult) {
      if (unicodeDashTargets.length > 0) {
        const bothResult = parsePieces(pieces, isWord, firstWord, lastWord, text, {
          allCaps,
          literalNot: true,
          literalUnicodeDash: true,
          throwOnErrors: false,
        });
        if (bothResult) asTitleResult.parsed.asUnicodeDashTitle = bothResult.parsed;
      }
      parsed.asTitle = asTitleResult.parsed;
    }
  }

  if (!hasAsciiMinus && unicodeDashTargets.length > 0) {
    const asDashResult = parsePieces(pieces, isWord, firstWord, lastWord, text, {
      allCaps,
      literalNot: false,
      literalUnicodeDash: true,
      throwOnErrors: false,
    });
    if (asDashResult) parsed.asUnicodeDashTitle = asDashResult.parsed;
  }

  return parsed;
}

/**
 * Slices a bounded token window starting at `start` so matching `target` stays strictly linear
 * even on adversarial inputs. Appends a letter when cut mid-word so a truncated word never
 * falsely matches a shorter target.
 */
function takeBoundedSnippet(
  text: string,
  start: number,
  target: string,
  requireFirstSearchable: boolean,
): string | undefined {
  const wordsNeeded = target.split(' ').length + 2;
  const limit = Math.min(text.length, start + Math.max(128, target.length * 4));
  let cursor = start;
  let firstChunkEnd = -1;
  let chunks = 0;
  while (cursor < limit && chunks < wordsNeeded) {
    while (cursor < limit && !WHITESPACE.test(text[cursor] as string)) cursor++;
    if (firstChunkEnd === -1) firstChunkEnd = cursor;
    chunks++;
    if (chunks < wordsNeeded) {
      while (cursor < limit && WHITESPACE.test(text[cursor] as string)) cursor++;
    }
  }
  if (firstChunkEnd <= start) return undefined;
  if (requireFirstSearchable && !isSearchable(foldKey(text.slice(start, firstChunkEnd)))) {
    return undefined;
  }
  if (
    cursor < text.length &&
    text.charCodeAt(cursor) >= 0xdc00 &&
    text.charCodeAt(cursor) <= 0xdfff
  ) {
    cursor++;
  }
  const cutMidWord = cursor < text.length && WORD_CHAR.test(text.slice(cursor, cursor + 2));
  return cutMidWord ? `${text.slice(start, cursor)}x` : text.slice(start, cursor);
}

function snippetStartsWith(snippet: string, target: string, language?: string): boolean {
  const prefix = `${target} `;
  return nameSpellings(snippet, language).some(
    (spelling) => spelling === target || spelling.startsWith(prefix),
  );
}

/**
 * Whether `rawTitle` contains whole-word capital `NOT` immediately before every target in
 * `notTargets`. Linear in `rawTitle.length`.
 */
export function hasCapitalNotInTitle(
  rawTitle: string,
  notTargets: readonly string[],
  language?: string,
): boolean {
  if (notTargets.length === 0) return false;
  const text = NON_ASCII.test(rawTitle) ? unifyForms(rawTitle) : rawTitle;
  if (!text.includes('NOT')) return false;
  const remaining = new Set(notTargets);
  for (const match of text.matchAll(CAPITAL_NOT)) {
    const afterNot = match.index + 3;
    NON_WORD_LEAD.lastIndex = afterNot;
    const skipped = NON_WORD_LEAD.exec(text);
    const start = skipped ? NON_WORD_LEAD.lastIndex : afterNot;
    if (start >= text.length) continue;
    for (const target of remaining) {
      const snippet = takeBoundedSnippet(text, start, target, false);
      if (snippet !== undefined && snippetStartsWith(snippet, target, language)) {
        remaining.delete(target);
      }
    }
    if (remaining.size === 0) return true;
  }
  return false;
}

/**
 * Whether `rawTitle` holds a leading or space-preceded Unicode dash immediately before every
 * target in `targets` (`Foo –Bar`, `–Intro`). Linear in `rawTitle.length`.
 */
export function hasUnicodeDashInTitle(
  rawTitle: string,
  targets: readonly string[],
  language?: string,
): boolean {
  if (targets.length === 0 || !NON_ASCII.test(rawTitle)) return false;
  const text = unifyForms(rawTitle);
  const remaining = new Set(targets);
  for (const match of text.matchAll(UNICODE_DASH_PREFIX)) {
    const start = match.index + 1;
    for (const target of remaining) {
      const snippet = takeBoundedSnippet(text, start, target, true);
      if (snippet !== undefined && snippetStartsWith(snippet, target, language)) {
        remaining.delete(target);
      }
    }
    if (remaining.size === 0) return true;
  }
  return false;
}

/** The groups without repeats, inside each and among them. */
function distinct(groups: readonly string[][]): string[][] {
  const kept = new Map(
    groups.map((group) => {
      const alternatives = [...new Set(group)];
      return [alternatives.join('\n'), alternatives];
    }),
  );
  return [...kept.values()];
}

/** Joins expressions as a balanced tree, which keeps FTS5's expression depth logarithmic. */
function balanced(parts: readonly string[], operator: 'AND' | 'OR'): string {
  const [first] = parts;
  if (parts.length === 1 && first !== undefined) return first;
  const middle = parts.length >> 1;
  return `(${balanced(parts.slice(0, middle), operator)} ${operator} ${balanced(parts.slice(middle), operator)})`;
}

/** A value as an FTS5 string, which the tokenizer reads as text whatever it holds. */
export function fts5String(value: string): string {
  return `"${value.replaceAll('"', ' ')}"`;
}

/** Alternatives as one FTS5 expression. */
export function fts5Any(parts: readonly string[]): string {
  return balanced(parts, 'OR');
}

/** Requirements as one FTS5 expression. */
export function fts5All(parts: readonly string[]): string {
  return balanced(parts, 'AND');
}

/**
 * The query as an FTS5 expression over some columns, or `undefined` for the half a query
 * lacks. Every term is a quoted string, so nothing the caller typed is read as syntax.
 */
export function toFts5(
  { groups, excluded }: QueryTerms,
  columns: string,
): { exclude?: string; require?: string } {
  const scoped = (expression: string) => `({${columns}} : ${expression})`;
  return {
    ...(groups.length > 0 && {
      require: scoped(`(${fts5All(groups.map((group) => fts5Any(group.map(fts5String))))})`),
    }),
    ...(excluded.length > 0 && { exclude: scoped(`(${fts5Any(excluded.map(fts5String))})`) }),
  };
}

/** Whether a folded term, or a phrase of them, occurs in a field. */
export const holds = ({ text, joined, alternate }: SearchFieldText, term: string) =>
  text.includes(` ${term} `) ||
  !!joined?.text.includes(` ${term} `) ||
  !!alternate?.text.includes(` ${term} `);

/** Expand after parsing, so grammar, titles and the caller’s term budget stay literal. */
export function expandedTerms(query: ParsedQuery): ParsedQuery {
  if (!query.alternatives && !query.excludedAlternatives) return query;
  return {
    ...query,
    groups: query.expandedGroups ?? query.groups,
    excluded: query.excluded.flatMap((term) => [
      term,
      ...(query.excludedAlternatives?.get(term) ?? []),
    ]),
  };
}

/** A dotted word can match a joined publisher spelling, never two ordinary words. */
export function withJoinedTerms(query: ParsedQuery): ParsedQuery {
  const { joined } = query;
  if (!joined) return query;
  const spelling = (term: string) => joined.get(term) ?? term;
  return {
    ...query,
    groups: query.groups.map((group) => group.map(spelling)),
    ...(query.expandedGroups && {
      expandedGroups: query.expandedGroups.map((group) => group.map(spelling)),
    }),
    excluded: query.excluded.map(spelling),
  };
}

/**
 * Whether a record matches. Different terms may match in different fields, a phrase
 * matches inside one field, and an excluded term counts in any field.
 */
export function matchesText(
  { groups, excluded }: QueryTerms,
  fields: readonly SearchFieldText[],
): boolean {
  const present = (term: string) => fields.some((field) => holds(field, term));
  return groups.every((group) => group.some(present)) && !excluded.some(present);
}

/** Where the earliest of these folded terms begins in the original text. */
export function firstTerm(field: SearchText, terms: readonly string[]): number | undefined {
  const { text } = field;
  const found = terms.map((term) => text.indexOf(` ${term} `)).filter((at) => at !== -1);
  const at = found.length > 0 ? field.offsetOf(tokensBefore(text, Math.min(...found))) : undefined;
  const earliest = Math.min(
    at ?? Infinity,
    field.joined ? (firstTerm(field.joined, terms) ?? Infinity) : Infinity,
    field.alternate ? (firstTerm(field.alternate, terms) ?? Infinity) : Infinity,
  );
  return earliest === Infinity ? undefined : earliest;
}
