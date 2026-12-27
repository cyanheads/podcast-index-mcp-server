/**
 * @fileoverview A search's matching set as SQL: the constraints a search places on a show, and
 * the `FROM … WHERE` that applies them to the text index, the `facts` table, or both.
 * @module services/catalog/match-set
 */

import { fts5All, fts5Any, fts5String } from '@/services/text/query-parser.js';
import type { AdditionalHits } from './catalan-search.js';
import { ALL_TAG } from './schema.js';
import type { SqliteValue } from './sqlite.js';

/** One requirement a search places on a show. The zero-hit report drops them one at a time. */
export interface Constraint {
  /** Matches of verified alternate spellings outside the literal query. */
  additional?: AdditionalHits;
  /** FTS5 expression no show may match. */
  exclude?: string;
  /** The input it came from, or an excluded word as `-word`. */
  filter: string;
  /** FTS5 expression every show must match. */
  require?: string;
  /** Condition on `facts f`, for what the index does not hold. */
  where?: { sql: string; value: number | string };
}

/** The matching set as SQL: what to select from, and under which conditions. */
export interface MatchSet {
  /** Whether the text index drives the query, or a scan of `facts`. */
  indexed: boolean;
  joined: boolean;
  params: SqliteValue[];
  pos: 'f.pos' | 'search.rowid';
  where: string;
}

/** Part of a matching set, by position. */
export interface Range {
  except?: readonly number[];
  from?: number;
  to?: number;
}

/** The rows of a JSON array bound as one parameter. */
export const LISTED = 'SELECT value FROM json_each(?)';

/**
 * Node binds every number as a REAL, and FTS5 ignores a row ID bound that is not an
 * INTEGER: the range would still be applied, but only after walking every match.
 */
const INTEGER_PARAM = 'CAST(? AS INTEGER)';

/** An expression confined to the `tags` column. */
export const tagged = (expression: string) => `({tags} : ${expression})`;

/** The shows that satisfy every constraint, optionally with `facts` at hand to sort by. */
export function matchSet(constraints: readonly Constraint[], needsFacts = false): MatchSet {
  const required = constraints.flatMap(({ require, additional }) =>
    additional ? [] : (require ?? []),
  );
  const excluded = constraints.flatMap(({ exclude }) => exclude ?? []);
  const conditions = constraints.flatMap(({ where }) => where ?? []);
  const extra = constraints.find((c) => c.additional);
  if (excluded.length > 0 && required.length === 0) required.push(tagged(fts5String(ALL_TAG)));
  const indexed = required.length > 0;
  const pos = indexed ? 'search.rowid' : 'f.pos';
  const union =
    extra?.additional && extra.require
      ? {
          sql: `${pos} IN (SELECT rowid FROM search WHERE search MATCH ? UNION ALL ${LISTED})`,
          params: [extra.require, JSON.stringify(extra.additional.positions)],
        }
      : undefined;
  const match = excluded.length
    ? `(${fts5All(required)}) NOT (${fts5Any(excluded)})`
    : indexed && fts5All(required);
  return {
    indexed,
    joined: needsFacts || conditions.length > 0,
    pos,
    where: [
      ...(match ? ['search MATCH ?'] : []),
      ...(union ? [union.sql] : []),
      ...conditions.map(({ sql }) => sql),
    ].join(' AND '),
    params: [
      ...(match ? [match] : []),
      ...(union?.params ?? []),
      ...conditions.map(({ value }) => value),
    ],
  };
}

/** `FROM … WHERE …` for a range of a set. `CROSS JOIN` keeps the index outside, in row ID order. */
export function fromWhere(set: MatchSet, { from, to, except = [] }: Range = {}) {
  const source = set.indexed
    ? `search${set.joined ? ' CROSS JOIN facts f ON f.pos = search.rowid' : ''}`
    : 'facts f';
  const conditions = [
    ...(set.where ? [set.where] : []),
    ...(from === undefined ? [] : [`${set.pos} >= ${INTEGER_PARAM}`]),
    ...(to === undefined ? [] : [`${set.pos} <= ${INTEGER_PARAM}`]),
    ...(except.length === 0 ? [] : [`${set.pos} NOT IN (${LISTED})`]),
  ];
  return {
    sql: `FROM ${source}${conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : ''}`,
    params: [
      ...set.params,
      ...(from === undefined ? [] : [from]),
      ...(to === undefined ? [] : [to]),
      ...(except.length === 0 ? [] : [JSON.stringify(except)]),
    ],
  };
}
