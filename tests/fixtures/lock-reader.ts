/**
 * @fileoverview A process that reads the build lock's database: `lock-reader.ts <path>` keeps
 * reading until it is killed, and `lock-reader.ts <path> <pid>` watches until another process
 * waits to take the lock, then kills the reader with that process ID. Each prints a line once
 * it is under way.
 * @module tests/fixtures/lock-reader
 */

/** Imported by URL: Node runs this file as it is, and would not find `sqlite.js`. */
const { openSqlite, SQLITE_BUSY, sqliteResultCode } = (await import(
  new URL('../../src/services/catalog/sqlite.ts', import.meta.url).href
)) as typeof import('@/services/catalog/sqlite.js');

const [path = '', reader] = process.argv.slice(2);
const READ = 'SELECT count(*) FROM sqlite_master';

/** Whether the database turns this new reader away, as it does while someone waits for the exclusive lock. */
function isTurnedAway(): boolean {
  const probe = openSqlite(path, { readonly: true });
  try {
    probe.exec('PRAGMA busy_timeout = 0');
    probe.prepare(READ).get();
    return false;
  } catch (error) {
    if (sqliteResultCode(error) === SQLITE_BUSY) return true;
    throw error;
  } finally {
    probe.close();
  }
}

if (reader === undefined) {
  const db = openSqlite(path, { readonly: true });
  db.exec('BEGIN');
  db.prepare(READ).get();
  process.stdout.write('reading\n');
  setInterval(() => db, 60_000);
} else {
  if (isTurnedAway()) throw new Error('The lock was taken before the test began.');
  process.stdout.write('watching\n');
  while (!isTurnedAway());
  process.kill(Number(reader), 'SIGKILL');
}
