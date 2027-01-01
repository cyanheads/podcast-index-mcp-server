/**
 * @fileoverview The end of a build: which stores are fit to go live, how one replaces the
 * other, and which files each cleanup leaves alone.
 * @module tests/services/catalog/build/publish.test
 */

import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import {
  checkStore,
  clearBuildDir,
  publishStore,
  removeOtherStores,
} from '@/services/catalog/build/publish.js';
import { openSqlite } from '@/services/catalog/sqlite.js';
import { findReadyStore } from '@/services/catalog/store-files.js';
import { buildStore } from '../../../helpers/small-store.js';
import { sourceShow } from '../../../helpers/source-catalog.js';
import { temporaryDirectory } from '../../../helpers/temporary-directory.js';

const goodStore = join(temporaryDirectory(afterAll), 'good.sqlite');
beforeAll(() => buildStore(goodStore));

describe('checkStore', () => {
  const expected = { minimumShows: 100, sourceRows: 200 };

  /** A copy of the good store with one thing wrong. */
  function damagedStore(sql: string): string {
    const path = join(temporaryDirectory(), 'store.sqlite');
    copyFileSync(goodStore, path);
    const db = openSqlite(path, { readonly: false });
    db.exec(sql);
    db.close();
    return path;
  }

  it('counts the shows of a whole store', () => {
    expect(checkStore(goodStore, expected)).toBe(200);
    expect(checkStore(goodStore, { ...expected, minimumShows: 200 })).toBe(200);
  });

  it('refuses a store without a row for every row of the source', () => {
    expect(() => checkStore(goodStore, { ...expected, sourceRows: 201 })).toThrow(
      expect.objectContaining({
        code: JsonRpcErrorCode.InternalError,
        data: { reason: 'store_incomplete' },
        message: 'The new store holds 200 shows and 200 index entries for 201 source rows.',
      }),
    );
  });

  it('refuses a store with a show its index does not hold', () => {
    const path = damagedStore(
      "INSERT INTO show(pos, feed_id, feed_url) VALUES (201, 9999, 'https://feeds.example.com/9999')",
    );
    expect(() => checkStore(path, { ...expected, sourceRows: 201 })).toThrow(
      'The new store holds 201 shows and 200 index entries for 201 source rows.',
    );
  });

  it('refuses a store that does not find its first show by title', () => {
    const path = damagedStore("UPDATE show SET title = 'Something Else' WHERE pos = 1");
    expect(() => checkStore(path, expected)).toThrow(
      expect.objectContaining({
        data: { reason: 'store_incomplete' },
        message: 'The new store does not find its first show by title.',
      }),
    );
  });

  it('refuses fewer shows than the catalog ever has', () => {
    expect(() => checkStore(goodStore, { ...expected, minimumShows: 201 })).toThrow(
      expect.objectContaining({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'source_too_small' },
        message:
          'The downloaded catalog holds only 200 shows, and at least 201 were expected, so the upload is probably incomplete. It was not put in use. Try again later.',
      }),
    );
  });

  it('refuses a snapshot under four fifths of the one before it', () => {
    expect(checkStore(goodStore, { ...expected, previousShows: 250 })).toBe(200);
    expect(() => checkStore(goodStore, { ...expected, previousShows: 251 })).toThrow(
      /only 200 shows, and at least 201 were expected/,
    );
  });

  it.each([
    ['an &', 'Bees & Wax'],
    ['an & without spaces', 'Q&A'],
    ['"and"', 'Bees and Wax'],
    ['nothing but "and"', 'And'],
    ['a letter that no accent makes', 'Mała Wielka Straße'],
    ['a letter used as an apostrophe', 'Hawaiʻi'],
    ['an HTML entity', 'Dave&#039;s &amp; Bo'],
    ['an accent beside a mark of another script', 'Cafe\u05b8\u0301'],
  ])('finds a first show whose title holds %s', async (_name, title) => {
    const path = join(temporaryDirectory(), 'store.sqlite');
    await buildStore(path, { shows: [sourceShow({ id: 1, title })] });
    expect(checkStore(path, { minimumShows: 1, sourceRows: 1 })).toBe(1);
  });

  it.each(['!!!', '&'])('accepts a store whose only title, %s, holds no word', async (title) => {
    const path = join(temporaryDirectory(), 'store.sqlite');
    await buildStore(path, { shows: [sourceShow({ id: 1, title })] });
    expect(checkStore(path, { minimumShows: 1, sourceRows: 1 })).toBe(1);
  });
});

describe('clearBuildDir', () => {
  it('leaves only the lock, the build state and a download that can be resumed', () => {
    const dataDir = temporaryDirectory();
    const buildDir = join(dataDir, 'build');
    mkdirSync(join(buildDir, 'etilqs_dir'), { recursive: true });
    const kept = [
      'archive.json',
      'archive.tgz',
      'lock.sqlite',
      'lock.sqlite-journal',
      'state.json',
    ];
    const disposable = [
      'archive.json.tmp',
      'etilqs_a1b2c3',
      'lookalike_feeds_all.csv',
      'podcastindex_dead_feeds.csv',
      'recommendations.json',
      'source.db',
      'state.json.tmp',
      'store.sqlite',
      'store.sqlite-journal',
    ];
    for (const name of [...kept, ...disposable]) writeFileSync(join(buildDir, name), name);
    writeFileSync(join(buildDir, 'etilqs_dir', 'part'), '');
    writeFileSync(join(dataDir, 'current.json'), '');

    clearBuildDir(dataDir);
    expect(readdirSync(buildDir).sort()).toEqual(kept);
    expect(readdirSync(dataDir).sort()).toEqual(['build', 'current.json']);
  });
});

describe('removeOtherStores', () => {
  let dataDir: string;
  const live = 'catalog-2026-12-19-aaaaaaaa.sqlite';
  const old = 'catalog-2026-12-12-bbbbbbbb.sqlite';
  beforeEach(() => {
    dataDir = temporaryDirectory();
  });
  const put = (...names: string[]) => {
    for (const name of names) writeFileSync(join(dataDir, name), name);
  };

  it('removes every store but the live one, and nothing that is no store', () => {
    const others = [
      'catalog.sqlite',
      'current.json',
      'my-catalog-1.sqlite',
      'catalog-1.sqlite.bak',
    ];
    put(live, old, 'catalog-orphan.sqlite', ...others);
    removeOtherStores(dataDir, live);
    expect(readdirSync(dataDir).sort()).toEqual([live, ...others].sort());
  });

  it('removes all of them when none is live', () => {
    put(live, old);
    removeOtherStores(dataDir, undefined);
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it('leaves a store the system will not remove to the next build', () => {
    put(live, old);
    chmodSync(dataDir, 0o555);
    onTestFinished(() => chmodSync(dataDir, 0o755));
    expect(() => removeOtherStores(dataDir, live)).not.toThrow();
    expect(readdirSync(dataDir).sort()).toEqual([old, live]);
  });
});

describe('publishStore', () => {
  const store = {
    builtAt: new Date('2026-12-20T06:00:00.000Z'),
    shows: 200,
    snapshotDate: '2026-12-19',
  };

  it('moves the store into place, points at it, and removes the one before', () => {
    const dataDir = temporaryDirectory();
    const first = join(dataDir, 'first.sqlite');
    copyFileSync(goodStore, first);
    const before = publishStore(dataDir, first, { ...store, snapshotDate: '2026-12-12' });
    const reader = openSync(join(dataDir, before.file), 'r');
    onTestFinished(() => closeSync(reader));

    const second = join(dataDir, 'second.sqlite');
    copyFileSync(goodStore, second);
    const pointer = publishStore(dataDir, second, store);
    expect(pointer).toEqual({
      schema: 4,
      file: expect.stringMatching(/^catalog-2026-12-19-[0-9a-f]{8}\.sqlite$/),
      snapshot_date: '2026-12-19',
      shows: 200,
      built_at: '2026-12-20T06:00:00.000Z',
    });
    expect(JSON.parse(readFileSync(join(dataDir, 'current.json'), 'utf8'))).toEqual(pointer);
    expect(findReadyStore(dataDir)?.pointer).toEqual(pointer);
    expect(readdirSync(dataDir).sort()).toEqual([pointer.file, 'current.json']);
    expect(existsSync(second)).toBe(false);

    // Removed, not emptied or overwritten: whoever has the old store open keeps all of it.
    expect(readFileSync(reader).equals(readFileSync(goodStore))).toBe(true);
  });

  it('gives two builds of one snapshot different names', () => {
    const dataDir = temporaryDirectory();
    const names = ['a', 'b'].map((name) => {
      const path = join(dataDir, name);
      copyFileSync(goodStore, path);
      return publishStore(dataDir, path, store).file;
    });
    expect(new Set(names).size).toBe(2);
  });
});
