/**
 * @fileoverview The files that say which store is live and what a build is doing: what counts
 * as a store the server can open, and who holds the build lock.
 * @module tests/services/catalog/store-files.test
 */

import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { SCHEMA_VERSION } from '@/services/catalog/schema.js';
import {
  acquireBuildLock,
  BUILD_STEPS,
  type BuildLock,
  clearBuildState,
  findOtherVersionStore,
  findReadyStore,
  isBuildRunning,
  readBuildState,
  readBuildStatus,
  readJsonFile,
  readPointer,
  type StorePointer,
  storePaths,
  writeBuildState,
  writeJsonFile,
  writePointer,
} from '@/services/catalog/store-files.js';
import { temporaryDirectory } from '../../helpers/temporary-directory.js';

let dataDir: string;
beforeEach(() => {
  dataDir = temporaryDirectory();
});

const pointer: StorePointer = {
  schema: SCHEMA_VERSION,
  file: 'catalog-2026-12-19-0a1b2c3d.sqlite',
  snapshot_date: '2026-12-19',
  shows: 200,
  built_at: '2026-12-20T06:00:00.000Z',
};

function takeLock(): BuildLock {
  const lock = acquireBuildLock(dataDir);
  if (!lock) throw new Error('The build lock was held.');
  return lock;
}

describe('the paths', () => {
  it('keep everything but the stores and the pointer in build/', () => {
    expect(storePaths('/data')).toEqual({
      buildDir: '/data/build',
      lock: '/data/build/lock.sqlite',
      pointer: '/data/current.json',
      state: '/data/build/state.json',
    });
  });
});

describe('a JSON file', () => {
  const schema = z.object({ n: z.number() });

  it('is read through its schema', () => {
    const path = join(dataDir, 'n.json');
    writeJsonFile(path, { n: 1 });
    expect(readFileSync(path, 'utf8')).toBe('{"n":1}\n');
    expect(readJsonFile(path, schema)).toEqual({ n: 1 });
  });

  it.each([
    ['is empty', ''],
    ['stops half way', '{"n":'],
    ['holds something else', '{"n":"1"}'],
  ])('reads as nothing when it %s', (_name, text) => {
    const path = join(dataDir, 'n.json');
    writeFileSync(path, text);
    expect(readJsonFile(path, schema)).toBeUndefined();
  });

  it('reads as nothing when it is missing, and throws when it cannot be read', () => {
    expect(readJsonFile(join(dataDir, 'missing.json'), schema)).toBeUndefined();
    expect(() => readJsonFile(dataDir, schema)).toThrow(/EISDIR/);
  });

  it('is replaced whole, so a reader that has it open still reads the old content', () => {
    const path = join(dataDir, 'n.json');
    writeJsonFile(path, { n: 1 });
    const open = openSync(path, 'r');
    try {
      writeJsonFile(path, { n: 2 });
      expect(readFileSync(open, 'utf8')).toBe('{"n":1}\n');
    } finally {
      closeSync(open);
    }
    expect(readJsonFile(path, schema)).toEqual({ n: 2 });
    expect(readdirSync(dataDir)).toEqual(['n.json']);
  });
});

describe('current.json', () => {
  it('makes a store ready when it names a file that exists', () => {
    writeFileSync(join(dataDir, pointer.file), '');
    writePointer(dataDir, pointer);
    expect(JSON.parse(readFileSync(join(dataDir, 'current.json'), 'utf8'))).toEqual(pointer);
    expect(findReadyStore(dataDir)).toEqual({ path: join(dataDir, pointer.file), pointer });
  });

  it.each([
    ['a newer schema version', { schema: SCHEMA_VERSION + 1 }],
    ['an older schema version', { schema: SCHEMA_VERSION - 1 }],
    ['no shows', { shows: 0 }],
  ])('is readable but makes nothing ready with %s', (_name, change) => {
    writeFileSync(join(dataDir, pointer.file), '');
    writePointer(dataDir, { ...pointer, ...change });
    expect(readPointer(dataDir)).toEqual({ ...pointer, ...change });
    expect(findReadyStore(dataDir)).toBeUndefined();
  });

  it('names a store built for another version, older or newer, while its file and its shows are there', () => {
    expect(findOtherVersionStore(dataDir)).toBeUndefined();
    writePointer(dataDir, { ...pointer, schema: SCHEMA_VERSION - 1 });
    expect(findOtherVersionStore(dataDir)).toBeUndefined();
    writeFileSync(join(dataDir, pointer.file), '');
    for (const schema of [SCHEMA_VERSION - 1, SCHEMA_VERSION + 1]) {
      writePointer(dataDir, { ...pointer, schema });
      expect(findOtherVersionStore(dataDir), `${schema}`).toEqual({ ...pointer, schema });
      writePointer(dataDir, { ...pointer, schema, shows: 0 });
      expect(findOtherVersionStore(dataDir), `${schema}`).toBeUndefined();
    }
    writePointer(dataDir, pointer);
    expect(findOtherVersionStore(dataDir)).toBeUndefined();
  });

  it('makes nothing ready when the store is gone, or there is no pointer or directory', () => {
    writePointer(dataDir, pointer);
    expect(readPointer(dataDir)).toEqual(pointer);
    expect(findReadyStore(dataDir)).toBeUndefined();
    rmSync(join(dataDir, 'current.json'));
    expect(readPointer(dataDir)).toBeUndefined();
    expect(findReadyStore(dataDir)).toBeUndefined();
    expect(findReadyStore(join(dataDir, 'missing'))).toBeUndefined();
  });

  it.each([
    ['a file outside the directory', { file: '../catalog-2026-12-19-0a1b2c3d.sqlite' }],
    ['a file in a subdirectory', { file: 'catalog-a/b.sqlite' }],
    ['a file that is no store', { file: 'state.json' }],
    ['a date that does not exist', { snapshot_date: '2026-02-30' }],
    ['a time that is no time', { built_at: 'yesterday' }],
    ['a negative count', { shows: -1 }],
    ['a missing field', { shows: undefined }],
  ])('is not a pointer with %s', (_name, change) => {
    writeFileSync(join(dataDir, 'current.json'), JSON.stringify({ ...pointer, ...change }));
    expect(readPointer(dataDir)).toBeUndefined();
  });
});

describe('the build state', () => {
  beforeEach(() => mkdirSync(join(dataDir, 'build')));

  it('goes through every step and is gone after a success', () => {
    for (const step of BUILD_STEPS) {
      const state = { step, started_at: '2026-12-20T06:00:00.000Z' };
      writeBuildState(dataDir, state);
      expect(readBuildState(dataDir)).toEqual(state);
    }
    clearBuildState(dataDir);
    expect(readBuildState(dataDir)).toBeUndefined();
    expect(readdirSync(join(dataDir, 'build'))).toEqual([]);
    expect(() => clearBuildState(dataDir)).not.toThrow();
  });

  it('is nothing when it names a step this version does not have', () => {
    writeFileSync(
      join(dataDir, 'build', 'state.json'),
      '{"step":"resting","started_at":"2026-12-20T06:00:00.000Z"}',
    );
    expect(readBuildState(dataDir)).toBeUndefined();
  });
});

describe('the build lock', () => {
  it('is held by one build at a time', () => {
    const lock = takeLock();
    expect(acquireBuildLock(dataDir)).toBeUndefined();
    lock.release();
    takeLock().release();
  });

  it('is seen by others while it is held, without disturbing it', () => {
    expect(isBuildRunning(dataDir)).toBe(false);
    const lock = takeLock();
    expect(isBuildRunning(dataDir)).toBe(true);
    expect(isBuildRunning(dataDir)).toBe(true);
    lock.release();
    expect(isBuildRunning(dataDir)).toBe(false);
  });

  it('creates the directories it needs', () => {
    dataDir = join(dataDir, 'not', 'there', 'yet');
    takeLock().release();
    expect(readdirSync(dataDir)).toEqual(['build']);
  });

  it('is refused at the start when the directory the store ends up in is read-only', () => {
    mkdirSync(join(dataDir, 'build'));
    chmodSync(dataDir, 0o555);
    onTestFinished(() => chmodSync(dataDir, 0o755));
    expect(() => acquireBuildLock(dataDir)).toThrow(/EACCES/);
    expect(existsSync(storePaths(dataDir).lock)).toBe(false);
  });
});

describe('the build status', () => {
  const state = { step: 'loading', started_at: '2026-12-20T06:00:00.000Z' } as const;

  it('is none before the first build and after a successful one', () => {
    expect(readBuildStatus(dataDir)).toEqual({ build: 'none' });
    takeLock().release();
    expect(readBuildStatus(dataDir)).toEqual({ build: 'none' });
  });

  it('is running while the lock is held, with the step once there is one', () => {
    const lock = takeLock();
    expect(readBuildStatus(dataDir)).toEqual({ build: 'running' });
    writeBuildState(dataDir, state);
    expect(readBuildStatus(dataDir)).toEqual({ build: 'running', state });
    lock.release();
  });

  it('is failed when a state was left behind and nobody holds the lock', () => {
    const lock = takeLock();
    writeBuildState(dataDir, state);
    lock.release();
    expect(readBuildStatus(dataDir)).toEqual({ build: 'failed', state });
    writeBuildState(dataDir, { ...state, error: 'The disk is full.' });
    expect(readBuildStatus(dataDir)).toEqual({
      build: 'failed',
      state: { ...state, error: 'The disk is full.' },
    });
  });
});
