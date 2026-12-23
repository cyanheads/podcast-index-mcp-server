/**
 * @fileoverview The catalog as the tools use it, over its real worker threads: no store yet, one
 * being built, one replaced while the server runs, callers that give up, and workers that die.
 * Workers are held through shared memory and time passes by hand, so nothing waits on a clock.
 * @module tests/integration/catalog-service.int.test
 */

import {
  existsSync,
  fstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { CatalogService } from '@/services/catalog/catalog-service.js';
import { SCHEMA_VERSION } from '@/services/catalog/schema.js';
import type { ShowReference } from '@/services/catalog/show-reference.js';
import { openSqlite } from '@/services/catalog/sqlite.js';
import {
  acquireBuildLock,
  type BuildState,
  storePaths,
  writeBuildState,
  writePointer,
} from '@/services/catalog/store-files.js';
import { CatalogModel } from '../helpers/catalog-model.js';
import { catalogWorkers } from '../helpers/catalog-workers.js';
import { fakeDeadlines } from '../helpers/deadlines.js';
import { rejectionOf } from '../helpers/failures.js';
import { searchRequest } from '../helpers/open-catalog.js';
import { installStore } from '../helpers/small-store.js';
import { SOURCE_SHOWS } from '../helpers/source-catalog.js';
import { temporaryDirectory } from '../helpers/temporary-directory.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/catalog-workers.js')).withCatalogWorkers(await original()),
);

const patient = new AbortController().signal;
const page = { limit: 5, offset: 0 };
const feed = (feedId: number): ShowReference => ({ feedId, kind: 'feed_id' });

let dataDir: string;
let now: number;
beforeEach(() => {
  dataDir = temporaryDirectory();
  now = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  catalogWorkers.reset();
});

/** A service whose freshness clock is `now`. */
function start(): CatalogService {
  const service = new CatalogService({ dataDir, now: () => now });
  onTestFinished(() => service.close());
  return service;
}

/** Runs SQL on a finished store, as only a fault or a stranger would. */
function changeStore(path: string, sql: string): void {
  const db = openSqlite(path, { readonly: false });
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

const install = (options: Parameters<typeof installStore>[1] = {}) =>
  installStore(dataDir, { shows: SOURCE_SHOWS, ...options });

/** A newer snapshot, with one show less so that its answers differ. */
const replaceStore = () => install({ shows: SOURCE_SHOWS.slice(1), snapshotDate: '2026-12-26' });

/** Each kind of query, answered from the store. */
const queries: [name: string, ask: (service: CatalogService) => Promise<unknown>][] = [
  ['a search', (service) => service.search(searchRequest(), patient)],
  ['a lookup', (service) => service.lookup([feed(201)], patient)],
  ['connections', (service) => service.related([feed(501)], page, patient)],
  ['a value list', (service) => service.facets('category', page, patient)],
];

const notReady = {
  code: JsonRpcErrorCode.ServiceUnavailable,
  data: { reason: 'catalog_not_ready' },
};

describe('a store', () => {
  it('answers every kind of query, with the date of its snapshot', async () => {
    await install();
    const service = start();
    const model = new CatalogModel({ shows: SOURCE_SHOWS });
    const snapshotDate = '2026-12-19';
    const request = searchRequest({ query: 'hive', limit: 5, offset: 3, sort: 'newest_episode' });
    const terms = { all: [['hive']], title: 'hive' };
    const expected = model.search({ sort: 'newest_episode', terms });
    await expect(service.search(request, patient)).resolves.toEqual({
      result: {
        total: expected.length,
        shows: expected.slice(3, 8).map((id) => model.row(id).show),
      },
      snapshotDate,
    });
    await expect(service.lookup([feed(201), feed(7_999_999)], patient)).resolves.toEqual({
      result: [{ found: true, matched_by: 'feed_id', show: model.row(201).show }, { found: false }],
      snapshotDate,
    });
    await expect(service.related([feed(501)], page, patient)).resolves.toMatchObject({
      result: {
        also_recommended: model.alsoRecommended([501]),
        inputs: [{ recommending_shows: { total: 5, shows: model.recommendedBy(501) } }],
      },
      snapshotDate,
    });
    await expect(service.facets('language', page, patient)).resolves.toEqual({
      result: {
        total: model.facets('language').length,
        rows: model.facets('language').slice(0, 5),
      },
      snapshotDate,
    });
  });

  it('reports a filter value it does not know as the caller’s error', async () => {
    await install();
    const error = await rejectionOf(start().search(searchRequest({ languages: ['tlh'] }), patient));
    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { field: 'languages', reason: 'unknown_filter_value', value: 'tlh' },
    });
  });

  it('is read by two workers at once, and a third query waits for either', async () => {
    await install();
    const service = start();
    catalogWorkers.hold('request');
    const answers = queries.slice(0, 3).map(([, ask]) => ask(service));
    await catalogWorkers.held(2);
    expect(catalogWorkers.threads).toHaveLength(2);
    catalogWorkers.release();
    await expect(Promise.all(answers)).resolves.toHaveLength(3);
    expect(catalogWorkers.threads).toHaveLength(2);
  });

  it('explains an empty search only in the first five seconds of the call', async () => {
    await install();
    const service = start();
    const request = searchRequest({ query: 'hive nosuchword' });
    const called = Date.now();
    const calling = vi.spyOn(Date, 'now');
    calling.mockReturnValue(called + 3_600_000);
    const explained = await service.search(request, patient);
    expect(explained.result.no_match?.words).toEqual([
      { word: 'hive', matches: expect.any(Number) },
      { word: 'nosuchword', matches: 0 },
    ]);
    calling.mockReturnValue(called - 5_000);
    const { result } = await service.search(request, patient);
    expect(result).toEqual({ shows: [], total: 0 });
  });
});

describe('without a store', () => {
  it.each(queries)('%s fails, once a worker has looked for a build', async (_name, ask) => {
    const error = await rejectionOf(ask(start()));
    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject(notReady);
    expect(catalogWorkers.threads).toHaveLength(1);
  });

  it('there is still a status, and the first build to finish is seen at once', async () => {
    const service = start();
    await expect(service.status(patient)).resolves.toEqual({ build: { build: 'none' } });
    await rejectionOf(service.lookup([feed(201)], patient));
    const { pointer } = await install();
    await expect(service.lookup([feed(201)], patient)).resolves.toMatchObject({
      snapshotDate: '2026-12-19',
      result: [{ found: true }],
    });
    await expect(service.status(patient)).resolves.toEqual({
      build: { build: 'none' },
      store: pointer,
    });
  });

  const absent = '00000000.sqlite';
  it.each([
    ['holds no show', { shows: 0 }],
    ['is not there', { file: `catalog-2026-12-19-${absent}` }],
    ['is of another version and not there', { file: `catalog-2026-12-19-${absent}`, schema: 1 }],
  ])('counts one that %s', async (_name, change) => {
    const { pointer } = await install();
    writePointer(dataDir, { ...pointer, ...change });
    const service = start();
    expect(await rejectionOf(service.lookup([feed(201)], patient))).toMatchObject({
      ...notReady,
      message: 'No complete podcast catalog is available on this server yet.',
    });
    await expect(service.status(patient)).resolves.toEqual({ build: { build: 'none' } });
  });

  it.each([
    ['an older', SCHEMA_VERSION - 1],
    ['a newer', SCHEMA_VERSION + 1],
  ])('says of one built for %s version that it has to be built again', async (_name, schema) => {
    const { pointer } = await install();
    const otherVersion = { ...pointer, schema };
    writePointer(dataDir, otherVersion);
    const service = start();
    const error = await rejectionOf(service.lookup([feed(201)], patient));
    expect(error).toMatchObject({
      ...notReady,
      message:
        'The podcast catalog on this server was built for another version of it and has to be built again.',
    });
    expect(error).not.toHaveProperty('data.recovery');
    await expect(service.status(patient)).resolves.toEqual({
      build: { build: 'none' },
      otherVersion,
    });
    // A build that runs or stopped says more. One that finishes is seen at once.
    const lock = acquireBuildLock(dataDir);
    writeBuildState(dataDir, { step: 'loading', started_at: '2026-12-22T06:00:00.000Z' });
    const running = await rejectionOf(service.lookup([feed(201)], patient));
    expect(running).toMatchObject({ ...notReady, message: /still being built/ });
    lock?.release();
    const failed = await rejectionOf(service.lookup([feed(201)], patient));
    expect(failed).toMatchObject({ ...notReady, message: /last build stopped at the step/ });
    await install();
    await expect(service.lookup([feed(201)], patient)).resolves.toMatchObject({
      result: [{ found: true }],
    });
  });
});

describe('a build', () => {
  const state: BuildState = { step: 'loading', started_at: '2026-12-22T06:00:00.000Z' };

  /** Holds the build lock, as a build does until it ends. */
  function startBuild(): () => void {
    const lock = acquireBuildLock(dataDir);
    if (!lock) throw new Error('The build lock is held already.');
    let held = true;
    const end = () => {
      if (held) lock.release();
      held = false;
    };
    onTestFinished(end);
    writeBuildState(dataDir, state);
    return end;
  }

  it('that runs before there is a store is reported, and searches still fail', async () => {
    const end = startBuild();
    const service = start();
    await expect(service.status(patient)).resolves.toEqual({ build: { build: 'running', state } });
    expect(await rejectionOf(service.search(searchRequest(), patient))).toMatchObject(notReady);
    end();
    await expect(service.status(patient)).resolves.toEqual({ build: { build: 'failed', state } });
  });

  it('that runs beside a store leaves it answering', async () => {
    const { pointer } = await install();
    startBuild();
    const service = start();
    await expect(service.status(patient)).resolves.toEqual({
      build: { build: 'running', state },
      store: pointer,
    });
    await expect(service.search(searchRequest({ limit: 1 }), patient)).resolves.toMatchObject({
      result: { total: 200 },
    });
  });
});

describe('a newer store', () => {
  /** What tells the two snapshots apart: a count and a date of different ones must never meet. */
  const ask = async (service: CatalogService) => {
    const { result, snapshotDate } = await service.search(searchRequest({ limit: 1 }), patient);
    return { snapshotDate, total: result.total };
  };
  const older = { snapshotDate: '2026-12-19', total: 200 };
  const newer = { snapshotDate: '2026-12-26', total: 199 };

  /** Whether this process still has the file open, whatever became of its name. */
  function isOpen({ dev, ino }: { dev: number; ino: number }): boolean {
    return readdirSync('/dev/fd').some((name) => {
      try {
        const open = fstatSync(Number(name));
        return open.ino === ino && open.dev === dev;
      } catch {
        return false;
      }
    });
  }

  it('is looked for by a query once five seconds have passed since the last look', async () => {
    await install();
    const service = start();
    await expect(ask(service)).resolves.toEqual(older);
    rmSync(storePaths(dataDir).pointer);
    now = 4_999;
    await expect(ask(service)).resolves.toEqual(older);
    now = 5_000;
    expect(await rejectionOf(ask(service))).toMatchObject(notReady);
  });

  it('is moved to while the server runs, and the old file is let go', async () => {
    const { path } = await install();
    const file = statSync(path);
    const service = start();
    await expect(ask(service)).resolves.toEqual(older);
    expect(isOpen(file)).toBe(true);
    await replaceStore();
    expect(existsSync(path)).toBe(false);

    // A worker may go on reading its open file, where the system allows it.
    expect([older, newer]).toContainEqual(await ask(service));
    now = 5_000;
    await expect(ask(service)).resolves.toEqual(newer);
    while (isOpen(file)) await new Promise((resolve) => setImmediate(resolve));
  });

  it('answers a query whose own store was deleted before a worker opened it', async () => {
    await install();
    const service = start();
    // The status reads the pointer, and opens no store.
    await service.status(patient);
    await replaceStore();
    const deadlines = fakeDeadlines();
    await expect(ask(service)).resolves.toEqual(newer);
    expect(deadlines.map(({ ms }) => ms)).toEqual([10_000]);
  });

  it('is found by a server nobody calls, which lets the old file go', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { path } = await install();
    const file = statSync(path);
    const service = start();
    await ask(service);
    await replaceStore();
    vi.advanceTimersByTime(59_999);
    expect(isOpen(file)).toBe(true);
    vi.advanceTimersByTime(1);
    while (isOpen(file)) await new Promise((resolve) => setImmediate(resolve));
    await expect(ask(service)).resolves.toEqual(newer);
  });

  it('that never comes leaves queries failing as they do without one', async () => {
    const { path } = await install();
    const service = start();
    await service.status(patient);
    rmSync(path);
    expect(await rejectionOf(ask(service))).toMatchObject(notReady);
    await install();
    await expect(ask(service)).resolves.toEqual(older);
  });

  it('whose pointer cannot be read is an error of the next query, not of the server', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await install();
    const service = start();
    await ask(service);
    const { pointer } = storePaths(dataDir);
    rmSync(pointer);
    mkdirSync(pointer);
    expect(() => vi.advanceTimersByTime(60_000)).not.toThrow();
    expect(await rejectionOf(ask(service))).toMatchObject({ code: 'EISDIR' });
  });

  it.each<[name: string, damage: (path: string) => void]>([
    [
      'holds no database',
      (path) => writeFileSync(path, 'no database, but long enough to have a header'.repeat(20)),
    ],
    ['lacks its tables', (path) => changeStore(path, 'DROP TABLE show')],
    [
      'reads more than its own tables',
      (path) =>
        changeStore(
          path,
          `ALTER TABLE show RENAME TO show_rows;
           CREATE VIEW show AS SELECT show_rows.* FROM show_rows, pragma_database_list`,
        ),
    ],
  ])('that %s is not ready, and says how to check it', async (_name, damage) => {
    const { path } = await install();
    damage(path);
    const service = start();
    for (let call = 0; call < 2; call++) {
      const error = await rejectionOf(service.lookup([feed(201)], patient));
      expect(error).toBeInstanceOf(McpError);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          reason: 'catalog_not_ready',
          recovery: { hint: expect.stringContaining('mirror verify') },
        },
        message: 'The podcast catalog on this server cannot be read. Its file may be damaged.',
      });
    }
    await replaceStore();
    await expect(ask(start())).resolves.toEqual(newer);
  });
});

describe('a caller that cancels', () => {
  const reason = new Error('The user pressed Escape.');

  it('gets its own reason back, and its search goes no further', async () => {
    await install();
    const service = start();
    const caller = new AbortController();
    // Two searches that find nothing, each held before the first count that would explain it.
    catalogWorkers.hold('clock');
    const request = searchRequest({ query: 'hive nosuchword', languages: ['en'], minEpisodes: 2 });
    const searches = [1, 2].map(() => rejectionOf(service.search(request, caller.signal)));
    await catalogWorkers.held(2);
    caller.abort(reason);
    for (const error of await Promise.all(searches)) expect(error).toBe(reason);

    // Both workers are free again, and neither came to its next count.
    catalogWorkers.release();
    await Promise.all([1, 2].map(() => service.facets('category', page, patient)));
    expect(catalogWorkers.clockReadings).toBe(2);
    expect(catalogWorkers.threads).toHaveLength(2);
  });

  it('before the call starts nothing', async () => {
    await install();
    const service = start();
    const error = await rejectionOf(service.lookup([feed(201)], AbortSignal.abort(reason)));
    expect(error).toBe(reason);
    expect(catalogWorkers.threads).toHaveLength(0);
  });
});

describe('the time limit of a call', () => {
  /** `says` tells a query that ran too long from one that only waited. */
  const timedOut = (says: RegExp) => ({
    code: JsonRpcErrorCode.Timeout,
    data: { reason: 'search_timed_out' },
    message: expect.stringMatching(says),
  });

  it.each([
    ...queries,
    ['the status', (service: CatalogService) => service.status(patient)] as const,
  ])('is ten seconds for %s, and the next call is answered', async (_name, ask) => {
    await install();
    const service = start();
    const deadlines = fakeDeadlines();
    catalogWorkers.hold('request');
    const slow = rejectionOf(ask(service));
    await catalogWorkers.held(1);
    expect(deadlines.map(({ ms }) => ms)).toEqual([10_000]);
    deadlines[0]?.pass();
    const error = await slow;
    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject(timedOut(/did not finish/));
    catalogWorkers.release();
    await expect(service.facets('category', page, patient)).resolves.toBeDefined();
  });

  it('covers the wait for a worker, and says so', async () => {
    await install();
    const service = start();
    const deadlines = fakeDeadlines();
    catalogWorkers.hold('request');
    const running = [1, 2].map(() => service.facets('category', page, patient));
    await catalogWorkers.held(2);
    const waiting = rejectionOf(service.search(searchRequest(), patient));
    const behind = service.lookup([feed(201)], patient);
    deadlines[2]?.pass();
    expect(await waiting).toMatchObject(timedOut(/busy.*never ran/));
    catalogWorkers.release();
    await expect(Promise.all([...running, behind])).resolves.toHaveLength(3);
    expect(catalogWorkers.threads).toHaveLength(2);
  });
});

describe('a worker that dies', () => {
  it('fails the query it was running, and no other', async () => {
    await install();
    const service = start();
    catalogWorkers.hold('request');
    const first = rejectionOf(service.facets('category', page, patient));
    await catalogWorkers.held(1);
    const others = [
      service.lookup([feed(201)], patient),
      service.search(searchRequest({ limit: 1 }), patient),
    ];
    await catalogWorkers.held(2);
    await catalogWorkers.threads[0]?.terminate();
    expect(await first).toMatchObject({ message: 'The worker exited early.' });
    catalogWorkers.release();
    await expect(Promise.all(others)).resolves.toHaveLength(2);
    await expect(service.facets('category', page, patient)).resolves.toBeDefined();
  });
});

describe('closing', () => {
  it('ends what is running, refuses what comes after, and leaves no timer', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await install();
    const service = start();
    catalogWorkers.hold('request');
    const running = rejectionOf(service.facets('category', page, patient));
    await catalogWorkers.held(1);
    expect(vi.getTimerCount()).toBe(1);
    await service.close();
    expect(await running).toMatchObject({ message: 'The server is shutting down.' });
    await expect(service.facets('category', page, patient)).rejects.toThrow('closed');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('the shared service', () => {
  it('has to be started before a tool can use it', async () => {
    vi.resetModules();
    const { getCatalogService, initCatalogService } = await import(
      '@/services/catalog/catalog-service.js'
    );
    expect(() => getCatalogService()).toThrow('used before setup() started it');
    initCatalogService({ dataDir });
    const service = getCatalogService();
    onTestFinished(() => service.close());
    await expect(service.lookup([feed(1)], patient)).rejects.toMatchObject(notReady);
    expect(getCatalogService()).toBe(service);
  });
});
