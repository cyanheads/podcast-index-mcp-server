/**
 * @fileoverview Catalog builds as processes of their own, from compiled code, under Bun and
 * under Node: killed at every step, blocked in one statement, and compared with each other.
 * A build is stopped at a known line or on a named pipe, never after a wait.
 * @module tests/integration/catalog-build.int.test
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createFetchMock } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type BuildOutcome, CatalogBuilder } from '@/services/catalog/build/catalog-builder.js';
import { publishStore } from '@/services/catalog/build/publish.js';
import { openSqlite } from '@/services/catalog/sqlite.js';
import {
  acquireBuildLock,
  findReadyStore,
  type ReadyStore,
  readBuildStatus,
  storePaths,
} from '@/services/catalog/store-files.js';
import { createPublicFetch } from '@/services/public-fetch.js';
import {
  CatalogHost,
  packShows,
  type ServedHost,
  serveCatalogHost,
} from '../helpers/catalog-host.js';
import {
  compileServer,
  fixture,
  type RuntimeName,
  startProcess,
  type TestProcess,
} from '../helpers/compiled-server.js';
import { buildStore } from '../helpers/small-store.js';
import { writeEndlessSource } from '../helpers/source-catalog.js';
import { temporaryDirectory } from '../helpers/temporary-directory.js';

const workshop = temporaryDirectory(afterAll);
const oldStore = join(workshop, 'old.sqlite');
let dist: string;
let archive: Buffer;
let endless: Buffer;
beforeAll(async () => {
  await buildStore(oldStore);
  archive = await packShows(workshop);
  endless = await packShows(workshop, writeEndlessSource);
  dist = await compileServer(workshop);
});

const http = createFetchMock();
let host: CatalogHost;
let served: ServedHost;
let home: string;
let dataDir: string;
let before: ReadyStore;

beforeEach(async () => {
  host = new CatalogHost({
    archive,
    etag: '"v2"',
    lastModified: 'Sat, 26 Dec 2026 23:30:21 GMT',
  });
  served = await serveCatalogHost(host);
  http.route({ match: () => true, respond: (request) => host.respond(request) });
  home = temporaryDirectory();
  dataDir = join(home, 'data');
  mkdirSync(dataDir);
  // The store in use while a build runs.
  const path = join(dataDir, 'old.sqlite');
  copyFileSync(oldStore, path);
  const pointer = publishStore(dataDir, path, {
    builtAt: new Date('2026-12-20T06:00:00.000Z'),
    shows: 200,
    snapshotDate: '2026-12-19',
  });
  before = { path: join(dataDir, pointer.file), pointer };
});
afterEach(async () => {
  http.restore();
  http.reset();
  await served.close();
});

/** Starts a build in its own process, which stops for good at the line `halt` names. */
function startBuild(runtime: RuntimeName, halt?: string): TestProcess {
  return startProcess(
    runtime,
    [fixture('run-build.ts'), dist, dataDir, served.origin, ...(halt === undefined ? [] : [halt])],
    { env: { SQLITE_TMPDIR: storePaths(dataDir).buildDir }, home },
  );
}

const outcomeOf = async (build: TestProcess): Promise<BuildOutcome> =>
  JSON.parse((await build.printed('RESULT ')).slice('RESULT '.length));

/** The build after a killed one, run here. */
async function buildAgain(): Promise<BuildOutcome> {
  http.install();
  return await new CatalogBuilder({
    dataDir,
    fetch: createPublicFetch({ rejectPrivateIPs: false }),
    minimumShows: 100,
  }).build();
}

const stores = () =>
  readdirSync(dataDir)
    .filter((name) => name.startsWith('catalog-'))
    .sort();
const inBuildDir = () =>
  readdirSync(storePaths(dataDir).buildDir)
    .filter((name) => !name.startsWith('lock.sqlite'))
    .sort();

/** Shows the live store answers with, through its text index. */
function showsServed(): number | undefined {
  const db = openSqlite(findReadyStore(dataDir)?.path ?? '', { readonly: true });
  try {
    return db
      .prepare(`SELECT count(*) AS n FROM search WHERE search MATCH 'tags : "xall"'`)
      .get<{ n: number }>()?.n;
  } finally {
    db.close();
  }
}

/** After a kill: the old store serves, and the state says at which step the build died. */
function expectOldStoreServing(step: string): void {
  expect(findReadyStore(dataDir)).toEqual(before);
  expect(showsServed()).toBe(200);
  expect(readBuildStatus(dataDir)).toEqual({
    build: 'failed',
    state: { step, started_at: expect.any(String) },
  });
}

/** After the next build: its snapshot is live, and nothing else is left. */
async function expectNextBuildToCleanUp(): Promise<void> {
  const result = await buildAgain();
  expect(result).toMatchObject({ outcome: 'built', pointer: { snapshot_date: '2026-12-26' } });
  expect(stores()).toEqual([findReadyStore(dataDir)?.pointer.file]);
  expect(stores()).not.toContain(before.pointer.file);
  expect(showsServed()).toBe(200);
  expect(inBuildDir()).toEqual([]);
  expect(readBuildStatus(dataDir)).toEqual({ build: 'none' });
  expect(readdirSync(dataDir)).toHaveLength(3);
}

const DAILY = ['lookalike_feeds_all.csv', 'recommendations.json'];
const ARCHIVE = ['archive.json', 'archive.tgz'];

describe.each(['bun', 'node'] as const)('a build under %s', (runtime) => {
  it.each([
    ['checking', 'Checking for a new snapshot', []],
    ['downloading', 'Downloading recommendations.json', []],
    ['unpacking', 'Unpacking the archive', [...ARCHIVE, ...DAILY]],
    ['loading', 'Loading the shows', [...DAILY, 'source.db']],
    ['loading', 'Sorting 200 shows', [...DAILY, 'source.db', 'store.sqlite']],
    ['indexing', 'Building the indexes', [...DAILY, 'store.sqlite']],
    ['indexing', 'Building the lookup indexes', [...DAILY, 'store.sqlite']],
    ['verifying', 'Checking the new store', [...DAILY, 'store.sqlite']],
    ['publishing', 'Putting the new store', [...DAILY, 'store.sqlite']],
  ])('killed while %s, at "%s", changes nothing the server reads', async (step, halt, left) => {
    const build = startBuild(runtime, halt);
    await build.printed(halt);
    expect(readBuildStatus(dataDir)).toMatchObject({ build: 'running', state: { step } });
    build.kill('SIGKILL');
    expect(await build.ended).toEqual({ code: null, signal: 'SIGKILL' });

    expectOldStoreServing(step);
    // Bun keeps a journal beside the store it is writing.
    expect(inBuildDir().filter((name) => name !== 'store.sqlite-journal')).toEqual(
      [...left, 'state.json'].sort(),
    );
    const downloaded = left.includes('archive.tgz');
    await expectNextBuildToCleanUp();
    expect(host.downloads).toHaveLength(
      downloaded || step === 'checking' || halt.startsWith('Downloading') ? 1 : 2,
    );
  });

  it('killed half way through the archive resumes it', async () => {
    host.answers.push('held');
    const build = startBuild(runtime);
    const half = Math.ceil(archive.length / 10) * 5;
    const partial = join(storePaths(dataDir).buildDir, 'archive.tgz');
    await build.until(() => statSync(partial, { throwIfNoEntry: false })?.size === half);
    build.kill('SIGKILL');
    await build.ended;

    expectOldStoreServing('downloading');
    expect(inBuildDir()).toEqual([...ARCHIVE, ...DAILY, 'state.json'].sort());
    await expectNextBuildToCleanUp();
    expect(host.downloads).toEqual(['all', `bytes=${half}-`]);
  });

  it('killed between putting its store in place and pointing at it leaves an orphan', async () => {
    // The pointer is written under this name first, and opening a pipe waits for a reader.
    const pipe = join(dataDir, 'current.json.tmp');
    execFileSync('mkfifo', [pipe]);
    const build = startBuild(runtime);
    await build.until(() => stores().length === 2);
    expect(findReadyStore(dataDir)).toEqual(before);
    build.kill('SIGKILL');
    await build.ended;
    rmSync(pipe);

    expectOldStoreServing('publishing');
    expect(stores()).toHaveLength(2);
    await expectNextBuildToCleanUp();
  });

  it('blocked in one long statement keeps a second one out, until it is killed', async () => {
    host.upload = { ...host.upload, archive: endless };
    const first = startBuild(runtime);
    await first.printed('Loading the shows');
    await first.until(() => existsSync(join(storePaths(dataDir).buildDir, 'store.sqlite')));

    const second = startBuild(runtime);
    await expect(outcomeOf(second)).resolves.toEqual({
      outcome: 'busy',
      state: { step: 'loading', started_at: expect.any(String) },
    });
    expect(await second.ended).toEqual({ code: 0, signal: null });
    expect(first.isRunning).toBe(true);
    expect(first.lines.at(-1)).toBe('Loading the shows.');
    expect(readBuildStatus(dataDir)).toMatchObject({ build: 'running' });
    expect(inBuildDir()).toContain('source.db');

    first.kill('SIGKILL');
    await first.ended;
    expectOldStoreServing('loading');
    host.upload = { ...host.upload, archive, etag: '"v3"' };
    const third = startBuild(runtime);
    await expect(outcomeOf(third)).resolves.toMatchObject({ outcome: 'built' });
    expect(findReadyStore(dataDir)?.pointer.snapshot_date).toBe('2026-12-26');
  });

  it('takes the lock in spite of someone who is only asking whether it is held', async () => {
    acquireBuildLock(dataDir)?.release();
    const { lock } = storePaths(dataDir);
    const reader = startProcess(runtime, [fixture('lock-reader.ts'), lock], { home });
    await reader.printed('reading');
    const watcher = startProcess(runtime, [fixture('lock-reader.ts'), lock, String(reader.pid)], {
      home,
    });
    await watcher.printed('watching');
    // The reader is stopped only once this is waiting for it.
    const held = acquireBuildLock(dataDir);
    expect(held).toBeDefined();
    held?.release();
    expect(await reader.ended).toEqual({ code: null, signal: 'SIGKILL' });
    expect(await watcher.ended).toEqual({ code: 0, signal: null });
  });

  it('has a driver that behaves as the other one does', async () => {
    const child = startProcess(runtime, [fixture('sqlite-driver.ts'), dist, home], { home });
    const seen = JSON.parse(await child.printed('{'));
    expect(seen).toEqual({
      bun: runtime === 'bun',
      // Bun refuses to go without a journal. Node must not: it would keep one of the whole store.
      journal: runtime === 'bun' ? expect.any(String) : 'off',
      missingRow: true,
      row: { a: 1, b: null },
      blob: [0, 255],
      largest: 9_007_199_254_740_991,
      constraint: 19,
      readonly: 8,
      missingFile: 14,
      openBefore: 1,
      openAfter: 0,
      busy: 5,
      notADatabase: 26,
    });
  });
});

it('Bun and Node build the same store from the same archive', async () => {
  const [fromBun, fromNode] = await Promise.all(
    (['bun', 'node'] as const).map(async (runtime) => {
      const directory = join(home, runtime);
      const build = startProcess(
        runtime,
        [fixture('run-build.ts'), dist, directory, served.origin],
        { home },
      );
      expect(await outcomeOf(build)).toMatchObject({ outcome: 'built', pointer: { shows: 200 } });
      const db = openSqlite(findReadyStore(directory)?.path ?? '', { readonly: true });
      try {
        const tables = ['show', 'facts', 'rank_group', 'url_key', 'recommendation', 'lookalike'];
        const rows = [...tables, 'facet', 'meta'].map((table) => [
          table,
          db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all(),
        ]);
        db.exec("CREATE VIRTUAL TABLE temp.word USING fts5vocab('main', 'search', 'instance')");
        const words = db
          .prepare('SELECT term, doc, col, offset FROM temp.word ORDER BY term, doc, col, offset')
          .all();
        return { rows: Object.fromEntries(rows), words };
      } finally {
        db.close();
      }
    }),
  );
  expect(fromNode?.rows.show).toHaveLength(200);
  expect(fromNode?.words.length).toBeGreaterThan(1_000);
  expect(fromNode).toEqual(fromBun);
});
