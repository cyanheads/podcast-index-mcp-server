/**
 * @fileoverview The compiled entry point under Bun and under Node: `mirror` with the real build
 * process behind it, and what a server does at startup and shutdown with these variables set.
 * The internet is a server on the loopback interface, see `tests/fixtures/offline.ts`.
 * @module tests/integration/mirror-cli.int.test
 */

import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
} from 'vitest';
import {
  acquireBuildLock,
  findReadyStore,
  readBuildStatus,
  storePaths,
  writeBuildState,
  writePointer,
} from '@/services/catalog/store-files.js';
import {
  CatalogHost,
  packShows,
  type ServedHost,
  serveCatalogHost,
} from '../helpers/catalog-host.js';
import { compileServer, startProcess, type TestProcess } from '../helpers/compiled-server.js';
import { buildStore, installCopy } from '../helpers/small-store.js';
import { OWNER_DOMAIN_MARK, OWNER_MARK, writeEndlessSource } from '../helpers/source-catalog.js';
import { temporaryDirectory } from '../helpers/temporary-directory.js';

const workshop = temporaryDirectory(afterAll);
const oldStore = join(workshop, 'old.sqlite');
let entry: string;
let archive: Buffer;
let endless: Buffer;
beforeAll(async () => {
  await buildStore(oldStore);
  archive = await packShows(workshop);
  endless = await packShows(workshop, writeEndlessSource);
  entry = join(await compileServer(workshop), 'index.js');
});

let host: CatalogHost;
let served: ServedHost;
let home: string;
let dataDir: string;
beforeEach(async () => {
  host = new CatalogHost({
    archive,
    etag: '"v2"',
    lastModified: 'Sat, 26 Dec 2026 23:30:21 GMT',
  });
  served = await serveCatalogHost(host);
  home = temporaryDirectory();
  dataDir = join(home, 'data');
  mkdirSync(dataDir);
});
afterEach(() => served.close());

/** Puts a store of an earlier build in place. */
const message = (body: object) => `${JSON.stringify({ jsonrpc: '2.0', ...body })}\n`;
const INITIALIZE = message({
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1.0.0' },
  },
});

/** Every file under a directory, as text. */
const contents = (directory: string) =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile())
    .map(({ name, parentPath }) => readFileSync(join(parentPath, name), 'latin1'))
    .join('\n');

describe.each(['bun', 'node'] as const)('under %s', (runtime) => {
  /** Starts the entry point. `address` is what the catalog host's name resolves to. */
  function start(
    args: string[],
    { address = '8.8.8.8', env = {} }: { address?: string; env?: Record<string, string> } = {},
  ): TestProcess {
    return startProcess(runtime, [entry, ...args], {
      env: { PODCAST_INDEX_DATA_DIR: dataDir, ...env },
      home,
      offline: { address, origin: served.origin },
    });
  }

  describe('mirror init', () => {
    it('runs a whole build, refuses a catalog of 200 shows, and says nothing of any owner', async () => {
      const before = installCopy(dataDir, oldStore).pointer;
      const cli = start(['mirror', 'init'], { env: { MCP_LOG_LEVEL: 'debug' } });
      expect(await cli.ended).toEqual({ code: 1, signal: null });
      expect(cli.lines[0]).toBe(`data directory: ${dataDir}`);
      expect(cli.lines).toContain('Sorting 200 shows. This prints nothing for several minutes.');
      expect(cli.lines.at(-1)).toBe('Checking the new store.');
      expect(cli.stderr).toContain(
        'The catalog build failed: The downloaded catalog holds only 200 shows, and at least 1000000 were expected, so the upload is probably incomplete. It was not put in use. Try again later.\n',
      );
      expect(findReadyStore(dataDir)?.pointer).toEqual(before);
      expect(host.requests.every(({ userAgent }) => userAgent?.startsWith('podcast-index-'))).toBe(
        true,
      );

      // Everything the run left anywhere: its output, its log files and the data directory.
      const everything = [...cli.lines, cli.stderr, contents(home)].join('\n');
      expect(everything).toContain('Studio 204');
      expect(everything).not.toContain(OWNER_MARK);
      expect(everything).not.toContain(OWNER_DOMAIN_MARK);
    });

    it('never contacts a private address, whatever the host’s name resolves to', async () => {
      const cli = start(['mirror', 'init'], { address: '127.0.0.1' });
      expect(await cli.ended).toEqual({ code: 1, signal: null });
      expect(cli.stderr).toMatch(/The catalog build failed: .*127\.0\.0\.1/);
      expect(host.requests).toEqual([]);
      expect(readBuildStatus(dataDir)).toMatchObject({
        build: 'failed',
        state: { step: 'checking' },
      });
    });

    it('says which step another build is at', async () => {
      const lock = acquireBuildLock(dataDir);
      onTestFinished(() => lock?.release());
      writeBuildState(dataDir, { step: 'loading', started_at: '2026-12-27T05:00:00.000Z' });
      const cli = start(['mirror', 'init']);
      expect(await cli.ended).toEqual({ code: 1, signal: null });
      expect(cli.stderr).toBe(
        'A catalog build is already running: loading, started 2026-12-27T05:00:00.000Z.\n',
      );
      expect(host.requests).toEqual([]);
    });
  });

  it('mirror refresh does nothing when the catalog is the newest, and verify finds it whole', async () => {
    installCopy(dataDir, oldStore, '2026-12-26');
    const refresh = start(['mirror', 'refresh']);
    expect(await refresh.ended).toEqual({ code: 0, signal: null });
    expect(refresh.lines).toEqual([
      `data directory: ${dataDir}`,
      'Checking for a new snapshot.',
      'Nothing to do: the catalog is already the 2026-12-26 snapshot with 200 shows, the newest there is.',
    ]);
    expect(refresh.stderr).toBe('');
    expect(host.requests).toHaveLength(1);

    const verify = start(['mirror', 'verify']);
    expect(await verify.ended).toEqual({ code: 0, signal: null });
    expect(verify.lines.at(-1)).toBe('integrity: ok');
  });

  describe('a signal to the command', () => {
    /** The build shares the command's output, so the command has ended only when both have. */
    async function expectStopped(cli: TestProcess, signal: string, step: string): Promise<void> {
      expect(await cli.ended).toEqual({ code: 1, signal: null });
      expect(cli.stderr).toContain(
        `The build was stopped by ${signal}. The catalog in use, if any, is unchanged, and running the command again resumes an unfinished download.\n`,
      );
      expect(readBuildStatus(dataDir)).toEqual({
        build: 'failed',
        state: { step, started_at: expect.any(String) },
      });
    }

    it('ends a download, and keeps what arrived', async () => {
      host.answers.push('held');
      const cli = start(['mirror', 'init']);
      await cli.printed('Downloading the archive');
      cli.kill('SIGINT');
      await expectStopped(cli, 'SIGINT', 'downloading');
      expect(readdirSync(storePaths(dataDir).buildDir)).toContain('archive.json');
    });

    it('ends a build whose thread is blocked in one long statement', async () => {
      host.upload = { ...host.upload, archive: endless };
      const cli = start(['mirror', 'init']);
      await cli.printed('Loading the shows');
      await cli.until(() => readdirSync(storePaths(dataDir).buildDir).includes('store.sqlite'));
      cli.kill('SIGTERM');
      await expectStopped(cli, 'SIGTERM', 'loading');
    });
  });

  describe('a server', () => {
    it.each([
      ['PODCAST_INDEX_CLAMP_LIMITS', 'maybe'],
      ['PODCAST_INDEX_REFRESH_CRON', 'every sunday'],
    ])('stops at startup with a banner that names an invalid %s', async (variable, value) => {
      const server = start([], { env: { MCP_TRANSPORT_TYPE: 'stdio', [variable]: value } });
      expect(await server.ended).toEqual({ code: 1, signal: null });
      expect(server.stderr).toContain(variable);
      expect(server.stderr).toMatch(/configuration error/i);
      // A banner, not the stack of an uncaught error.
      expect(server.stderr).not.toMatch(/^\s+at .+:\d+:\d+\)?$/m);
      expect(server.lines).toEqual([]);
      expect(host.requests).toEqual([]);
    });

    it('logs which directory it reads, and whether a catalog is there', async () => {
      const logs = join(home, 'logs');
      mkdirSync(logs);
      const env = { LOGS_DIR: logs, MCP_TRANSPORT_TYPE: 'stdio' };
      const logged = (server: TestProcess) => [server.stderr, contents(logs)].join('\n');
      const without = start([], { env });
      await without.until(() => logged(without).includes(`No podcast catalog in ${dataDir}.`));

      installCopy(dataDir, oldStore, '2026-12-26');
      const server = start([], { env });
      await server.until(() =>
        logged(server).includes(`Podcast catalog of 2026-12-26 in ${dataDir}.`),
      );

      const { pointer } = installCopy(dataDir, oldStore, '2026-12-25');
      writePointer(dataDir, { ...pointer, schema: pointer.schema - 1 });
      const upgraded = start([], { env });
      await upgraded.until(() =>
        logged(upgraded).includes(
          `The podcast catalog of 2026-12-25 in ${dataDir} was built for another version of this server and has to be built again.`,
        ),
      );
    });

    it('serves its guide from any working directory', async () => {
      const server = start([], { env: { MCP_TRANSPORT_TYPE: 'stdio' } });
      server.write(INITIALIZE);
      await server.printed('{');
      server.write(message({ method: 'notifications/initialized' }));
      const uri = 'skill://podcast-index-guide/SKILL.md';
      server.write(message({ id: 2, method: 'resources/read', params: { uri } }));
      await server.until(() => server.lines.length === 2);
      expect(JSON.parse(server.lines[1] ?? '')).toMatchObject({
        id: 2,
        result: { contents: [{ uri, text: expect.stringContaining('name: podcast-index-guide') }] },
      });
    });

    it('keeps a scheduled build off its protocol channel, and ends it when it stops', async () => {
      host.answers.push('held');
      const server = start([], {
        env: { MCP_TRANSPORT_TYPE: 'stdio', PODCAST_INDEX_REFRESH_CRON: '0 6 * * 0' },
      });
      server.write(INITIALIZE);
      await server.until(() => host.downloads.length === 1);
      await server.printed('{');
      expect(readBuildStatus(dataDir)).toMatchObject({
        build: 'running',
        state: { step: 'downloading' },
      });

      server.kill('SIGTERM');
      expect((await server.ended).signal).toBeNull();
      expect(readBuildStatus(dataDir)).toMatchObject({ build: 'failed' });
      // One answer to the one request, with nothing of the build's before or after it.
      expect(server.lines.map((line) => JSON.parse(line))).toEqual([
        {
          jsonrpc: '2.0',
          id: 1,
          result: expect.objectContaining({
            serverInfo: expect.objectContaining({ name: 'podcast-index-mcp-server' }),
          }),
        },
      ]);
    });
  });
});
