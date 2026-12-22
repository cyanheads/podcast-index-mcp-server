/**
 * @fileoverview The process that builds the catalog, started by `startBuild`. It installs no
 * signal handlers: SIGTERM and SIGINT end it at once, which is safe at every step, while a
 * handler would wait for the statement that is blocking the thread.
 * @module services/catalog/build/build-process
 */

import { writeSync } from 'node:fs';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { dataDir } from '@/config/server-config.js';
import { createPublicFetch } from '@/services/public-fetch.js';
import { CatalogBuilder } from './catalog-builder.js';
import { BUILD_EXIT } from './start-build.js';

/** Synchronous, because a buffered line would wait out the minutes this thread is blocked. */
const print = (line: string) => writeSync(1, `${line}\n`);
const printError = (line: string) => writeSync(2, `${line}\n`);

async function run(): Promise<number> {
  const result = await new CatalogBuilder({
    dataDir: dataDir(),
    fetch: createPublicFetch({ rejectPrivateIPs: true }),
    report: print,
  }).build();
  if (result.outcome === 'busy') {
    const { state } = result;
    printError(
      state
        ? `A catalog build is already running: ${state.step}, started ${state.started_at}.`
        : 'A catalog build is already running.',
    );
    return BUILD_EXIT.busy;
  }
  const { shows, snapshot_date: snapshotDate } = result.pointer;
  const catalog = `the ${snapshotDate} snapshot with ${shows.toLocaleString('en-US')} shows`;
  print(
    result.outcome === 'current'
      ? `Nothing to do: the catalog is already ${catalog}, the newest there is.`
      : `Done. The catalog is ${catalog}.`,
  );
  return BUILD_EXIT.ok;
}

let exitCode: number;
try {
  /** Retries and failures only: the printed lines already say how far the build is. */
  await logger.initialize('warning', 'stdio');
  exitCode = await run();
} catch (error) {
  printError(`The catalog build failed: ${error instanceof Error ? error.message : String(error)}`);
  exitCode = BUILD_EXIT.failed;
}
await logger.close();
process.exit(exitCode);
