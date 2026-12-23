/**
 * @fileoverview One open catalog store: its prepared statements, and the show records that
 * every kind of question is answered with.
 * @module services/catalog/store-reader
 */

import {
  present,
  RELATED_COLUMNS,
  type RelatedRow,
  SHOW_COLUMNS,
  type Show,
  type ShowRow,
  toShow,
} from './show-record.js';
import type { SqliteDatabase, SqliteStatement, SqliteValue } from './sqlite.js';

/** A page of a list. */
export interface PageRequest {
  limit: number;
  offset: number;
}

export class StoreReader {
  readonly #db: SqliteDatabase;
  /** Bounded by the shapes of query this directory can write. */
  readonly #statements = new Map<string, SqliteStatement>();

  constructor(db: SqliteDatabase) {
    this.#db = db;
  }

  all<Row>(sql: string, ...params: SqliteValue[]): Row[] {
    return this.#prepare(sql).all<Row>(...params);
  }

  /** The row of a query that always has one. */
  get<Row>(sql: string, ...params: SqliteValue[]): Row {
    const row = this.#prepare(sql).get<Row>(...params);
    if (row === undefined) throw new Error(`The catalog store has no row for: ${sql}`);
    return row;
  }

  /** Whole records, in the order of the positions given. */
  shows(positions: readonly number[]): Show[] {
    const rows = this.all<ShowRow>(
      `SELECT ${SHOW_COLUMNS} FROM json_each(?) j CROSS JOIN show s ON s.pos = j.value CROSS JOIN facts f ON f.pos = s.pos ORDER BY j.key`,
      JSON.stringify(positions),
    );
    const copies = this.#originals(rows.map((row) => row.feed_id));
    return rows.map((row) => toShow(row, copies.get(row.feed_id)));
  }

  /** Short records by position. */
  related(positions: readonly number[]): Map<number, RelatedRow> {
    return new Map(
      this.all<RelatedRow>(
        `SELECT ${RELATED_COLUMNS} FROM json_each(?) j CROSS JOIN show s ON s.pos = j.value CROSS JOIN facts f ON f.pos = s.pos`,
        JSON.stringify(positions),
      ).map((row) => [row.pos, row]),
    );
  }

  #prepare(sql: string): SqliteStatement {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.#db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  /** For each feed labeled a copy, the original of its most confident pair that names one. */
  #originals(feedIds: readonly number[]): Map<number, NonNullable<Show['copy_of']>> {
    const originals = new Map<number, NonNullable<Show['copy_of']>>();
    for (const row of this.all<{
      confidence: number;
      copy: number;
      feed_id: number;
      title: string | null;
    }>(
      `SELECT l.b AS copy, l.confidence, s.feed_id, s.title FROM json_each(?) j CROSS JOIN lookalike l ON l.b = j.value CROSS JOIN show s ON s.feed_id = l.a WHERE l.label = 'copy' AND l.a_is_original = 1 ORDER BY l.confidence DESC, s.pos`,
      JSON.stringify(feedIds),
    )) {
      if (originals.has(row.copy)) continue;
      originals.set(row.copy, {
        feed_id: row.feed_id,
        ...present({ title: row.title }),
        confidence: row.confidence,
      });
    }
    return originals;
  }
}
