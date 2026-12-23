/**
 * @fileoverview The catalog's lifecycle commands, `podcast-index-mcp-server mirror
 * <init|refresh|verify>`. Compiled into `dist/` with the server, so an installed package
 * runs them under Node or Bun from any directory, against the same data directory.
 * @module services/catalog/build/mirror-cli
 */

import { dataDir } from '@/config/server-config.js';
import { openSqlite, SQLITE_CORRUPT, SQLITE_NOTADB, sqliteResultCode } from '../sqlite.js';
import { findOtherVersionStore, findReadyStore } from '../store-files.js';
import { BUILD_EXIT, startBuild } from './start-build.js';

/** Process exit codes: success, an operational failure, a usage error. */
const EXIT = { ok: 0, failed: 1, usage: 2 } as const;

const USAGE = `Usage: podcast-index-mcp-server mirror <init|refresh|verify>

  init     Download the Podcast Index catalog and build the local store: a 1.9 GB download and 13 GB of free disk. Stops early when the store already holds the newest snapshot, and resumes an interrupted download.
  refresh  The same, under the name a scheduler uses. The store in use keeps serving until the new one is ready.
  verify   Print the store's snapshot date, show count and file, and check it for damage. Exits 1 when there is no store, or it is damaged or was built for another version.

The store is in PODCAST_INDEX_DATA_DIR, or $XDG_DATA_HOME/podcast-index-mcp-server (~/.local/share when XDG_DATA_HOME is unset, empty, or relative).
`;

const BUILD_COMMAND =
  '"npx -y @cyanheads/podcast-index-mcp-server mirror init", or for a container with "docker exec <container> bun dist/index.js mirror init"';

const print = (line: string) => process.stdout.write(`${line}\n`);
const printError = (line: string) => process.stderr.write(`${line}\n`);

/** Runs a build in its own process and passes it the signals sent to this one. */
async function build(directory: string): Promise<number> {
  const running = startBuild(directory, 'inherit');
  const pass = (signal: NodeJS.Signals) => running.stop(signal);
  process.on('SIGINT', pass);
  process.on('SIGTERM', pass);
  try {
    const { code, signal } = await running.ended;
    if (signal) {
      printError(
        `The build was stopped by ${signal}. The catalog in use, if any, is unchanged, and running the command again resumes an unfinished download.`,
      );
    }
    return code === BUILD_EXIT.ok ? EXIT.ok : EXIT.failed;
  } finally {
    process.off('SIGINT', pass);
    process.off('SIGTERM', pass);
  }
}

/** What SQLite finds wrong with a store. Covers the full-text index, which checks itself as part of the pragma. */
function findDamage(path: string): string[] {
  const db = openSqlite(path, { readonly: true });
  try {
    return db
      .prepare('PRAGMA integrity_check')
      .all<{ integrity_check: string }>()
      .map((row) => row.integrity_check)
      .filter((row) => row !== 'ok');
  } catch (error) {
    /** Damage in the wrong place stops the check itself. */
    const code = sqliteResultCode(error);
    if (error instanceof Error && (code === SQLITE_CORRUPT || code === SQLITE_NOTADB)) {
      return [error.message];
    }
    throw error;
  } finally {
    db.close();
  }
}

function verify(directory: string): number {
  const store = findReadyStore(directory);
  if (!store) {
    const otherVersion = findOtherVersionStore(directory);
    printError(
      otherVersion
        ? `The catalog of ${otherVersion.snapshot_date} was built for another version of this server. Build it again with ${BUILD_COMMAND}.`
        : `There is no catalog this version can read. Build one with ${BUILD_COMMAND}.`,
    );
    return EXIT.failed;
  }
  print(`snapshot:  ${store.pointer.snapshot_date}`);
  print(`shows:     ${store.pointer.shows.toLocaleString('en-US')}`);
  print(`built:     ${store.pointer.built_at}`);
  print(`file:      ${store.path}`);
  print('Checking the file for damage. This can take several minutes.');
  const damage = findDamage(store.path);
  if (damage.length === 0) {
    print('integrity: ok');
    return EXIT.ok;
  }
  print(`integrity: ${damage.join('; ')}`);
  printError(`The catalog is damaged. Delete that file and build it again with ${BUILD_COMMAND}.`);
  return EXIT.failed;
}

const ACTIONS = { init: build, refresh: build, verify } as const;

function isAction(name: string | undefined): name is keyof typeof ACTIONS {
  return name !== undefined && Object.hasOwn(ACTIONS, name);
}

/**
 * Runs `mirror <action>`.
 * @param argv The arguments after `mirror`.
 * @returns The process exit code: 0 on success, 1 when a build or check fails or a build is
 *   already running, 2 on a usage error.
 */
export async function runMirrorCli(argv: readonly string[]): Promise<number> {
  const [action, ...extra] = argv;
  if (!isAction(action) || extra.length > 0) {
    process.stderr.write(USAGE);
    return EXIT.usage;
  }
  try {
    const directory = dataDir();
    /** First, because a desktop client may resolve `XDG_DATA_HOME` differently from this terminal. */
    print(`data directory: ${directory}`);
    return await ACTIONS[action](directory);
  } catch (error) {
    printError(error instanceof Error ? error.message : String(error));
    return EXIT.failed;
  }
}
