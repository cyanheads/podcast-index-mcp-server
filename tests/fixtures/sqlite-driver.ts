/**
 * @fileoverview Uses the compiled `openSqlite` in every way the two drivers differ, and prints
 * what it saw as JSON: `sqlite-driver.ts <dist> <directory>`.
 * @module tests/fixtures/sqlite-driver
 */

import { fstatSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [dist = '', directory = ''] = process.argv.slice(2);
const { openSqlite, sqliteResultCode } = (await import(
  pathToFileURL(join(dist, 'services/catalog/sqlite.js')).href
)) as typeof import('@/services/catalog/sqlite.js');

const path = join(directory, 'driver.sqlite');

/** The result code of what `run` throws. */
function codeOf(run: () => unknown): number | undefined | string {
  try {
    run();
    return 'nothing was thrown';
  } catch (error) {
    return sqliteResultCode(error);
  }
}

/** How many of this process's open files are the database. */
function timesOpen(): number {
  const { ino } = statSync(path);
  return readdirSync('/dev/fd').filter((name) => {
    try {
      return fstatSync(Number(name)).ino === ino;
    } catch {
      return false;
    }
  }).length;
}

const db = openSqlite(path, { readonly: false });
const journal = db.prepare('PRAGMA journal_mode = OFF').get<{ journal_mode: string }>();
db.exec("CREATE TABLE t(a UNIQUE, b); INSERT INTO t VALUES (1, NULL), (2, x'00ff');");
const select = db.prepare('SELECT a, b FROM t WHERE a = ?');
const unfinished = db.prepare('SELECT a FROM t ORDER BY a').iterate<{ a: number }>();
unfinished.next();

const openBefore = timesOpen();
const reader = openSqlite(path, { readonly: true });

const seen = {
  bun: process.versions.bun !== undefined,
  journal: journal?.journal_mode,
  missingRow: select.get(3) === undefined,
  row: { ...select.get<{ a: number; b: null }>(1) },
  blob: [...(select.get<{ b: Uint8Array }>(2)?.b ?? [])],
  largest: db.prepare('SELECT ? AS n').get<{ n: number }>(Number.MAX_SAFE_INTEGER)?.n,
  constraint: codeOf(() => db.exec('INSERT INTO t VALUES (1, 1)')),
  readonly: codeOf(() => reader.exec('INSERT INTO t VALUES (3, 3)')),
  missingFile: codeOf(() => openSqlite(join(directory, 'missing.sqlite'), { readonly: true })),
  openBefore,
  openAfter: 0,
  busy: undefined as unknown,
  notADatabase: undefined as unknown,
};
reader.close();
db.close();
seen.openAfter = timesOpen();

const holder = openSqlite(path, { readonly: false });
holder.exec('BEGIN EXCLUSIVE');
const waiter = openSqlite(path, { readonly: false });
waiter.exec('PRAGMA busy_timeout = 0');
seen.busy = codeOf(() => waiter.exec('BEGIN EXCLUSIVE'));
waiter.close();
holder.close();

const text = join(directory, 'text.sqlite');
writeFileSync(text, 'no database, but long enough to have a header'.repeat(20));
const wrong = openSqlite(text, { readonly: true });
seen.notADatabase = codeOf(() => wrong.prepare('SELECT * FROM sqlite_master').all());
wrong.close();

process.stdout.write(`${JSON.stringify(seen)}\n`);
