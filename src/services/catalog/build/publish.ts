/**
 * @fileoverview The end of a build: check the finished store, put it in place, point
 * `current.json` at it, and remove what no longer serves anyone.
 * @module services/catalog/build/publish
 */

import { randomUUID } from 'node:crypto';
import { readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { internalError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { foldKey } from '@/services/text/normalize.js';
import { fts5String } from '@/services/text/query-parser.js';
import { ALL_TAG, SCHEMA_VERSION } from '../schema.js';
import { openSqlite } from '../sqlite.js';
import { STORE_FILE, type StorePointer, storePaths, writePointer } from '../store-files.js';
import { RESUMABLE_FILES } from './download.js';

/** A snapshot this much smaller than the one before it is taken for a broken upload. */
const SMALLEST_SHARE_OF_PREVIOUS = 0.8;

/** What a finished store has to match before it may go live. */
export interface StoreExpectations {
  minimumShows: number;
  /** Shows in the store that is live now, when there is one. */
  previousShows?: number | undefined;
  sourceRows: number;
}

/**
 * Reads the store back the way the server will.
 * @returns How many shows it holds.
 * @throws {McpError} when it is not fit to replace the live one.
 */
export function checkStore(
  storePath: string,
  { minimumShows, previousShows = 0, sourceRows }: StoreExpectations,
): number {
  const store = openSqlite(storePath, { readonly: true });
  try {
    const count = (sql: string, ...params: string[]) =>
      store.prepare(sql).get<{ n: number }>(...params)?.n ?? 0;
    const shows = count('SELECT count(*) AS n FROM show');
    const indexed = count(
      'SELECT count(*) AS n FROM search WHERE search MATCH ?',
      `tags : ${fts5String(ALL_TAG)}`,
    );
    if (shows !== sourceRows || indexed !== sourceRows) {
      throw internalError(
        `The new store holds ${shows} shows and ${indexed} index entries for ${sourceRows} source rows.`,
        { reason: 'store_incomplete' },
      );
    }
    const smallest = Math.max(minimumShows, Math.ceil(previousShows * SMALLEST_SHARE_OF_PREVIOUS));
    if (shows < smallest) {
      throw serviceUnavailable(
        `The downloaded catalog holds only ${shows} shows, and at least ${smallest} were expected, so the upload is probably incomplete. The catalog in use was kept. Try again later.`,
        { reason: 'source_too_small' },
      );
    }
    const sample = store
      .prepare('SELECT pos, title FROM show WHERE title_hash IS NOT NULL ORDER BY pos LIMIT 1')
      .get<{ pos: number; title: string }>();
    if (sample) {
      const found = store
        .prepare('SELECT rowid FROM search WHERE search MATCH ? AND rowid = ?')
        .get(`title : ${fts5String(foldKey(sample.title))}`, sample.pos);
      if (!found) {
        throw internalError('The new store does not find its first show by title.', {
          reason: 'store_incomplete',
        });
      }
    }
    return shows;
  } finally {
    store.close();
  }
}

/**
 * Removes everything in `build/` except the lock, the build state and a download that can
 * be resumed.
 */
export function clearBuildDir(dataDir: string): void {
  const { buildDir, lock, state } = storePaths(dataDir);
  const kept = [basename(state), ...RESUMABLE_FILES];
  for (const name of readdirSync(buildDir)) {
    if (kept.includes(name) || name.startsWith(basename(lock))) continue;
    rmSync(join(buildDir, name), { force: true, recursive: true });
  }
}

/** Windows refuses to remove a file another process has open. */
const IN_USE = new Set(['EBUSY', 'EPERM', 'EACCES']);

/** Removes every store but the one named, leaving a file that is in use to the next build. */
export function removeOtherStores(dataDir: string, liveFile: string | undefined): void {
  for (const name of readdirSync(dataDir)) {
    if (!STORE_FILE.test(name) || name === liveFile) continue;
    try {
      rmSync(join(dataDir, name), { force: true });
    } catch (error) {
      if (!IN_USE.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
}

/** Moves a checked store out of `build/`, makes it live, and removes the ones before it. */
export function publishStore(
  dataDir: string,
  storePath: string,
  store: { builtAt: Date; shows: number; snapshotDate: string },
): StorePointer {
  const file = `catalog-${store.snapshotDate}-${randomUUID().slice(0, 8)}.sqlite`;
  renameSync(storePath, join(dataDir, file));
  const pointer: StorePointer = {
    schema: SCHEMA_VERSION,
    file,
    snapshot_date: store.snapshotDate,
    shows: store.shows,
    built_at: store.builtAt.toISOString(),
  };
  writePointer(dataDir, pointer);
  removeOtherStores(dataDir, file);
  return pointer;
}
