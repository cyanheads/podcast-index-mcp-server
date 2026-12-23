/**
 * @fileoverview The files under the data directory that say which store is live and what a
 * build is doing. The build writes them. The server and the `mirror` commands read them, so
 * several processes can follow one build with nothing but the file system between them.
 * @module services/catalog/store-files
 */

import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { SCHEMA_VERSION } from './schema.js';
import { openSqlite, SQLITE_BUSY, type SqliteDatabase, sqliteResultCode } from './sqlite.js';

/** Name of a store generation. `current.json` may name nothing else. */
export const STORE_FILE = /^catalog-[\w-]+\.sqlite$/;

/** How long a build waits for the lock: long enough for another process's momentary {@link isBuildRunning} check. */
const LOCK_WAIT_MS = 2_000;

/** Paths under one data directory. */
export function storePaths(dataDir: string) {
  const buildDir = join(dataDir, 'build');
  return {
    buildDir,
    lock: join(buildDir, 'lock.sqlite'),
    pointer: join(dataDir, 'current.json'),
    state: join(buildDir, 'state.json'),
  };
}

const StorePointerSchema = z.object({
  schema: z.number().int(),
  file: z.string().regex(STORE_FILE),
  snapshot_date: z.iso.date(),
  shows: z.number().int().nonnegative(),
  built_at: z.iso.datetime(),
});

/** `current.json`: the one file that makes a store live. */
export type StorePointer = z.infer<typeof StorePointerSchema>;

/** A store the server can open. */
export interface ReadyStore {
  /** Absolute path of the SQLite file. */
  path: string;
  pointer: StorePointer;
}

/** The file's parsed content, or `undefined` when it is missing or does not hold what it should. */
export function readJsonFile<Schema extends z.ZodType>(
  path: string,
  schema: Schema,
): z.infer<Schema> | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  return schema.safeParse(value).data;
}

/** Replaces a JSON file whole, so a reader sees the old content or the new and never a part. */
export function writeJsonFile(path: string, value: unknown): void {
  const temporary = `${path}.tmp`;
  const file = openSync(temporary, 'w');
  try {
    writeFileSync(file, `${JSON.stringify(value)}\n`);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(temporary, path);
}

/** What `current.json` says, whichever schema version it names. */
export function readPointer(dataDir: string): StorePointer | undefined {
  return readJsonFile(storePaths(dataDir).pointer, StorePointerSchema);
}

/** Makes a store live. Its file must already be in place. */
export function writePointer(dataDir: string, pointer: StorePointer): void {
  writeJsonFile(storePaths(dataDir).pointer, pointer);
}

/** The store `current.json` names, of any version, when it holds shows and its file is there. */
function findStore(dataDir: string): ReadyStore | undefined {
  const pointer = readPointer(dataDir);
  if (!pointer || pointer.shows === 0) return;
  const path = join(dataDir, pointer.file);
  return existsSync(path) ? { path, pointer } : undefined;
}

/** The live store, or `undefined` when there is none this version can read. */
export function findReadyStore(dataDir: string): ReadyStore | undefined {
  const store = findStore(dataDir);
  return store?.pointer.schema === SCHEMA_VERSION ? store : undefined;
}

/**
 * What `current.json` says of a store that is there but was built for an older or a newer version of
 * the server, as after an upgrade. It cannot be opened, and is not the same as having none.
 */
export function findOtherVersionStore(dataDir: string): StorePointer | undefined {
  const pointer = findStore(dataDir)?.pointer;
  return pointer?.schema === SCHEMA_VERSION ? undefined : pointer;
}

/** The steps of a build, in order. */
export const BUILD_STEPS = [
  'checking',
  'downloading',
  'unpacking',
  'loading',
  'indexing',
  'verifying',
  'publishing',
] as const;
export type BuildStep = (typeof BUILD_STEPS)[number];

const BuildStateSchema = z.object({
  step: z.enum(BUILD_STEPS),
  /** When the build started, not the step. */
  started_at: z.iso.datetime(),
  /** Why the build stopped. Absent when it was killed. */
  error: z.string().optional(),
});

/** `build/state.json`: how far the last build got. Removed when it succeeds. */
export type BuildState = z.infer<typeof BuildStateSchema>;

export function readBuildState(dataDir: string): BuildState | undefined {
  return readJsonFile(storePaths(dataDir).state, BuildStateSchema);
}

export function writeBuildState(dataDir: string, state: BuildState): void {
  writeJsonFile(storePaths(dataDir).state, state);
}

export function clearBuildState(dataDir: string): void {
  rmSync(storePaths(dataDir).state, { force: true });
}

/** The build lock while it is held. */
export interface BuildLock {
  release(): void;
}

/**
 * Takes the build lock, creating `build/` when needed: an exclusive transaction on an empty
 * database. The operating system drops it when the process ends, however it ends, so a lock
 * is never stale.
 * @returns `undefined` when another process holds it.
 * @throws the file system's error when either directory cannot be created or written.
 */
export function acquireBuildLock(dataDir: string): BuildLock | undefined {
  const { buildDir, lock } = storePaths(dataDir);
  mkdirSync(buildDir, { recursive: true });
  /** A store is renamed into the data directory at the very end, so find out now whether it can be. */
  for (const directory of [dataDir, buildDir]) accessSync(directory, constants.W_OK);
  const db = openSqlite(lock, { readonly: false });
  try {
    db.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`);
    db.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    db.close();
    if (sqliteResultCode(error) === SQLITE_BUSY) return;
    throw error;
  }
  return { release: () => db.close() };
}

/** Whether a build holds the lock now. Opens SQLite, so the server asks from a worker. */
export function isBuildRunning(dataDir: string): boolean {
  const { lock } = storePaths(dataDir);
  if (!existsSync(lock)) return false;
  let db: SqliteDatabase | undefined;
  try {
    db = openSqlite(lock, { readonly: true });
    db.exec('PRAGMA busy_timeout = 0');
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    return false;
  } catch (error) {
    if (sqliteResultCode(error) === SQLITE_BUSY) return true;
    throw error;
  } finally {
    db?.close();
  }
}

/** What to tell someone who asks about the catalog's build. */
export type BuildStatus =
  | { build: 'none' }
  | { build: 'running'; state?: BuildState }
  | { build: 'failed'; state: BuildState };

/**
 * A state file nobody holds the lock for was left by a build that failed or was killed.
 * Opens SQLite, like {@link isBuildRunning}.
 */
export function readBuildStatus(dataDir: string): BuildStatus {
  const running = isBuildRunning(dataDir);
  const state = readBuildState(dataDir);
  if (running) return { build: 'running', ...(state && { state }) };
  return state ? { build: 'failed', state } : { build: 'none' };
}
