/**
 * @fileoverview One build of the catalog, from the lock to the new `current.json`. Nothing
 * it does before the last step touches the store in use, so it can fail or be killed
 * anywhere and the server keeps answering from the old one.
 * @module services/catalog/build/catalog-builder
 */

import { rmSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { PublicFetch } from '@/services/public-fetch.js';
import {
  acquireBuildLock,
  type BuildState,
  type BuildStep,
  clearBuildState,
  findReadyStore,
  readBuildState,
  readPointer,
  type StorePointer,
  storePaths,
  writeBuildState,
} from '../store-files.js';
import {
  type DownloadContext,
  discardArchive,
  downloadArchive,
  downloadDailyFile,
  inspectArchive,
  type RemoteArchive,
  resumableBytes,
} from './download.js';
import { finishStore, loadStore, readLookalikes, readRecommendations } from './load.js';
import { checkStore, clearBuildDir, publishStore, removeOtherStores } from './publish.js';
import { readReplacements } from './read-replacements.js';
import { BAD_ARCHIVE, DISK_TOO_SMALL, gigabytes, unpackArchive } from './unpack.js';

/** The most a build has on disk at once, during the load, for each byte of the archive. */
const DISK_PER_ARCHIVE_BYTE = 6.8;

/** Fewer shows than this is a broken upload. The catalog held 4.8 million in December 2026. */
const DEFAULT_MINIMUM_SHOWS = 1_000_000;

export interface CatalogBuilderOptions {
  dataDir: string;
  fetch: PublicFetch;
  /** The fewest shows a new store may hold. */
  minimumShows?: number;
  now?: () => number;
  /** Called with one line at a time for a person to read. */
  report?: (line: string) => void;
}

export type BuildOutcome =
  | { outcome: 'built'; pointer: StorePointer }
  /** The live store already holds the newest snapshot, so nothing was downloaded. */
  | { outcome: 'current'; pointer: StorePointer }
  /** Another process is building. */
  | { outcome: 'busy'; state?: BuildState };

export class CatalogBuilder {
  readonly #dataDir: string;
  readonly #download: DownloadContext;
  readonly #minimumShows: number;
  readonly #now: () => number;
  readonly #report: (line: string) => void;

  constructor({
    dataDir,
    fetch,
    minimumShows = DEFAULT_MINIMUM_SHOWS,
    now = Date.now,
    report = () => {},
  }: CatalogBuilderOptions) {
    this.#dataDir = dataDir;
    this.#minimumShows = minimumShows;
    this.#now = now;
    this.#report = report;
    this.#download = { buildDir: storePaths(dataDir).buildDir, fetch, report };
  }

  /**
   * Builds and publishes the newest snapshot. Blocks its thread for minutes at a time, so it
   * belongs in a process of its own, with `SQLITE_TMPDIR` set to the `build/` directory.
   * @throws what stopped the build, after clearing `build/` and recording the reason there.
   */
  async build(): Promise<BuildOutcome> {
    const lock = acquireBuildLock(this.#dataDir);
    if (!lock) {
      const state = readBuildState(this.#dataDir);
      return { outcome: 'busy', ...(state && { state }) };
    }
    const startedAt = new Date(this.#now()).toISOString();
    let step: BuildStep = 'checking';
    const enter = (next: BuildStep, line: string) => {
      step = next;
      writeBuildState(this.#dataDir, { step, started_at: startedAt });
      this.#report(line);
    };
    try {
      const result = await this.#run(enter);
      clearBuildState(this.#dataDir);
      return result;
    } catch (error) {
      clearBuildDir(this.#dataDir);
      if (error instanceof McpError && error.data?.reason === BAD_ARCHIVE) {
        await discardArchive(this.#download.buildDir);
      }
      const message = error instanceof Error ? error.message : String(error);
      writeBuildState(this.#dataDir, { step, started_at: startedAt, error: message });
      throw error;
    } finally {
      lock.release();
    }
  }

  async #run(enter: (step: BuildStep, line: string) => void): Promise<BuildOutcome> {
    const { buildDir } = this.#download;
    const sourcePath = join(buildDir, 'source.db');
    const storePath = join(buildDir, 'store.sqlite');

    enter('checking', 'Checking for a new snapshot.');
    const previous = readPointer(this.#dataDir);
    clearBuildDir(this.#dataDir);
    removeOtherStores(this.#dataDir, previous?.file);
    const available = await inspectArchive(this.#download);
    const ready = findReadyStore(this.#dataDir);
    if (ready?.pointer.snapshot_date === available.snapshotDate) {
      return { outcome: 'current', pointer: ready.pointer };
    }
    this.#requireDisk(available);

    /** The small files come first: if one is unusable, the archive was not downloaded for nothing. */
    enter('downloading', `Downloading the ${available.snapshotDate} snapshot.`);
    const recommendations = await readRecommendations(
      await downloadDailyFile(this.#download, 'recommendations.json'),
    );
    const lookalikes = await readLookalikes(
      await downloadDailyFile(this.#download, 'lookalike_feeds_all.csv'),
      this.#report,
    );
    const replacements = await readReplacements(
      await downloadDailyFile(this.#download, 'podcastindex_dead_feeds.csv'),
    );
    const { path: archivePath, remote } = await downloadArchive(this.#download, available);

    enter('unpacking', 'Unpacking the archive.');
    await unpackArchive(archivePath, sourcePath);
    await discardArchive(buildDir);

    enter('loading', 'Loading the shows.');
    const { sourceRows } = loadStore({
      sourcePath,
      storePath,
      recommendations,
      replacements,
      lookalikes,
      snapshotDate: remote.snapshotDate,
      report: this.#report,
    });
    rmSync(sourcePath);

    enter('indexing', 'Building the indexes.');
    finishStore(storePath, this.#report);

    enter('verifying', 'Checking the new store.');
    const shows = checkStore(storePath, {
      sourceRows,
      minimumShows: this.#minimumShows,
      previousShows: previous?.shows,
    });

    enter('publishing', 'Putting the new store in place.');
    const pointer = publishStore(this.#dataDir, storePath, {
      shows,
      snapshotDate: remote.snapshotDate,
      builtAt: new Date(this.#now()),
    });
    clearBuildDir(this.#dataDir);
    return { outcome: 'built', pointer };
  }

  /** @throws {McpError} naming the shortfall when the build could not finish on this disk. */
  #requireDisk(archive: RemoteArchive): void {
    const { bavail, bsize } = statfsSync(this.#dataDir);
    const free = bavail * bsize;
    const needed =
      archive.sizeBytes * DISK_PER_ARCHIVE_BYTE - resumableBytes(this.#download.buildDir, archive);
    if (free >= needed) return;
    throw serviceUnavailable(
      `Building the catalog needs ${gigabytes(needed)} of free disk in ${this.#dataDir}, which has ${gigabytes(free)}. Free ${gigabytes(needed - free)} more, or set PODCAST_INDEX_DATA_DIR to a directory on a larger disk.`,
      { reason: DISK_TOO_SMALL },
    );
  }
}
