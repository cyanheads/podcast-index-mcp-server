/**
 * @fileoverview Starts a catalog build in a process of its own. The `mirror` commands and
 * the refresh schedule both build this way: SQLite blocks the thread it runs on for
 * minutes, and a separate process can be stopped at any point.
 * @module services/catalog/build/start-build
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { siblingModule } from '@/services/worker-client.js';
import { storePaths } from '../store-files.js';

/** Exit codes of the build process. */
export const BUILD_EXIT = { ok: 0, failed: 1, busy: 3 } as const;

export interface RunningBuild {
  /** How the process ended. Rejects when it could not be started. */
  readonly ended: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stop(signal: NodeJS.Signals): void;
}

/**
 * @param stdout Where the build's progress lines go. A server passes `ignore`, because its
 *   own stdout may be the protocol channel. Log records and the reason for a failure go to
 *   this process's stderr either way.
 */
export function startBuild(dataDir: string, stdout: 'ignore' | 'inherit'): RunningBuild {
  const child = spawn(
    process.execPath,
    [fileURLToPath(siblingModule('./build-process', import.meta.url))],
    {
      env: {
        ...process.env,
        PODCAST_INDEX_DATA_DIR: dataDir,
        /** The sort needs 3 GB, and the system's temporary directory may be small or in memory. */
        SQLITE_TMPDIR: storePaths(dataDir).buildDir,
      },
      stdio: ['ignore', stdout, 'inherit'],
    },
  );
  const { promise, resolve, reject } = Promise.withResolvers<Awaited<RunningBuild['ended']>>();
  child.once('error', reject);
  child.once('exit', (code, signal) => resolve({ code, signal }));
  return {
    ended: promise,
    stop: (signal) => {
      child.kill(signal);
    },
  };
}
