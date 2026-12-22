/**
 * @fileoverview One synchronous SQLite interface over `bun:sqlite` and `node:sqlite`. It
 * covers what the two do differently: a missing row, driver options, how an error reports
 * its result code, and what `close()` leaves open.
 * @module services/catalog/sqlite
 */

/** What a statement binds, by position, and what a column reads back as. Neither driver binds a boolean on both runtimes. */
export type SqliteValue = string | number | null | Uint8Array;

/**
 * A prepared statement. Each reads rows as plain objects keyed by column name, typed by the
 * caller, who wrote the SQL. An integer past 2^53 must be kept out by that SQL: Node throws
 * on one and Bun rounds it.
 */
export interface SqliteStatement {
  all<Row>(...params: SqliteValue[]): Row[];
  /** The first row, or `undefined` when there is none. */
  get<Row>(...params: SqliteValue[]): Row | undefined;
  /** Rows one at a time. The statement cannot be run again until the iteration ends. */
  iterate<Row>(...params: SqliteValue[]): IterableIterator<Row>;
  run(...params: SqliteValue[]): void;
}

export interface SqliteDatabase {
  /** Finalizes every statement and releases the file. */
  close(): void;
  /** Runs one or more statements that take no parameters. */
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
}

export interface OpenSqliteOptions {
  /** Refuse writes, and refuse to create the file. */
  readonly: boolean;
}

type OpenSqlite = (path: string, options: OpenSqliteOptions) => SqliteDatabase;

/** What both drivers' statements offer once `get` is settled. */
interface DriverStatement {
  all(...params: SqliteValue[]): unknown[];
  get(...params: SqliteValue[]): unknown;
  iterate(...params: SqliteValue[]): Iterable<unknown>;
  run(...params: SqliteValue[]): unknown;
}

function wrapStatement(statement: DriverStatement): SqliteStatement {
  return {
    all: <Row>(...params: SqliteValue[]) => statement.all(...params) as Row[],
    /** Bun answers `null` for no row, Node `undefined`. */
    get: <Row>(...params: SqliteValue[]) => (statement.get(...params) ?? undefined) as Row,
    iterate: <Row>(...params: SqliteValue[]) =>
      statement.iterate(...params)[Symbol.iterator]() as IterableIterator<Row>,
    run: (...params) => {
      statement.run(...params);
    },
  };
}

async function loadBunDriver(): Promise<OpenSqlite> {
  const { Database } = await import('bun:sqlite');
  return (path, { readonly }) => {
    /** `strict` makes a missing parameter an error instead of a silent NULL. */
    const db = new Database(
      path,
      readonly ? { readonly, strict: true } : { create: true, readwrite: true, strict: true },
    );
    /**
     * Bun's `close()` leaves the file open until every statement is finalized, which would
     * keep a deleted store's disk space in use. Held weakly, so a statement prepared for one
     * call can still be collected.
     */
    const statements = new Set<WeakRef<{ finalize(): void }>>();
    const collected = new FinalizationRegistry<WeakRef<{ finalize(): void }>>((ref) =>
      statements.delete(ref),
    );
    return {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => {
        const statement = db.prepare(sql);
        const ref = new WeakRef(statement);
        statements.add(ref);
        collected.register(statement, ref);
        return wrapStatement(statement);
      },
      close: () => {
        for (const ref of statements) ref.deref()?.finalize();
        statements.clear();
        db.close();
      },
    };
  };
}

async function loadNodeDriver(): Promise<OpenSqlite> {
  const { DatabaseSync } = await import('node:sqlite');
  return (path, { readonly }) => {
    /** Defensive mode, on by default in newer Node, ignores `PRAGMA journal_mode = OFF`. */
    const db = new DatabaseSync(path, { readOnly: readonly, defensive: false });
    return {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => wrapStatement(db.prepare(sql)),
      close: () => db.close(),
    };
  };
}

/** Opens a database file. A connection that may write creates the file when it is missing. */
export const openSqlite: OpenSqlite = process.versions.bun
  ? await loadBunDriver()
  : await loadNodeDriver();

/** SQLite result codes this server branches on. */
export const SQLITE_BUSY = 5;
export const SQLITE_CORRUPT = 11;
export const SQLITE_NOTADB = 26;

/** The primary SQLite result code of a driver's error, or `undefined` for any other error. */
export function sqliteResultCode(error: unknown): number | undefined {
  if (!(error instanceof Error)) return;
  /** Node names it `errcode`, Bun `errno`; a file-system error also has an `errno`, always negative. */
  const { errcode, errno } = error as { errcode?: unknown; errno?: unknown };
  const code = errcode ?? errno;
  return typeof code === 'number' && code > 0 ? code & 0xff : undefined;
}
