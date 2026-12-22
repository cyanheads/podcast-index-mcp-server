/**
 * @fileoverview Compiles the server as a release does, into a temporary directory, and runs it
 * under Bun and under Node. Nothing it starts outlives the test, can write to the user's own
 * directories, or reaches the internet.
 * @module tests/helpers/compiled-server
 */

import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, symlinkSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { onTestFinished } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Absolute path of a file in `tests/fixtures/`. */
export const fixture = (name: string) => join(ROOT, 'tests', 'fixtures', name);

/**
 * Compiles `src/` into `<directory>/dist`, with what the compiled code expects around it.
 * @returns The path of `dist`.
 */
export async function compileServer(directory: string): Promise<string> {
  const dist = join(directory, 'dist');
  const run = (tool: string, ...args: string[]) =>
    promisify(execFile)(
      join(ROOT, 'node_modules', '.bin', tool),
      ['-p', 'tsconfig.build.json', '--outDir', dist, ...args],
      { cwd: ROOT },
    );
  /** A type error is for the type check to report. The code is written all the same. */
  await run('tsc', '--tsBuildInfoFile', join(directory, 'tsbuildinfo')).catch((error: unknown) => {
    if (!existsSync(join(dist, 'index.js'))) throw error;
  });
  await run('tsc-alias');
  copyFileSync(join(ROOT, 'package.json'), join(directory, 'package.json'));
  cpSync(join(ROOT, 'skills'), join(directory, 'skills'), { recursive: true });
  symlinkSync(join(ROOT, 'node_modules'), join(directory, 'node_modules'));
  return dist;
}

export type RuntimeName = 'bun' | 'node';

/**
 * The runtime's executable. `bun run` puts a `node` first on the `PATH` that is Bun, so each
 * candidate is asked what it is.
 */
function findRuntime(name: RuntimeName): string {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    const path = join(directory, name);
    if (!existsSync(path)) continue;
    const version = execFileSync(path, ['-p', 'process.versions.bun ?? "none"'], {
      encoding: 'utf8',
    });
    if ((version.trim() === 'none') === (name === 'node')) return path;
  }
  throw new Error(`These tests need ${name} on the PATH.`);
}

const runtimes = new Map<RuntimeName, string>();
function runtimePath(name: RuntimeName): string {
  const path = runtimes.get(name) ?? findRuntime(name);
  runtimes.set(name, path);
  return path;
}

export interface ProcessOptions {
  env?: Record<string, string>;
  /** The process's working directory, home and log directory. */
  home: string;
  /**
   * Loads the `offline` fixture first, which sends requests for the catalog host to this
   * origin and has its name resolve to `address`.
   */
  offline?: { address: string; origin: string };
}

export interface ProcessEnd {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export class TestProcess {
  /** Resolves once the process and every process it handed its output to are gone. */
  readonly ended: Promise<ProcessEnd>;
  /** Complete lines of stdout so far. */
  readonly lines: string[] = [];
  stderr = '';
  readonly #child: ChildProcess;
  readonly #waiting = new Set<() => void>();
  #end: ProcessEnd | undefined;

  constructor(child: ChildProcess) {
    this.#child = child;
    if (child.stdout) {
      createInterface({ input: child.stdout }).on('line', (line) => {
        this.lines.push(line);
        for (const check of this.#waiting) check();
      });
    }
    child.stderr?.setEncoding('utf8').on('data', (text: string) => {
      this.stderr += text;
      for (const check of this.#waiting) check();
    });
    this.ended = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => {
        this.#end = { code, signal };
        for (const check of this.#waiting) check();
        resolve(this.#end);
      });
    });
  }

  get pid(): number {
    if (this.#child.pid === undefined) throw new Error('The process was not started.');
    return this.#child.pid;
  }

  get isRunning(): boolean {
    return this.#end === undefined;
  }

  kill(signal: NodeJS.Signals): void {
    this.#child.kill(signal);
  }

  /** Writes to stdin. */
  write(text: string): void {
    this.#child.stdin?.write(text);
  }

  /** Waits until stdout has a line that starts like this. Rejects when the process ends without one. */
  async printed(start: string): Promise<string> {
    return await new Promise((resolve, reject) => {
      const check = () => {
        const line = this.lines.find((candidate) => candidate.startsWith(start));
        if (line === undefined && this.#end === undefined) return;
        this.#waiting.delete(check);
        if (line !== undefined) resolve(line);
        else {
          reject(
            new Error(
              `The process ended (${JSON.stringify(this.#end)}) and never printed "${start}".\n${this.lines.join('\n')}\n${this.stderr}`,
            ),
          );
        }
      };
      this.#waiting.add(check);
      check();
    });
  }

  /**
   * Waits until something outside the process is true, looking again whenever the event loop
   * turns. Rejects when the process ends first.
   */
  async until(condition: () => boolean): Promise<void> {
    while (!condition()) {
      if (this.#end) {
        throw new Error(`The process ended (${JSON.stringify(this.#end)}).\n${this.stderr}`);
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}

/**
 * Starts a script. Whatever still runs at the end of the test is killed, and so is every
 * process it started: a build whose parent was killed would otherwise go on alone.
 */
export function startProcess(
  runtime: RuntimeName,
  args: readonly string[],
  { env, home, offline }: ProcessOptions,
): TestProcess {
  const child = spawn(runtimePath(runtime), args, {
    cwd: home,
    env: {
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      HOME: home,
      XDG_DATA_HOME: join(home, 'share'),
      LOGS_DIR: join(home, 'logs'),
      NODE_ENV: 'production',
      ...(offline && {
        TEST_CATALOG_ORIGIN: offline.origin,
        TEST_CATALOG_ADDRESS: offline.address,
        ...(runtime === 'bun'
          ? { BUN_OPTIONS: `--preload=${fixture('offline.ts')}` }
          : { NODE_OPTIONS: `--import=${fixture('offline.ts')}` }),
      }),
      ...env,
    },
    /** Makes it the leader of a process group, which can be killed as one. */
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  onTestFinished(() => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      /** Everything in the group has ended already. macOS says `EPERM` until the last is reaped. */
      if (!['EPERM', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  });
  return new TestProcess(child);
}
