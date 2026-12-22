/**
 * @fileoverview The server's own environment variables: where the catalog is by default, and
 * what an empty, unsubstituted or invalid value does. The configuration is parsed once in a
 * process, so each test loads the module anew. The import above the tests loads the framework,
 * which stays loaded and would otherwise count towards the first test's time.
 * @module tests/config/server-config.test
 */

import '@/config/server-config.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const VARIABLES = [
  'PODCAST_INDEX_DATA_DIR',
  'PODCAST_INDEX_REFRESH_CRON',
  'PODCAST_INDEX_CLAMP_LIMITS',
  'XDG_DATA_HOME',
];

const DEFAULT_DIRECTORY = `${homedir()}/.local/share/podcast-index-mcp-server`;

/** What a host leaves in the environment when the user never filled in the option. */
const unsubstituted = (option: string) => `$\{user_config.${option}}`;

beforeEach(() => {
  vi.resetModules();
  for (const name of VARIABLES) vi.stubEnv(name, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const load = () => import('@/config/server-config.js');

describe('the data directory', () => {
  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['relative, which the XDG specification says to ignore', 'data'],
  ])('is under ~/.local/share when XDG_DATA_HOME is %s', async (_name, xdgDataHome) => {
    vi.stubEnv('XDG_DATA_HOME', xdgDataHome);
    const { dataDir } = await load();
    expect(dataDir()).toBe(DEFAULT_DIRECTORY);
  });

  it('is under XDG_DATA_HOME when that is absolute', async () => {
    vi.stubEnv('XDG_DATA_HOME', '/srv/data');
    const { dataDir } = await load();
    expect(dataDir()).toBe('/srv/data/podcast-index-mcp-server');
  });

  it('is what PODCAST_INDEX_DATA_DIR says, made absolute', async () => {
    vi.stubEnv('XDG_DATA_HOME', '/srv/data');
    vi.stubEnv('PODCAST_INDEX_DATA_DIR', '/var/lib/podcasts/../catalog/');
    expect((await load()).dataDir()).toBe('/var/lib/catalog');
    vi.resetModules();
    vi.stubEnv('PODCAST_INDEX_DATA_DIR', 'catalog');
    expect((await load()).dataDir()).toBe(join(process.cwd(), 'catalog'));
  });

  it.each(['', '  ', unsubstituted('data_dir')])(
    'is the default when PODCAST_INDEX_DATA_DIR is %j',
    async (value) => {
      vi.stubEnv('PODCAST_INDEX_DATA_DIR', value);
      const { dataDir } = await load();
      expect(dataDir()).toBe(DEFAULT_DIRECTORY);
    },
  );
});

it('the data directory is known while another variable is invalid', async () => {
  vi.stubEnv('PODCAST_INDEX_DATA_DIR', '/srv/catalog');
  vi.stubEnv('PODCAST_INDEX_CLAMP_LIMITS', 'maybe');
  const { dataDir, getServerConfig } = await load();
  expect(dataDir()).toBe('/srv/catalog');
  expect(() => getServerConfig()).toThrow(/PODCAST_INDEX_CLAMP_LIMITS/);
});

describe('the refresh schedule', () => {
  it.each(['', unsubstituted('refresh_cron'), undefined])('is off when %j', async (value) => {
    vi.stubEnv('PODCAST_INDEX_REFRESH_CRON', value);
    const { getServerConfig } = await load();
    expect(getServerConfig().refreshCron).toBeUndefined();
  });

  it('is passed on as written', async () => {
    vi.stubEnv('PODCAST_INDEX_REFRESH_CRON', '0 6 * * 0');
    const { getServerConfig } = await load();
    expect(getServerConfig().refreshCron).toBe('0 6 * * 0');
  });
});

describe('clamping', () => {
  it.each([
    [undefined, true],
    ['', true],
    ['true', true],
    ['1', true],
    ['false', false],
    ['FALSE', false],
    ['0', false],
    ['no', false],
  ])('for %j is %s', async (value, clamps) => {
    vi.stubEnv('PODCAST_INDEX_CLAMP_LIMITS', value);
    const { clampLimits, getServerConfig } = await load();
    expect(clampLimits()).toBe(clamps);
    expect(getServerConfig().clampLimits).toBe(clamps);
  });

  it('is on while an invalid value waits for setup() to report it by name', async () => {
    vi.stubEnv('PODCAST_INDEX_CLAMP_LIMITS', 'maybe');
    const { clampLimits, getServerConfig } = await load();
    expect(clampLimits()).toBe(true);
    expect(() => getServerConfig()).toThrow(
      expect.objectContaining({
        code: JsonRpcErrorCode.ConfigurationError,
        message: expect.stringContaining('PODCAST_INDEX_CLAMP_LIMITS'),
      }),
    );
  });
});

it('the configuration is read once', async () => {
  vi.stubEnv('PODCAST_INDEX_DATA_DIR', '/first');
  const { getServerConfig } = await load();
  const config = getServerConfig();
  vi.stubEnv('PODCAST_INDEX_DATA_DIR', '/second');
  expect(getServerConfig()).toBe(config);
});
