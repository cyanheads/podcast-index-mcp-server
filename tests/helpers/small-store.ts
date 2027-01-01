/**
 * @fileoverview A live catalog of the made-up shows, written by the build's own code: the same
 * tables, indexes and `current.json` a server finds after `mirror init`.
 * @module tests/helpers/small-store
 */

import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  finishStore,
  loadStore,
  readLookalikes,
  readRecommendations,
} from '@/services/catalog/build/load.js';
import { publishStore } from '@/services/catalog/build/publish.js';
import { readReplacements } from '@/services/catalog/build/read-replacements.js';
import { openSqlite } from '@/services/catalog/sqlite.js';
import { findReadyStore, type ReadyStore, storePaths } from '@/services/catalog/store-files.js';
import {
  lookalikesCsv,
  recommendationsJson,
  SOURCE_SHOWS,
  type SourceLookalike,
  type SourceRecommendation,
  type SourceShow,
  writeSourceDatabase,
} from './source-catalog.js';

export interface SmallStoreOptions {
  builtAt?: Date;
  deadFeeds?: string;
  /** Rows of the lookalike file. */
  lookalikes?: readonly SourceLookalike[];
  recommendations?: readonly SourceRecommendation[];
  shows?: readonly SourceShow[];
  /** `YYYY-MM-DD`. */
  snapshotDate?: string;
}

/** The snapshot a store has unless a test asks for another. */
export const SNAPSHOT_DATE = '2026-12-19';

/**
 * Loads and finishes a store at `storePath`, which nothing points at yet. The source files are
 * written beside it and removed.
 */
export async function buildStore(
  storePath: string,
  {
    lookalikes,
    deadFeeds = '9000000,\n',
    recommendations,
    shows = SOURCE_SHOWS,
    snapshotDate = SNAPSHOT_DATE,
  }: Omit<SmallStoreOptions, 'builtAt'> = {},
): Promise<{ lines: string[]; shows: number; sourceRows: number }> {
  const sourceDir = `${storePath}.source`;
  mkdirSync(sourceDir, { recursive: true });
  try {
    const lines: string[] = [];
    const report = (line: string) => {
      lines.push(line);
    };
    const sourcePath = join(sourceDir, 'source.db');
    writeSourceDatabase(sourcePath, shows);
    const recommendationsPath = join(sourceDir, 'recommendations.json');
    writeFileSync(recommendationsPath, recommendationsJson(recommendations));
    const lookalikesPath = join(sourceDir, 'lookalikes.csv');
    writeFileSync(lookalikesPath, lookalikesCsv(lookalikes));
    const deadPath = join(sourceDir, 'podcastindex_dead_feeds.csv');
    writeFileSync(deadPath, deadFeeds);
    const loaded = loadStore({
      replacements: await readReplacements(deadPath),
      lookalikes: await readLookalikes(lookalikesPath, report),
      recommendations: await readRecommendations(recommendationsPath),
      report,
      snapshotDate,
      sourcePath,
      storePath,
    });
    finishStore(storePath, report);
    return { lines, ...loaded };
  } finally {
    rmSync(sourceDir, { force: true, recursive: true });
  }
}

/** Builds a store and makes it the live one of a data directory, replacing any before it. */
export async function installStore(
  dataDir: string,
  { builtAt = new Date('2026-12-20T06:00:00.000Z'), ...options }: SmallStoreOptions = {},
): Promise<ReadyStore> {
  const storePath = join(dataDir, 'small-store.sqlite');
  const { shows } = await buildStore(storePath, options);
  const pointer = publishStore(dataDir, storePath, {
    builtAt,
    shows,
    snapshotDate: options.snapshotDate ?? SNAPSHOT_DATE,
  });
  return { path: join(dataDir, pointer.file), pointer };
}

/**
 * Makes a copy of a store that {@link buildStore} left at `builtStore` the live one. Building once
 * and copying costs far less than building for each test.
 */
export function installCopy(
  dataDir: string,
  builtStore: string,
  snapshotDate = SNAPSHOT_DATE,
): ReadyStore {
  const path = join(dataDir, 'old.sqlite');
  copyFileSync(builtStore, path);
  const builtAt = new Date('2026-12-20T06:00:00.000Z');
  const pointer = publishStore(dataDir, path, { builtAt, shows: 200, snapshotDate });
  return { path: join(dataDir, pointer.file), pointer };
}

/** Shows the live store answers with, through its text index. Nothing without a live store. */
export function showsServed(dataDir: string): number | undefined {
  const store = findReadyStore(dataDir);
  if (!store) return;
  const db = openSqlite(store.path, { readonly: true });
  try {
    return db
      .prepare(`SELECT count(*) AS n FROM search WHERE search MATCH 'tags : "xall"'`)
      .get<{ n: number }>()?.n;
  } finally {
    db.close();
  }
}

/** What a build has left in its directory, but for the lock. */
export const buildFiles = (dataDir: string): string[] =>
  readdirSync(storePaths(dataDir).buildDir)
    .filter((name) => !name.startsWith('lock.sqlite'))
    .sort();
