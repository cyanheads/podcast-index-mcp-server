/**
 * @fileoverview A small FTS5 table with the catalog's own tokenizer, to hold the in-memory
 * matcher to what SQLite does.
 * @module tests/helpers/search-index
 */

import { CREATE_TABLES, searchableName } from '@/services/catalog/schema.js';
import { openSqlite } from '@/services/catalog/sqlite.js';
import { nameSpellings, normalizeText } from '@/services/text/normalize.js';
import { type ParsedQuery, toFts5 } from '@/services/text/query-parser.js';

const tokenizer = /tokenize="[^"]+"/.exec(CREATE_TABLES)?.[0];
if (!tokenizer) throw new Error('The catalog schema names no tokenizer.');

/** A name as the in-memory matcher takes it: a field for each spelling the catalog holds. */
export const nameFields = (name: string, language?: string) =>
  nameSpellings(name, language).map((spelling) => ({ text: ` ${spelling} ` }));

export interface SearchIndex {
  close(): void;
  /** Whether SQLite finds a text with these fields for the query. */
  matches(query: ParsedQuery, fields: readonly [string, string]): boolean;
  /** Whether SQLite finds a title or a person's name for the query, held as the catalog holds it. */
  matchesName(query: ParsedQuery, name: string, language?: string): boolean;
  /** The tokens SQLite stores for a text, in order. */
  tokensOf(text: string): string[];
}

export function openSearchIndex(): SearchIndex {
  const db = openSqlite(':memory:', { readonly: false });
  db.exec(`CREATE VIRTUAL TABLE doc USING fts5(a, b, ${tokenizer});
    CREATE VIRTUAL TABLE token USING fts5vocab(doc, instance)`);
  const clear = db.prepare('DELETE FROM doc');
  const insert = db.prepare('INSERT INTO doc(rowid, a, b) VALUES (1, ?, ?)');
  const search = db.prepare('SELECT count(*) AS found FROM doc WHERE doc MATCH ?');
  const tokens = db.prepare('SELECT term FROM token ORDER BY offset');
  const store = (a: string, b: string) => {
    clear.run();
    insert.run(a, b);
  };
  const finds = (expression: string | undefined) =>
    expression !== undefined && search.get<{ found: number }>(expression)?.found === 1;
  const isFound = (query: ParsedQuery) => {
    const { exclude, require } = toFts5(query, 'a b');
    return (require === undefined || finds(require)) && !finds(exclude);
  };
  return {
    close: () => db.close(),
    matches(query, [a, b]) {
      store(normalizeText(a), normalizeText(b));
      return isFound(query);
    },
    matchesName(query, name, language) {
      store(searchableName(name, language), '');
      return isFound(query);
    },
    tokensOf(text) {
      store(normalizeText(text), '');
      return tokens.all<{ term: string }>().map(({ term }) => term);
    },
  };
}
