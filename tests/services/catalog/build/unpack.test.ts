/**
 * @fileoverview Unpacking the archive: the one database in it comes out whole, and anything
 * wrong with the archive's own data is told apart from a failure of this machine's disk.
 * @module tests/services/catalog/build/unpack.test
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { beforeEach, describe, expect, it } from 'vitest';
import { BAD_ARCHIVE, unpackArchive } from '@/services/catalog/build/unpack.js';
import { packArchive } from '../../../helpers/source-catalog.js';
import { temporaryDirectory } from '../../../helpers/temporary-directory.js';

/** Bytes that gzip cannot shrink away, so cutting the archive cuts the database. */
const DATABASE = Buffer.from(
  Uint32Array.from({ length: 50_000 }, (_, i) => Math.imul(i + 1, 0x9e3779b1)).buffer,
);

let directory: string;
let output: string;
beforeEach(() => {
  directory = temporaryDirectory();
  output = join(directory, 'source.db');
});

function unpack(archive: Uint8Array, outputPath = output): Promise<void> {
  const path = join(directory, 'archive.tgz');
  writeFileSync(path, archive);
  return unpackArchive(path, outputPath);
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => {
      throw new Error('The archive was unpacked.');
    },
    (error: unknown) => error,
  );
}

describe('a good archive', () => {
  it('gives up its database whole', async () => {
    await unpack(await packArchive({ 'podcastindex_feeds.db': DATABASE }));
    expect(readFileSync(output).equals(DATABASE)).toBe(true);
  });

  it('may call it anything, and hold other files before and after it', async () => {
    await unpack(
      await packArchive({
        'README.txt': 'About this export.',
        'latest.db': { linkTo: 'weekly export (3).db' },
        './weekly export (3).db': DATABASE,
        'podcasts.db.sha256': 'x'.repeat(100_000),
      }),
    );
    expect(readFileSync(output).equals(DATABASE)).toBe(true);
  });
});

describe('a bad archive', () => {
  const damaged = 'its data is damaged or cut short';
  const cases: [name: string, detail: string, make: (whole: Buffer) => Promise<Buffer> | Buffer][] =
    [
      [
        'has a damaged middle',
        damaged,
        (whole) => {
          const copy = Buffer.from(whole);
          return copy.fill(0x55, copy.length >> 1, (copy.length >> 1) + 5_000);
        },
      ],
      ['is cut short', damaged, (whole) => whole.subarray(0, whole.length - 10_000)],
      [
        'holds a tar that is cut short',
        damaged,
        (whole) => gzipSync(gunzipSync(whole).subarray(0, 100_000)),
      ],
      ['is no archive', damaged, () => Buffer.from('<html>Down for maintenance</html>')],
      ['is empty', damaged, () => Buffer.alloc(0)],
      ['holds nothing', 'it holds no database', () => gzipSync(Buffer.alloc(1_024))],
      [
        'holds no database',
        'it holds no database',
        () => packArchive({ 'README.txt': 'Sorry.', 'feeds.csv': 'id\n1\n' }),
      ],
      [
        'holds two databases',
        'it holds more than one database',
        () => packArchive({ 'a.db': DATABASE, 'b.db': DATABASE }),
      ],
    ];

  it.each(cases)('is refused when it %s', async (_name, detail, make) => {
    const error = await failureOf(
      unpack(await make(await packArchive({ 'podcastindex_feeds.db': DATABASE }))),
    );
    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: BAD_ARCHIVE },
      message: `The downloaded archive could not be unpacked: ${detail}. It was discarded, so the next build downloads it again.`,
    });
  });
});

describe('a file-system error', () => {
  it('is thrown as it is, since it says nothing about the archive', async () => {
    const archive = await packArchive({ 'podcastindex_feeds.db': DATABASE });
    for (const [outputPath, code] of [
      [join(directory, 'missing', 'source.db'), 'ENOENT'],
      [directory, 'EISDIR'],
    ] as const) {
      const error = await failureOf(unpack(archive, outputPath));
      expect(error).not.toBeInstanceOf(McpError);
      expect(error).toMatchObject({ code });
    }
  });

  it('is what a missing archive is', async () => {
    const error = await failureOf(unpackArchive(join(directory, 'missing.tgz'), output));
    expect(error).not.toBeInstanceOf(McpError);
    expect(error).toMatchObject({ code: 'ENOENT' });
  });
});
