/**
 * @fileoverview The query syntax every searching tool shares (words, `"phrases"`, `OR`,
 * `-word`), and its two back ends: an FTS5 expression for the catalog, and an in-memory
 * match for episodes and transcripts.
 * @module services/text/query-parser
 */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { type FoldedText, foldKey, isSearchable, unifyForms } from './normalize.js';

const MAX_TERMS = 32;
const MAX_CHARACTERS = 1_000;

/** A quoted phrase with its optional minus and closing quote, or a run without spaces or quotes. */
const PIECE = /(-?)"([^"]*)("?)|[^\s"]+/g;

/** A parsed query. Terms are folded: tokens joined by single spaces. */
export interface ParsedQuery {
  /** Terms no result may hold. */
  excluded: string[];
  /** Every group must match. The terms inside one group are alternatives. */
  groups: string[][];
  /** Sentences saying where the query was read other than as written. */
  rereadings: string[];
  /** The folded query, to compare with whole titles. Set only for plain words or one phrase. */
  title?: string;
}

type QueryTerms = Pick<ParsedQuery, 'excluded' | 'groups'>;

const invalidQuery = (message: string) => validationError(message, { reason: 'invalid_query' });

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
  const pieces = [...text.matchAll(PIECE)];

  const groups: string[][] = [];
  const excluded = new Set<string>();
  let joinable = false;
  let pendingOr = false;
  let strayOr = false;
  let readAnd = false;
  let openQuote = false;
  let phrases = 0;

  for (const [index, piece] of pieces.entries()) {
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
    if (phrase !== undefined && piece[3] === '') openQuote = true;
    const negated = phrase === undefined ? /^-./.test(piece[0]) : piece[1] === '-';
    const term = foldKey(phrase ?? piece[0]);
    if (!isSearchable(term)) continue;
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

  const distinctGroups = new Map(
    groups.map((group) => {
      const alternatives = [...new Set(group)];
      return [alternatives.join('\n'), alternatives];
    }),
  );
  const plain =
    excluded.size === 0 &&
    groups.every((group) => group.length === 1) &&
    (phrases === 0 || groups.length === 1);

  return {
    groups: [...distinctGroups.values()],
    excluded: [...excluded],
    rereadings: [
      ...(strayOr ? ['An OR without a word to match on both sides was ignored.'] : []),
      ...(readAnd
        ? ['AND was read as the space between words, since all words must match anyway.']
        : []),
      ...(openQuote ? ['The unclosed quote was read as running to the end of the query.'] : []),
    ],
    ...(plain && { title: foldKey(text) }),
  };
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
export const holds = (field: FoldedText, term: string) => field.text.includes(` ${term} `);

/**
 * Whether a record matches. Different terms may match in different fields, a phrase
 * matches inside one field, and an excluded term counts in any field.
 */
export function matchesText(
  { groups, excluded }: QueryTerms,
  fields: readonly FoldedText[],
): boolean {
  const present = (term: string) => fields.some((field) => holds(field, term));
  return groups.every((group) => group.some(present)) && !excluded.some(present);
}

/** Where a folded term first occurs, as an offset into the original text. */
export function findTerm(field: FoldedText, term: string): number | undefined {
  const at = field.text.indexOf(` ${term} `);
  if (at === -1) return;
  let token = 0;
  for (let i = field.text.indexOf(' '); i < at; i = field.text.indexOf(' ', i + 1)) token++;
  return field.offsets[token];
}

/** Where the earliest of these terms begins in the original text. */
export function firstTerm(field: FoldedText, terms: readonly string[]): number | undefined {
  const offsets = terms
    .filter((term) => holds(field, term))
    .map((term) => findTerm(field, term) ?? 0);
  return offsets.length > 0 ? Math.min(...offsets) : undefined;
}
