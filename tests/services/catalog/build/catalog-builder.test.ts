/**
 * @fileoverview One build from the lock to the new `current.json`, over a fake network: what it
 * publishes, when it has nothing to do, and what a failure at each step leaves behind. The
 * line a build reports at the start of a step is where a test breaks something.
 * @module tests/services/catalog/build/catalog-builder.test
 */

import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statfsSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { createFetchMock } from '@cyanheads/mcp-ts-core/testing';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import {
  CatalogBuilder,
  type CatalogBuilderOptions,
} from '@/services/catalog/build/catalog-builder.js';
import { openSqlite } from '@/services/catalog/sqlite.js';
import {
  acquireBuildLock,
  BUILD_STEPS,
  findReadyStore,
  readBuildState,
  readBuildStatus,
  type StorePointer,
  storePaths,
  writeBuildState,
  writePointer,
} from '@/services/catalog/store-files.js';
import { createPublicFetch } from '@/services/public-fetch.js';
import { CATALOG_ORIGIN, CatalogHost, packShows } from '../../../helpers/catalog-host.js';
import { skipRetryWaits } from '../../../helpers/retry-waits.js';
import { buildFiles, buildStore, installCopy, showsServed } from '../../../helpers/small-store.js';
import {
  lookalikesCsv,
  OWNER_DOMAIN_MARK,
  OWNER_MARK,
  packArchive,
  UNUSABLE_LOOKALIKES,
} from '../../../helpers/source-catalog.js';
import { temporaryDirectory } from '../../../helpers/temporary-directory.js';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, statfsSync: vi.fn(fs.statfsSync) };
});

const NOW = Date.UTC(2026, 11, 27, 6);
const SATURDAY = 'Sat, 26 Dec 2026 23:30:21 GMT';

let archive: Buffer;
const http = createFetchMock();
let host: CatalogHost;
let dataDir: string;
let lines: string[];

const workshop = temporaryDirectory(afterAll);
const oldStore = join(workshop, 'old.sqlite');
beforeAll(async () => {
  archive = await packShows(workshop);
  await buildStore(oldStore);
});

/** Makes a store from an earlier build the live one. */
beforeEach(() => {
  host = new CatalogHost({ archive, etag: '"v2"', lastModified: SATURDAY });
  dataDir = temporaryDirectory();
  lines = [];
  http.route({
    match: ({ url }) => new URL(url).origin === CATALOG_ORIGIN,
    respond: (request) => host.respond(request),
  });
  http.install();
});
afterEach(() => {
  http.restore();
  http.reset();
});

/** Runs a build. `at` is called with each line it reports, before the build goes on. */
function build(
  at: (line: string) => void = () => {},
  options: Partial<CatalogBuilderOptions> = {},
) {
  return new CatalogBuilder({
    dataDir,
    fetch: createPublicFetch({ rejectPrivateIPs: false }),
    minimumShows: 100,
    now: () => NOW,
    report: (line) => {
      lines.push(line);
      at(line);
    },
    ...options,
  }).build();
}

const stores = () => readdirSync(dataDir).filter((name) => name.endsWith('.sqlite'));

describe('a build', () => {
  it('goes through its steps in order and makes the new snapshot live', async () => {
    const steps: unknown[] = [];
    const result = await build(() => {
      const state = readBuildState(dataDir);
      if (state?.step !== steps.at(-1)) steps.push(state?.step);
      expect(state).toEqual({ step: state?.step, started_at: '2026-12-27T06:00:00.000Z' });
      // Nothing is live until the last step is over.
      expect(findReadyStore(dataDir)).toBeUndefined();
    });
    expect(steps).toEqual(BUILD_STEPS);

    const pointer = {
      schema: 4,
      file: expect.stringMatching(/^catalog-2026-12-26-[0-9a-f]{8}\.sqlite$/),
      snapshot_date: '2026-12-26',
      shows: 200,
      built_at: '2026-12-27T06:00:00.000Z',
    };
    expect(result).toEqual({ outcome: 'built', pointer });
    expect(findReadyStore(dataDir)?.pointer).toEqual(pointer);
    expect(showsServed(dataDir)).toBe(200);
    expect(readBuildStatus(dataDir)).toEqual({ build: 'none' });
    expect(buildFiles(dataDir)).toEqual([]);
    expect(readdirSync(dataDir)).toHaveLength(3);
  });

  it('downloads the small files before the archive', async () => {
    await build();
    expect(host.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'HEAD /podcastindex_feeds.db.tgz',
      'GET /recommendations.json',
      'GET /lookalike_feeds_all.csv',
      'GET /podcastindex_dead_feeds.csv',
      'GET /podcastindex_feeds.db.tgz',
    ]);
    expect(lines.filter((line) => !line.startsWith('  '))).toEqual([
      'Checking for a new snapshot.',
      'Downloading the 2026-12-26 snapshot.',
      'Downloading recommendations.json.',
      'Downloading lookalike_feeds_all.csv.',
      'Left out 4 rows of lookalike_feeds_all.csv this version cannot read.',
      'Downloading podcastindex_dead_feeds.csv.',
      'Downloading the archive (0 MB).',
      'Unpacking the archive.',
      'Loading the shows.',
      'Sorting 200 shows. This prints nothing for several minutes.',
      'Building the indexes.',
      'Merging the text index.',
      'Building the lookup indexes.',
      'Checking the new store.',
      'Putting the new store in place.',
    ]);
  });

  it('keeps only retired IDs pointing into the published snapshot', async () => {
    host.files.set(
      '/podcastindex_dead_feeds.csv',
      '56,57\n57,101\n58,65000001\n102,101\n59,60\n60,\n',
    );
    await build();
    const store = findReadyStore(dataDir);
    if (!store) throw new Error('Missing published store');
    const db = openSqlite(store.path, { readonly: true });
    try {
      expect(db.prepare('SELECT retired,target FROM replacement ORDER BY retired').all()).toEqual([
        { retired: 56, target: 101 },
        { retired: 57, target: 101 },
      ]);
    } finally {
      db.close();
    }
  });

  it('replaces the store before it', async () => {
    const before = installCopy(dataDir, oldStore);
    const result = await build((line) => {
      if (!line.startsWith('Putting')) return;
      expect(findReadyStore(dataDir)).toEqual(before);
      expect(showsServed(dataDir)).toBe(200);
    });
    expect(result.outcome).toBe('built');
    expect(stores()).toEqual([findReadyStore(dataDir)?.pointer.file]);
    expect(findReadyStore(dataDir)?.pointer.snapshot_date).toBe('2026-12-26');
  });

  it('is dated by the upload it downloaded, when that is newer than the one it was promised', async () => {
    await build((line) => {
      if (!line.startsWith('Downloading the 2026-12-26')) return;
      host.upload = { archive, etag: '"v3"', lastModified: 'Sat, 02 Jan 2027 23:30:21 GMT' };
    });
    const store = findReadyStore(dataDir);
    expect(store?.pointer.snapshot_date).toBe('2027-01-02');
    const db = openSqlite(store?.path ?? '', { readonly: true });
    expect(db.prepare("SELECT value FROM meta WHERE key = 'snapshot_date'").get()).toEqual({
      value: '2027-01-02',
    });
    db.close();
  });
});

describe('when the live store holds the newest snapshot', () => {
  let live: StorePointer;
  beforeEach(() => {
    live = installCopy(dataDir, oldStore, '2026-12-26').pointer;
  });

  it('a build asks once and leaves everything as it is', async () => {
    await expect(build()).resolves.toEqual({ outcome: 'current', pointer: live });
    expect(host.requests.map(({ method }) => method)).toEqual(['HEAD']);
    expect(stores()).toEqual([live.file]);
    expect(readBuildStatus(dataDir)).toEqual({ build: 'none' });
  });

  it('a build still sweeps up what a killed one left', async () => {
    const { buildDir } = storePaths(dataDir);
    mkdirSync(buildDir);
    for (const name of ['source.db', 'store.sqlite', 'etilqs_x']) {
      writeFileSync(join(buildDir, name), 'left behind');
    }
    writeFileSync(join(dataDir, 'catalog-2026-12-26-0rphan00.sqlite'), 'left behind');
    writeBuildState(dataDir, { step: 'publishing', started_at: '2026-12-26T00:00:00.000Z' });
    await build();
    expect(buildFiles(dataDir)).toEqual([]);
    expect(stores()).toEqual([live.file]);
  });

  it.each([
    ['was written by another version', () => writePointer(dataDir, { ...live, schema: 0 })],
    ['has a damaged pointer', () => writeFileSync(join(dataDir, 'current.json'), '{"half')],
    ['has lost its file', () => writePointer(dataDir, { ...live, file: 'catalog-gone.sqlite' })],
  ])('a build runs all the same if that store %s', async (_name, damage) => {
    damage();
    await expect(build()).resolves.toMatchObject({ outcome: 'built' });
    expect(stores()).toEqual([findReadyStore(dataDir)?.pointer.file]);
    expect(stores()).not.toEqual([live.file]);
    expect(showsServed(dataDir)).toBe(200);
  });
});

describe('while another build holds the lock', () => {
  it('a build does nothing but say which step the other is at', async () => {
    const lock = acquireBuildLock(dataDir);
    onTestFinished(() => lock?.release());
    const state = { step: 'loading', started_at: '2026-12-27T05:00:00.000Z' } as const;
    writeBuildState(dataDir, state);
    writeFileSync(join(storePaths(dataDir).buildDir, 'store.sqlite'), 'the other build’s');
    await expect(build()).resolves.toEqual({ outcome: 'busy', state });
    expect(host.requests).toEqual([]);
    expect(lines).toEqual([]);
    expect(buildFiles(dataDir)).toEqual(['state.json', 'store.sqlite']);
    expect(readBuildStatus(dataDir)).toEqual({ build: 'running', state });
  });
});

describe('a failed build', () => {
  /** Breaks something when the build reports the line that starts like this. */
  const when = (start: string, damage: () => void) => (line: string) => {
    if (line.startsWith(start)) damage();
  };
  const inBuild = (name: string) => join(storePaths(dataDir).buildDir, name);

  const failures: {
    /** What the failure leaves in `build/` beside the lock and the state. */
    left?: string[];
    message: RegExp;
    name: string;
    options?: Partial<CatalogBuilderOptions>;
    reason?: string;
    run: () => ((line: string) => void) | undefined;
    step: (typeof BUILD_STEPS)[number];
  }[] = [
    {
      name: 'the host does not have the archive',
      step: 'checking',
      message: /Status: 404/,
      run: () => {
        host.headFailures.push(404);
        return;
      },
    },
    {
      name: 'a daily file is an error page',
      step: 'downloading',
      reason: 'bad_daily_file',
      message: /^recommendations\.json from Podcast Index is not in the form/,
      run: () => {
        host.files.set('/recommendations.json', '<html>Down for maintenance</html>');
        return;
      },
    },
    {
      name: 'the archive cannot be downloaded',
      step: 'downloading',
      message: /Status: 403/,
      run: () => {
        host.answers.push(403);
        return;
      },
    },
    {
      name: 'the archive is damaged',
      step: 'unpacking',
      reason: 'bad_archive',
      message: /its data is damaged or cut short\. It was discarded/,
      run: () => {
        host.upload = {
          ...host.upload,
          archive: Buffer.from(archive).fill(0x55, archive.length >> 1),
        };
        return;
      },
    },
    {
      name: 'the disk fails while unpacking',
      step: 'unpacking',
      message: /EISDIR/,
      left: ['archive.json', 'archive.tgz'],
      run: () => when('Unpacking', () => mkdirSync(inBuild('source.db'))),
    },
    {
      name: 'the unpacked file is damaged',
      step: 'loading',
      message: /not a database/,
      run: () => when('Loading', () => writeFileSync(inBuild('source.db'), 'x'.repeat(100_000))),
    },
    {
      name: 'the store is damaged while indexing',
      step: 'indexing',
      message: /not a database/,
      run: () =>
        when('Building the indexes', () =>
          writeFileSync(inBuild('store.sqlite'), 'x'.repeat(100_000)),
        ),
    },
    {
      name: 'the catalog is far too small',
      step: 'verifying',
      reason: 'source_too_small',
      message: /holds only 200 shows, and at least 1000 were expected/,
      options: { minimumShows: 1_000 },
      run: () => undefined,
    },
    {
      name: 'the store cannot be put in place',
      step: 'publishing',
      message: /EACCES/,
      run: () => {
        onTestFinished(() => chmodSync(dataDir, 0o755));
        return when('Putting', () => chmodSync(dataDir, 0o555));
      },
    },
  ];

  it.each(failures)(
    'keeps the old store and says why when $name',
    async ({ left = [], message, options, reason, run, step }) => {
      const before = installCopy(dataDir, oldStore);
      const error = await build(run(), options).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(message);
      expect(error instanceof McpError ? error.data?.reason : undefined).toBe(reason);

      expect(findReadyStore(dataDir)).toEqual(before);
      expect(showsServed(dataDir)).toBe(200);
      expect(stores()).toEqual([before.pointer.file]);
      expect(buildFiles(dataDir)).toEqual([...left, 'state.json'].sort());
      // The lock is free, so this reads as a failure and not as a build still going.
      expect(readBuildStatus(dataDir)).toEqual({
        build: 'failed',
        state: {
          step,
          started_at: '2026-12-27T06:00:00.000Z',
          error: (error as Error).message,
        },
      });
    },
  );

  it('rejects malformed retirement data before downloading the archive', async () => {
    const before = installCopy(dataDir, oldStore);
    host.files.set('/podcastindex_dead_feeds.csv', '12,22\n44,55,66\n');
    await expect(build()).rejects.toMatchObject({ data: { reason: 'bad_daily_file' } });
    expect(host.downloads).toEqual([]);
    expect(findReadyStore(dataDir)).toEqual(before);
  });

  it('for a daily file spares the host the archive', async () => {
    host.files.set('/lookalike_feeds_all.csv', 'a,b\n1,2\n');
    await expect(build()).rejects.toThrow(/^lookalike_feeds_all\.csv from Podcast Index/);
    expect(host.downloads).toEqual([]);
  });

  it('for a damaged archive downloads it again next time', async () => {
    host.upload = { ...host.upload, archive: archive.subarray(0, archive.length >> 1) };
    await expect(build()).rejects.toThrow(/It was discarded/);
    host.upload = { ...host.upload, archive };
    await expect(build()).resolves.toMatchObject({ outcome: 'built' });
    expect(host.downloads).toEqual(['all', 'all']);
  });

  it('for a full disk uses the same archive next time', async () => {
    await expect(build(when('Unpacking', () => mkdirSync(inBuild('source.db'))))).rejects.toThrow(
      /EISDIR/,
    );
    await expect(build()).resolves.toMatchObject({ outcome: 'built' });
    expect(host.downloads).toEqual(['all']);
    expect(lines).toContain('Using the archive already downloaded (0 MB).');
  });

  it('for a broken connection resumes next time', async () => {
    skipRetryWaits();
    host.answers.push('cut', 'cut', 'cut', 'cut', 'cut');
    await expect(build()).rejects.toThrow(/failed after 5 attempts/);
    expect(buildFiles(dataDir)).toEqual(['archive.json', 'archive.tgz', 'state.json']);
    await expect(build()).resolves.toMatchObject({ outcome: 'built' });
    expect(host.downloads).toHaveLength(6);
    expect(host.downloads[5]).toMatch(/^bytes=\d{4,}-$/);
    expect(showsServed(dataDir)).toBe(200);
  });

  it('for a snapshot much smaller than the live one keeps the live one', async () => {
    const { pointer } = installCopy(dataDir, oldStore);
    writePointer(dataDir, { ...pointer, shows: 251 });
    await expect(build()).rejects.toThrow(/only 200 shows, and at least 201 were expected/);
    expect(findReadyStore(dataDir)?.pointer).toEqual({ ...pointer, shows: 251 });
  });

  it('has nothing else in the archive to go by when it holds no database', async () => {
    host.upload = { ...host.upload, archive: await packArchive({ 'README.txt': 'Moved.' }) };
    await expect(build()).rejects.toMatchObject({ data: { reason: 'bad_archive' } });
    expect(buildFiles(dataDir)).toEqual(['state.json']);
  });

  it('that cannot write to its directory never reaches the network', async () => {
    chmodSync(dataDir, 0o555);
    onTestFinished(() => chmodSync(dataDir, 0o755));
    await expect(build()).rejects.toMatchObject({ code: 'EACCES' });
    expect(host.requests).toEqual([]);
  });
});

describe('free disk space', () => {
  const GIGABYTE = 1_000_000_000;
  const haveFree = (bytes: number) => {
    const real = statfsSync(dataDir);
    vi.mocked(statfsSync).mockReturnValue({
      ...real,
      bsize: 1_000,
      bavail: bytes / 1_000,
    } as never);
    onTestFinished(() => {
      vi.mocked(statfsSync).mockReset();
    });
  };
  beforeEach(() => {
    host.headSize = 2 * GIGABYTE;
  });

  it('is asked for before anything is downloaded, 6.8 times the archive', async () => {
    haveFree(10 * GIGABYTE);
    await expect(build()).rejects.toMatchObject({
      data: { reason: 'disk_too_small' },
      message: `Building the catalog needs 13.6 GB of free disk in ${dataDir}, which has 10.0 GB. Free 3.6 GB more, or set PODCAST_INDEX_DATA_DIR to a directory on a larger disk.`,
    });
    expect(host.requests.map(({ method }) => method)).toEqual(['HEAD']);
    expect(statfsSync).toHaveBeenLastCalledWith(dataDir);
  });

  it('is enough at exactly that much', async () => {
    haveFree(13.6 * GIGABYTE);
    await expect(build()).resolves.toMatchObject({ outcome: 'built' });
  });

  it('counts what an earlier run already downloaded', async () => {
    const { buildDir } = storePaths(dataDir);
    mkdirSync(buildDir);
    writeFileSync(join(buildDir, 'archive.json'), '{"etag":"\\"v2\\""}');
    writeFileSync(join(buildDir, 'archive.tgz'), '');
    // Takes up no room on the disk: a file system does not store the zeros.
    truncateSync(join(buildDir, 'archive.tgz'), 1.5 * GIGABYTE);
    haveFree(12 * GIGABYTE);
    await expect(build()).rejects.toThrow(/needs 12\.1 GB .*Free 0\.1 GB more/);
  });
});

describe('an owner’s name and email domain', () => {
  const everything = () =>
    [
      ...lines,
      ...readdirSync(dataDir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map(({ name, parentPath }) => readFileSync(join(parentPath, name), 'latin1')),
    ].join('\n');

  it('are gone from the disk when the build is over', async () => {
    let during = '';
    await build((line) => {
      if (line.startsWith('Loading')) during = everything();
    });
    expect(during).toContain(OWNER_MARK);
    expect(during).toContain(OWNER_DOMAIN_MARK);
    expect(everything()).toContain('Studio 204');
    expect(everything()).not.toContain(OWNER_MARK);
    expect(everything()).not.toContain(OWNER_DOMAIN_MARK);
  });

  it('are not in the reason a build gives for failing on the file that holds them', async () => {
    host.files.set('/lookalike_feeds_all.csv', lookalikesCsv(UNUSABLE_LOOKALIKES));
    await expect(build()).rejects.toThrow(/^lookalike_feeds_all\.csv from Podcast Index/);
    expect(readBuildState(dataDir)?.error).toBeDefined();
    expect(everything()).not.toContain(OWNER_DOMAIN_MARK);
  });
});
