/**
 * @fileoverview The one SQLite interface, held to the same behavior on whichever runtime runs
 * this suite: `bun:sqlite` under `bun run test`, `node:sqlite` under Node.
 * @module tests/services/catalog/sqlite.test
 */

import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  openSqlite,
  SQLITE_BUSY,
  SQLITE_CORRUPT,
  SQLITE_NOTADB,
  sqliteResultCode,
} from '@/services/catalog/sqlite.js';
import { temporaryDirectory } from '../../helpers/temporary-directory.js';

let path: string;
beforeEach(() => {
  path = join(temporaryDirectory(), 'test.sqlite');
});

/** What `run` throws. */
function errorOf(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('Nothing was thrown.');
}

/** How many of this process's open files are this one, whatever their number. */
function timesOpen(file: string): number {
  const { dev, ino } = statSync(file);
  return readdirSync('/dev/fd').filter((name) => {
    try {
      const open = fstatSync(Number(name));
      return open.ino === ino && open.dev === dev;
    } catch {
      return false;
    }
  }).length;
}

describe('a statement', () => {
  it('reads rows as plain objects by column name', () => {
    const db = openSqlite(path, { readonly: false });
    db.exec('CREATE TABLE t(a INTEGER, b TEXT, c BLOB, d REAL); CREATE INDEX i ON t(a);');
    const insert = db.prepare('INSERT INTO t VALUES (?, ?, ?, ?)');
    insert.run(1, 'é', Uint8Array.of(0, 255), 0.5);
    insert.run(2, null, null, null);
    const select = db.prepare('SELECT * FROM t WHERE a >= ? ORDER BY a');
    const [first, second] = select.all<{ a: number; b: string; c: Uint8Array; d: number }>(1);
    expect({ ...first, c: [...(first?.c ?? [])] }).toEqual({ a: 1, b: 'é', c: [0, 255], d: 0.5 });
    expect({ ...second }).toEqual({ a: 2, b: null, c: null, d: null });
    expect({ ...select.get<object>(2) }).toEqual({ a: 2, b: null, c: null, d: null });
    db.close();
  });

  it('answers `undefined` for no row', () => {
    const db = openSqlite(path, { readonly: false });
    db.exec('CREATE TABLE t(a)');
    const select = db.prepare('SELECT a FROM t WHERE a = ?');
    expect(select.get(1)).toBeUndefined();
    expect(select.all(1)).toEqual([]);
    expect([...select.iterate(1)]).toEqual([]);
    db.close();
  });

  it('hands over rows one at a time', () => {
    const db = openSqlite(path, { readonly: false });
    // Reading every row first would never end.
    const rows = db
      .prepare('WITH RECURSIVE n(i) AS (SELECT ? UNION ALL SELECT i + 1 FROM n) SELECT i FROM n')
      .iterate<{ i: number }>(5);
    expect(rows.next().value?.i).toBe(5);
    expect(rows.next().value?.i).toBe(6);
    rows.return?.();
    db.close();
  });

  it('keeps integers up to 2^53 exact', () => {
    const db = openSqlite(path, { readonly: false });
    expect(db.prepare('SELECT ? AS n').get<{ n: number }>(Number.MAX_SAFE_INTEGER)?.n).toBe(
      9_007_199_254_740_991,
    );
    db.close();
  });
});

describe('a read-only connection', () => {
  it('refuses writes', () => {
    const writer = openSqlite(path, { readonly: false });
    writer.exec('CREATE TABLE t(a)');
    writer.close();
    const reader = openSqlite(path, { readonly: true });
    expect(() => reader.exec('INSERT INTO t VALUES (1)')).toThrow(/readonly/);
    expect(reader.prepare('SELECT count(*) AS n FROM t').get<{ n: number }>()?.n).toBe(0);
    reader.close();
  });

  it('does not create a missing file', () => {
    const error = errorOf(() => openSqlite(path, { readonly: true }));
    expect(sqliteResultCode(error)).toBe(14);
    expect(existsSync(path)).toBe(false);
  });
});

describe('close', () => {
  it('lets go of the file and its locks while statements are still referenced', () => {
    const db = openSqlite(path, { readonly: false });
    db.exec('CREATE TABLE t(a); INSERT INTO t VALUES (1), (2);');
    db.exec('BEGIN EXCLUSIVE');
    const finished = db.prepare('SELECT a FROM t');
    finished.all();
    const unfinished = db.prepare('SELECT a FROM t ORDER BY a').iterate<{ a: number }>();
    unfinished.next();
    expect(timesOpen(path)).toBe(1);

    db.close();
    expect(timesOpen(path)).toBe(0);
    const next = openSqlite(path, { readonly: false });
    next.exec('PRAGMA busy_timeout = 0');
    next.exec('BEGIN EXCLUSIVE');
    next.close();
    // Referenced to here, so neither can have been collected before the checks.
    expect([finished, unfinished]).toHaveLength(2);
  });

  it('undoes a transaction that was not committed', () => {
    const db = openSqlite(path, { readonly: false });
    db.exec('CREATE TABLE t(a); BEGIN; INSERT INTO t VALUES (1);');
    db.close();
    const next = openSqlite(path, { readonly: true });
    expect(next.prepare('SELECT count(*) AS n FROM t').get<{ n: number }>()?.n).toBe(0);
    next.close();
  });
});

describe('the result code', () => {
  it('of a lock held elsewhere is SQLITE_BUSY', () => {
    const holder = openSqlite(path, { readonly: false });
    holder.exec('BEGIN EXCLUSIVE');
    const other = openSqlite(path, { readonly: false });
    other.exec('PRAGMA busy_timeout = 0');
    expect(sqliteResultCode(errorOf(() => other.exec('BEGIN EXCLUSIVE')))).toBe(SQLITE_BUSY);
    other.close();
    holder.close();
  });

  it('of a file that is no database is SQLITE_NOTADB', () => {
    writeFileSync(path, 'not a database, and long enough to have a header to check'.repeat(20));
    const db = openSqlite(path, { readonly: true });
    const error = errorOf(() => db.prepare('SELECT * FROM sqlite_master').all());
    expect(sqliteResultCode(error)).toBe(SQLITE_NOTADB);
    db.close();
  });

  it('is the primary one when SQLite reports an extended one', () => {
    const db = openSqlite(path, { readonly: false });
    db.exec('CREATE TABLE t(a UNIQUE); INSERT INTO t VALUES (1);');
    // SQLITE_CONSTRAINT_UNIQUE is 2067, and SQLITE_CONSTRAINT 19.
    expect(sqliteResultCode(errorOf(() => db.exec('INSERT INTO t VALUES (1)')))).toBe(19);
    db.close();
    expect(sqliteResultCode(Object.assign(new Error('malformed'), { errno: 267 }))).toBe(
      SQLITE_CORRUPT,
    );
  });

  it('is `undefined` for any other error', () => {
    const missing = errorOf(() => closeSync(openSync(join(path, 'missing'), 'r')));
    expect((missing as NodeJS.ErrnoException).errno).toBeLessThan(0);
    expect(sqliteResultCode(missing)).toBeUndefined();
    expect(sqliteResultCode(new Error('no code'))).toBeUndefined();
    expect(sqliteResultCode({ errcode: 5 })).toBeUndefined();
    expect(sqliteResultCode(undefined)).toBeUndefined();
  });
});
