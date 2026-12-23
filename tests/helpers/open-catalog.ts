/**
 * @fileoverview A small catalog store opened for queries on this thread, next to the model of
 * what it has to answer.
 * @module tests/helpers/open-catalog
 */

import { join } from 'node:path';
import { CatalogQueries } from '@/services/catalog/catalog-queries.js';
import type {
  SearchControls,
  SearchRequest,
  SearchResult,
} from '@/services/catalog/show-search.js';
import { openSqlite, type SqliteDatabase } from '@/services/catalog/sqlite.js';
import { parseQuery } from '@/services/text/query-parser.js';
import { CatalogModel, type ModelSources } from './catalog-model.js';
import { buildStore } from './small-store.js';
import { SOURCE_SHOWS } from './source-catalog.js';
import { temporaryDirectory } from './temporary-directory.js';

/** A search as a test writes it: the query as text, and only what differs from a bare search. */
export type SearchOptions = Partial<Omit<SearchRequest, 'query'>> & { query?: string | undefined };

/** The largest page a caller can ask for, and no filter. */
export function searchRequest({ query, ...options }: SearchOptions = {}): SearchRequest {
  return {
    categories: [],
    excludeCategories: [],
    excludeExplicit: false,
    languages: [],
    limit: 750,
    offset: 0,
    searchIn: 'all',
    sort: 'best',
    ...options,
    ...(query !== undefined && { query: parseQuery(query) }),
  };
}

/** Nobody cancels, and there is time for everything. */
export const PATIENT: SearchControls = { checkpoint: () => {}, hasTimeToExplain: () => true };

export interface OpenCatalog {
  db: SqliteDatabase;
  model: CatalogModel;
  queries: CatalogQueries;
  search(options?: SearchOptions): SearchResult;
  /** The feed IDs a search finds, in order. */
  searchIds(options?: SearchOptions): number[];
}

/** Builds a store and opens it. It lasts until `cleanUp` runs what it is given: pass `afterAll` outside a test. */
export async function openCatalog(
  cleanUp: (remove: () => void) => void,
  sources: ModelSources = { shows: SOURCE_SHOWS },
): Promise<OpenCatalog> {
  const path = join(temporaryDirectory(cleanUp), 'store.sqlite');
  await buildStore(path, sources);
  const db = openSqlite(path, { readonly: true });
  cleanUp(() => db.close());
  const queries = new CatalogQueries(db);
  const search = (options?: SearchOptions) => queries.search(searchRequest(options), PATIENT);
  return {
    db,
    model: new CatalogModel(sources),
    queries,
    search,
    searchIds: (options) => search(options).shows.map((show) => show.feed_id),
  };
}
