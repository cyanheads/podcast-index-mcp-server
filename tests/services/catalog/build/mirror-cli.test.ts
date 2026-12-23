/**
 * @fileoverview `mirror verify` and the command's usage: what is printed where, and the exit
 * code. The commands that start a build are in the integration tests.
 * @module tests/services/catalog/build/mirror-cli.test
 */

import '@/services/catalog/build/mirror-cli.js';
import { copyFileSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishStore } from '@/services/catalog/build/publish.js';
import { SCHEMA_VERSION } from '@/services/catalog/schema.js';
import { openSqlite } from '@/services/catalog/sqlite.js';
import { writePointer } from '@/services/catalog/store-files.js';
import { buildStore } from '../../../helpers/small-store.js';
import { temporaryDirectory } from '../../../helpers/temporary-directory.js';

const goodStore = join(temporaryDirectory(afterAll), 'good.sqlite');
beforeAll(() => buildStore(goodStore));

let dataDir: string;
beforeEach(() => {
  dataDir = temporaryDirectory();
  vi.stubEnv('PODCAST_INDEX_DATA_DIR', dataDir);
  vi.resetModules();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** Runs `mirror <args>` in this process. */
async function mirror(...args: string[]) {
  const { runMirrorCli } = await import('@/services/catalog/build/mirror-cli.js');
  const written = { stderr: '', stdout: '' };
  const spies = (['stdout', 'stderr'] as const).map((name) =>
    vi.spyOn(process[name], 'write').mockImplementation((chunk) => {
      written[name] += String(chunk);
      return true;
    }),
  );
  try {
    const code = await runMirrorCli(args);
    return { ...written, code };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** Puts a copy of the store in place and returns its path. */
function install(shows = 1_234_567): string {
  const path = join(dataDir, 'copy.sqlite');
  copyFileSync(goodStore, path);
  const { file } = publishStore(dataDir, path, {
    builtAt: new Date('2026-12-20T06:00:00.000Z'),
    shows,
    snapshotDate: '2026-12-19',
  });
  return join(dataDir, file);
}

describe('a usage error', () => {
  it.each([[[]], [['build']], [['constructor']], [['init', 'now']], [['--help']]])(
    '%j prints the usage on stderr and exits 2',
    async (args) => {
      const { code, stderr, stdout } = await mirror(...args);
      expect(code).toBe(2);
      expect(stdout).toBe('');
      expect(stderr).toMatch(/^Usage: podcast-index-mcp-server mirror <init\|refresh\|verify>\n/);
    },
  );
});

describe('mirror verify', () => {
  it('describes a whole store and exits 0', async () => {
    const path = install();
    await expect(mirror('verify')).resolves.toEqual({
      code: 0,
      stderr: '',
      stdout: [
        `data directory: ${dataDir}`,
        'snapshot:  2026-12-19',
        'shows:     1,234,567',
        'built:     2026-12-20T06:00:00.000Z',
        `file:      ${path}`,
        'Checking the file for damage. This can take several minutes.',
        'integrity: ok',
        '',
      ].join('\n'),
    });
  });

  it('exits 1 when there is no store, or one built for another version', async () => {
    const BUILD =
      '"npx -y @cyanheads/podcast-index-mcp-server mirror init", or for a container with "docker exec <container> bun dist/index.js mirror init"';
    const failure = (stderr: string) => ({
      code: 1,
      stderr: `${stderr}\n`,
      stdout: `data directory: ${dataDir}\n`,
    });
    const missing = failure(`There is no catalog this version can read. Build one with ${BUILD}.`);
    await expect(mirror('verify')).resolves.toEqual(missing);
    const file = install().slice(dataDir.length + 1);
    const pointer = {
      file,
      snapshot_date: '2026-12-19',
      shows: 200,
      built_at: '2026-12-20T06:00:00.000Z',
    };
    for (const schema of [SCHEMA_VERSION - 1, SCHEMA_VERSION + 1]) {
      writePointer(dataDir, { ...pointer, schema });
      await expect(mirror('verify')).resolves.toEqual(
        failure(
          `The catalog of 2026-12-19 was built for another version of this server. Build it again with ${BUILD}.`,
        ),
      );
    }
    writePointer(dataDir, { ...pointer, file: 'catalog-gone.sqlite', schema: SCHEMA_VERSION - 1 });
    await expect(mirror('verify')).resolves.toEqual(missing);
  });

  /** Inverts these bytes wherever the file holds them: a page can keep an old copy of a row. */
  function invert(path: string, bytes: Uint8Array): void {
    const file = readFileSync(path);
    let at = file.indexOf(bytes);
    if (at === -1) throw new Error('The bytes to damage are not in the file.');
    for (; at !== -1; at = file.indexOf(bytes, at)) {
      for (let i = at; i < at + bytes.length; i++) file.writeUInt8(file.readUInt8(i) ^ 0xff, i);
    }
    writeFileSync(path, file);
  }

  const damages: [name: string, damage: (path: string) => void][] = [
    [
      'a changed text index',
      (path) => {
        const db = openSqlite(path, { readonly: true });
        const row = db
          .prepare('SELECT block FROM search_data ORDER BY length(block) DESC LIMIT 1')
          .get<{ block: Uint8Array }>();
        const block = Uint8Array.from(row?.block ?? []);
        db.close();
        invert(path, block.subarray(200, 260));
      },
    ],
    [
      'an index that lacks a row',
      (path) => {
        const db = openSqlite(path, { readonly: true });
        const page = db
          .prepare("SELECT rootpage FROM sqlite_master WHERE name = 'show_title_hash'")
          .get<{ rootpage: number }>()?.rootpage;
        const size = db.prepare('PRAGMA page_size').get<{ page_size: number }>()?.page_size;
        db.close();
        if (page === undefined || size === undefined) throw new Error('There is no such index.');
        const file = readFileSync(path);
        // The number of cells on the page is a 16-bit integer three bytes in.
        const at = (page - 1) * size + 3;
        file.writeUInt16BE(file.readUInt16BE(at) - 1, at);
        writeFileSync(path, file);
      },
    ],
    ['pages missing from its end', (path) => truncateSync(path, 8_192 * 10)],
    ['nothing of a database in it', (path) => writeFileSync(path, 'x'.repeat(100_000))],
  ];

  it.each(damages)('reports %s and exits 1', async (_name, damage) => {
    damage(install());
    const { code, stderr, stdout } = await mirror('verify');
    expect(code).toBe(1);
    expect(stdout).toMatch(/\nintegrity: (?!ok).+\n$/s);
    expect(stderr).toBe(
      'The catalog is damaged. Delete that file and build it again with "npx -y @cyanheads/podcast-index-mcp-server mirror init", or for a container with "docker exec <container> bun dist/index.js mirror init".\n',
    );
  });
});

it('works while a variable it has no use for is invalid', async () => {
  vi.stubEnv('PODCAST_INDEX_CLAMP_LIMITS', 'maybe');
  install();
  await expect(mirror('verify')).resolves.toMatchObject({ code: 0, stderr: '' });
});
