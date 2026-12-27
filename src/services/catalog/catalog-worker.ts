/**
 * @fileoverview The worker thread that owns a connection to the catalog store. Each request
 * names the store it is for, so one worker serves every generation and a missing file is
 * the caller's to act on.
 * @module services/catalog/catalog-worker
 */

import { existsSync } from 'node:fs';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { type Checkpoint, serveWorker } from '@/services/worker-client.js';
import {
  CatalogQueries,
  type FacetPage,
  type RelatedShows,
  type ShowLookup,
} from './catalog-queries.js';
import type { FacetKind } from './schema.js';
import type { ShowReference } from './show-reference.js';
import type { SearchRequest, SearchResult } from './show-search.js';
import { openSqlite, type SqliteDatabase, sqliteResultCode } from './sqlite.js';
import { type BuildStatus, readBuildStatus } from './store-files.js';
import type { PageRequest } from './store-reader.js';

/** What each operation takes and answers. */
export interface CatalogOperations {
  facets: { request: PageRequest & { kind: FacetKind }; result: FacetPage };
  lookup: {
    request: { references: readonly ShowReference[]; otherOffset: number };
    result: ShowLookup[];
  };
  related: {
    request: PageRequest & { references: readonly ShowReference[] };
    result: RelatedShows;
  };
  /** `explainUntil` is a Unix time in milliseconds, past which an empty result goes unexplained. */
  search: { request: SearchRequest & { explainUntil: number }; result: SearchResult };
}

/** A request for the worker. Only the build's state can be asked for without a store. */
export type CatalogWorkerRequest =
  | { dataDir: string; operation: 'build_status' }
  | {
      [Operation in keyof CatalogOperations]: {
        operation: Operation;
        request: CatalogOperations[Operation]['request'];
        store: string;
      };
    }[keyof CatalogOperations];

/** `data` of the failure when the named store is gone, because a newer one has replaced it. */
export interface StoreMissing {
  reason: 'store_missing';
}

const CACHE_KIB = 64 * 1024;

const CHECK_THE_STORE =
  'Run "npx -y @cyanheads/podcast-index-mcp-server mirror verify" on the machine that runs this server, setting the same PODCAST_INDEX_DATA_DIR if the server has one, or for a container "docker exec <container> bun dist/index.js mirror verify". It says whether the catalog is damaged and how to build it again.';

let open: { db: SqliteDatabase; path: string; queries: CatalogQueries } | undefined;

function close(): void {
  open?.db.close();
  open = undefined;
}

function openStore(path: string): CatalogQueries {
  if (open?.path === path) return open.queries;
  close();
  const db = openSqlite(path, { readonly: true });
  db.exec(
    `PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; PRAGMA cache_size = -${CACHE_KIB}; PRAGMA temp_store = MEMORY`,
  );
  open = { db, path, queries: new CatalogQueries(db) };
  return open.queries;
}

function answer(
  message: CatalogWorkerRequest,
  checkpoint: Checkpoint,
): BuildStatus | CatalogOperations[keyof CatalogOperations]['result'] {
  if (message.operation === 'build_status') return readBuildStatus(message.dataDir);
  try {
    return query(openStore(message.store), message, checkpoint);
  } catch (error) {
    if (sqliteResultCode(error) === undefined) throw error;
    close();
    /** Every statement here is fixed, so one that fails on a store that is there finds it damaged. */
    if (existsSync(message.store)) {
      throw serviceUnavailable(
        'The podcast catalog on this server cannot be read. Its file may be damaged.',
        { reason: 'catalog_not_ready', recovery: { hint: CHECK_THE_STORE } },
        { cause: error },
      );
    }
    /**
     * A store can be deleted before it is opened, and on macOS also while it is: the system
     * SQLite that Bun uses there fails every read of a deleted file, open or not.
     */
    throw serviceUnavailable(
      'The catalog store has been replaced.',
      { reason: 'store_missing' } satisfies StoreMissing,
      { cause: error },
    );
  }
}

function query(
  queries: CatalogQueries,
  message: Extract<CatalogWorkerRequest, { store: string }>,
  checkpoint: Checkpoint,
): CatalogOperations[keyof CatalogOperations]['result'] {
  switch (message.operation) {
    case 'search': {
      const { explainUntil, ...request } = message.request;
      return queries.search(request, {
        checkpoint,
        hasTimeToExplain: () => Date.now() < explainUntil,
      });
    }
    case 'lookup':
      return queries.lookup(message.request.references, message.request.otherOffset);
    case 'related':
      return queries.related(message.request.references, message.request, checkpoint);
    case 'facets':
      return queries.facets(message.request.kind, message.request);
  }
}

serveWorker({
  handle: (payload, checkpoint) => answer(payload as CatalogWorkerRequest, checkpoint),
  close,
});
