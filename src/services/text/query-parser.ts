/**
 * @fileoverview The query syntax every searching tool shares (words, `"phrases"`, `OR`,
 * `-word`), and its two back ends: an FTS5 expression for the catalog, and an in-memory
 * match for episodes and transcripts.
 * @module services/text/query-parser
 */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import {
  type FoldedText,
  foldKey,
  isSearchable,
  titleKey,
  tokensBefore,
  unifyForms,
} from './normalize.js';

const MAX_TERMS = 32;
const MAX_CHARACTERS = 1_000;

/** A quoted phrase with its optional minus and closing quote, or a run without spaces or quotes. */
const PIECE = /(-?)"([^"]*)("?)|[^\s"]+/g;

/** A parsed query. Terms are folded: tokens joined by single spaces. */
export interface ParsedQuery {
  /**
   * The query as nothing but words, for a show that has it as its title. Set when a `NOT` was
   * read as a minus, and no term has a minus of its own.
   */
  asTitle?: ParsedQuery & { title: string };
  /** Terms no result may hold. */
  excluded: string[];
  /** Every group must match. The terms inside one group are alternatives. */
  groups: string[][];
  /** Sentences saying where the query was read other than as written. */
  rereadings: string[];
  /** The query as a `titleKey`, to compare with whole titles. Set only for plain words or one phrase. */
  title?: string;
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
const PARENTHESES = /(\b(?:OR|NOT)\s*|-)?\(([^()]+)\)(\s*OR\b)?/g;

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
  const pieces = Array.from(text.matchAll(PIECE), (piece) => ({
    piece,
    term: foldKey(piece[2] ?? piece[0]),
  }));
  const isWord = pieces.map(({ term }) => isSearchable(term));
  const firstWord = isWord.indexOf(true);
  const lastWord = isWord.lastIndexOf(true);

  const groups: string[][] = [];
  const excluded = new Set<string>();
  let joinable = false;
  let pendingOr = false;
  let strayOr = false;
  let readAnd = false;
  let pendingNot = false;
  let readNot = false;
  let openQuote = false;
  let hasOwnMinus = false;
  let phrases = 0;

  for (const [index, { piece, term }] of pieces.entries()) {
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
    if (phrase === undefined && piece[0] === 'NOT' && isBetweenWords && !isAllCapitals(text)) {
      pendingNot = true;
      readNot = true;
      continue;
    }
    if (phrase !== undefined && piece[3] === '') openQuote = true;
    const hasMinus = phrase === undefined ? /^-./.test(piece[0]) : piece[1] === '-';
    if (!isWord[index]) continue;
    const negated = hasMinus || pendingNot;
    pendingNot = false;
    if (hasMinus) hasOwnMinus = true;
    if (phrase !== undefined) phrases++;
    if (negated) {
      if (pendingOr) strayOr = true;
      pendingOr = false;
      joinable = false;
      excluded.add(term);
      continue;
    }
    if (pendingOr) groups.at(-1)?.push(term);
    else groups.push([term]);
    pendingOr = false;
    joinable = true;
  }
  if (pendingOr) strayOr = true;

  const terms = new Set([...groups.flat(), ...excluded]);
  if (terms.size === 0) {
    throw invalidQuery(
      strayOr
        ? 'The query holds only operators and no word to search for. To search for an operator as a word, quote it: "OR".'
        : 'The query holds no letter or digit to search for.',
    );
  }
  if (terms.size > MAX_TERMS) {
    throw invalidQuery(`The query has ${terms.size} distinct terms; the most is ${MAX_TERMS}.`);
  }

  const isPlain =
    excluded.size === 0 &&
    groups.every((group) => group.length === 1) &&
    (phrases === 0 || groups.length === 1);
  const title = titleKey(text);

  return {
    groups: distinct(groups),
    excluded: [...excluded],
    rereadings: [
      ...(strayOr ? ['An OR without a word to match on both sides was ignored.'] : []),
      ...(readAnd
        ? ['AND was read as the space between words, since all words must match anyway.']
        : []),
      ...(readNot
        ? ['NOT was read as a minus on the term after it. To search for the word, quote it: "NOT".']
        : []),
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
    ...(readNot &&
      !hasOwnMinus && {
        asTitle: {
          groups: distinct(title.split(' ').map((word) => [word])),
          excluded: [],
          rereadings: [
            'A show has exactly this title, so NOT was searched for as a word. To leave a word out, put a minus before it.',
          ],
          title,
        },
      }),
  };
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
export const holds = ({ text }: Pick<FoldedText, 'text'>, term: string) =>
  text.includes(` ${term} `);

/**
 * Whether a record matches. Different terms may match in different fields, a phrase
 * matches inside one field, and an excluded term counts in any field.
 */
export function matchesText(
  { groups, excluded }: QueryTerms,
  fields: readonly Pick<FoldedText, 'text'>[],
): boolean {
  const present = (term: string) => fields.some((field) => holds(field, term));
  return groups.every((group) => group.some(present)) && !excluded.some(present);
}

/** Where the earliest of these folded terms begins in the original text. */
export function firstTerm(field: FoldedText, terms: readonly string[]): number | undefined {
  const { text } = field;
  const found = terms.map((term) => text.indexOf(` ${term} `)).filter((at) => at !== -1);
  return found.length > 0 ? field.offsetOf(tokensBefore(text, Math.min(...found))) : undefined;
}
