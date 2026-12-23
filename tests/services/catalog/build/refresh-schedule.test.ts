/**
 * @fileoverview Builds on the server's own schedule: when one starts, what is logged about how
 * it ended, and how it stops with the server. The build process is faked at `spawn`, and the
 * clock is fake too, so a week passes at once.
 * @module tests/services/catalog/build/refresh-schedule.test
 */

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { logger, schedulerService } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  type RefreshSchedule,
  startRefreshSchedule,
} from '@/services/catalog/build/refresh-schedule.js';
import { SCHEMA_VERSION } from '@/services/catalog/schema.js';
import { storePaths, writeBuildState, writePointer } from '@/services/catalog/store-files.js';
import { temporaryDirectory } from '../../../helpers/temporary-directory.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));

/** A build process that ends when a test says so. */
class FakeBuild extends EventEmitter {
  readonly signals: NodeJS.Signals[] = [];
  end(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit('exit', code, signal);
  }
  kill(signal: NodeJS.Signals): boolean {
    this.signals.push(signal);
    return true;
  }
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const DAILY = '0 6 * * *';

let builds: FakeBuild[];
let dataDir: string;
let logged: [level: string, message: string, context: unknown][];

beforeEach(() => {
  // Just after six, so the next build is most of a day away.
  vi.useFakeTimers({
    now: new Date(2026, 11, 20, 6, 0, 30),
    toFake: ['Date', 'clearTimeout', 'setTimeout'],
  });
  dataDir = temporaryDirectory();
  builds = [];
  vi.mocked(spawn).mockImplementation((() => {
    const build = new FakeBuild();
    builds.push(build);
    return build;
  }) as unknown as typeof spawn);
  logged = [];
  vi.spyOn(logger, 'info').mockImplementation((message, context) => {
    logged.push(['info', message, context]);
  });
  vi.spyOn(logger, 'error').mockImplementation(((message: string, ...rest: unknown[]) => {
    logged.push(['error', message, rest[0]]);
  }) as typeof logger.error);
});
afterEach(() => {
  vi.mocked(spawn).mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Puts a store in place. One of the server's own version needs nothing built right away. */
function haveStore(schema = SCHEMA_VERSION): void {
  const file = 'catalog-2026-12-19-0a1b2c3d.sqlite';
  writeFileSync(join(dataDir, file), '');
  writePointer(dataDir, {
    schema,
    file,
    snapshot_date: '2026-12-19',
    shows: 200,
    built_at: '2026-12-20T06:00:00.000Z',
  });
}

async function start(cron = DAILY): Promise<RefreshSchedule> {
  const schedule = await startRefreshSchedule({ cron, dataDir });
  onTestFinished(async () => {
    if (!schedulerService.listJobs().some(({ id }) => id === 'catalog-refresh')) return;
    const stopped = schedule.stop();
    for (const build of builds) build.end(null, 'SIGTERM');
    await stopped;
  });
  return schedule;
}

const nextDay = () => vi.advanceTimersByTimeAsync(DAY);
const aboutBuilds = () => logged.filter(([, message]) => message.startsWith('Catalog build'));

describe('the schedule', () => {
  it('starts a build in a process of its own that cannot write to the server’s stdout', async () => {
    haveStore();
    await start();
    expect(spawn).not.toHaveBeenCalled();
    await nextDay();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      [expect.stringMatching(/\/services\/catalog\/build\/build-process\.(ts|js)$/)],
      {
        env: expect.objectContaining({
          PATH: process.env.PATH,
          PODCAST_INDEX_DATA_DIR: dataDir,
          SQLITE_TMPDIR: join(dataDir, 'build'),
        }),
        stdio: ['ignore', 'ignore', 'inherit'],
      },
    );
  });

  it('starts one right away when there is no catalog to serve', async () => {
    await start();
    expect(builds).toHaveLength(1);
    builds[0]?.end(0);
    await nextDay();
    expect(builds).toHaveLength(2);
  });

  it('skips its turn while the build before is still going', async () => {
    await start('* * * * *');
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(builds).toHaveLength(1);
    builds[0]?.end(0);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(builds).toHaveLength(2);
  });

  it('refuses an expression that is none, naming the variable, before it starts anything', async () => {
    await expect(startRefreshSchedule({ cron: 'every sunday', dataDir })).rejects.toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      message:
        'PODCAST_INDEX_REFRESH_CRON is not a cron expression: "every sunday". Use five fields, such as "0 6 * * 0" for Sundays at 06:00.',
      data: { envVar: 'PODCAST_INDEX_REFRESH_CRON' },
    });
    expect(spawn).not.toHaveBeenCalled();
    expect(schedulerService.listJobs()).toEqual([]);
  });
});

describe('the log', () => {
  it.each([
    ['finished', 0, 'Catalog build finished.'],
    ['found another one running', 3, 'Catalog build skipped: one is running.'],
  ])('says that a build %s', async (_name, code, message) => {
    await start();
    builds[0]?.end(code);
    await vi.advanceTimersByTimeAsync(0);
    expect(aboutBuilds().map(([level, text]) => [level, text])).toEqual([
      ['info', 'Catalog build started.'],
      ['info', message],
    ]);
  });

  it('says at which step and why a build failed', async () => {
    await start();
    mkdirSync(storePaths(dataDir).buildDir);
    writeBuildState(dataDir, {
      step: 'downloading',
      started_at: '2026-12-20T06:00:00.000Z',
      error: 'The archive download ended at 1 of 2 bytes.',
    });
    builds[0]?.end(1);
    await vi.advanceTimersByTimeAsync(0);
    const [level, message, context] = aboutBuilds().at(-1) ?? [];
    expect([level, message]).toEqual([
      'error',
      'Catalog build failed. There is still no catalog this version can read.',
    ]);
    expect(JSON.stringify(context)).toContain(
      '"code":1,"signal":null,"step":"downloading","reason":"The archive download ended at 1 of 2 bytes."',
    );
  });

  it.each([
    ['of this version', SCHEMA_VERSION, 'The catalog in use is unchanged.'],
    ['of another', SCHEMA_VERSION - 1, 'There is still no catalog this version can read.'],
  ])('says what a failed build leaves behind a catalog %s', async (_name, schema, left) => {
    haveStore(schema);
    await start();
    // Only a catalog that cannot be read is built again right away.
    expect(builds).toHaveLength(schema === SCHEMA_VERSION ? 0 : 1);
    if (builds.length === 0) await nextDay();
    builds[0]?.end(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(aboutBuilds().at(-1)?.[1]).toBe(`Catalog build failed. ${left}`);
  });

  it('says that a build was killed', async () => {
    await start();
    builds[0]?.end(null, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(0);
    const [level, , context] = aboutBuilds().at(-1) ?? [];
    expect(level).toBe('error');
    expect(JSON.stringify(context)).toContain('"code":null,"signal":"SIGKILL"');
  });

  it('says that a process could not be started, and the next turn tries again', async () => {
    await start();
    builds[0]?.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(logged.map(([level, message]) => [level, message])).toContainEqual([
      'error',
      'The catalog build could not be started.',
    ]);
    await nextDay();
    expect(builds).toHaveLength(2);
  });
});

describe('stop', () => {
  /** Whether a promise has settled by now. */
  async function isSettled(promise: Promise<unknown>): Promise<boolean> {
    let settled = false;
    promise.finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    return settled;
  }

  it('ends the schedule', async () => {
    haveStore();
    const schedule = await start();
    await schedule.stop();
    await nextDay();
    expect(spawn).not.toHaveBeenCalled();
    expect(schedulerService.listJobs()).toEqual([]);
  });

  it('asks a build to end, waits until it has, and does not call that a failure', async () => {
    const schedule = await start();
    const stopped = schedule.stop();
    expect(builds[0]?.signals).toEqual(['SIGTERM']);
    expect(await isSettled(stopped)).toBe(false);
    builds[0]?.end(null, 'SIGTERM');
    await stopped;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(builds[0]?.signals).toEqual(['SIGTERM']);
    expect(logged.filter(([level]) => level === 'error')).toEqual([]);
  });

  it('kills a build that has not ended after five seconds', async () => {
    const schedule = await start();
    const stopped = schedule.stop();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(builds[0]?.signals).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(1);
    expect(builds[0]?.signals).toEqual(['SIGTERM', 'SIGKILL']);
    builds[0]?.end(null, 'SIGKILL');
    await stopped;
  });
});
