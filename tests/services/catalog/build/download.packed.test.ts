/**
 * @fileoverview The catalog's downloads from a host that packs what it sends, over a real
 * connection on the loopback interface, since who unpacks a body depends on the runtime.
 * @module tests/services/catalog/build/download.packed.test
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import {
  type DownloadContext,
  downloadArchive,
  downloadDailyFile,
  inspectArchive,
} from '@/services/catalog/build/download.js';
import { createPublicFetch } from '@/services/public-fetch.js';
import { CatalogHost, serveCatalogHost } from '../../../helpers/catalog-host.js';
import { mcpRejectionOf } from '../../../helpers/failures.js';
import { skipRetryWaits } from '../../../helpers/retry-waits.js';
import { temporaryDirectory } from '../../../helpers/temporary-directory.js';

/** Itself gzip, as the real one is, and no coding of the answer it comes in. */
const ARCHIVE = gzipSync(
  Uint32Array.from({ length: 50_000 }, (_, i) => Math.imul(i + 1, 0x9e3779b1)),
);
const NAME = 'lookalike_feeds_all.csv';
const PATH = `/${NAME}`;
const TEXT = Array.from({ length: 5_000 }, (_, i) => `${i},${i * i},copy,é`).join('\n');

let host: CatalogHost;
let context: DownloadContext;

beforeEach(async () => {
  host = new CatalogHost({
    archive: ARCHIVE,
    etag: '"v1"',
    lastModified: 'Sun, 20 Dec 2026 00:10:00 GMT',
  });
  const served = await serveCatalogHost(host);
  onTestFinished(() => served.close());
  const publicFetch = createPublicFetch({ rejectPrivateIPs: false });
  context = {
    buildDir: temporaryDirectory(),
    fetch: (url, init) => publicFetch(new URL(new URL(url).pathname, served.origin), init),
    report: () => {},
  };
});

const saved = (name: string) => readFileSync(join(context.buildDir, name));

/** Serves the daily file packed, each time as the next of these bodies. The last one stays. */
function pack(coding: string, ...bodies: Buffer[]): void {
  host.files.set(PATH, () => {
    const body = (bodies.length > 1 ? bodies.shift() : bodies[0]) as Buffer;
    return new Response(new Uint8Array(body), {
      headers: { 'content-encoding': coding, 'content-length': String(body.byteLength) },
    });
  });
}

describe('a daily file', () => {
  it.each([
    ['gzip', gzipSync(TEXT)],
    ['br', brotliCompressSync(TEXT)],
  ])('packed with %s is saved plain, and its length is not compared', async (coding, body) => {
    pack(coding, body);
    await downloadDailyFile(context, NAME);
    expect(saved(NAME).toString()).toBe(TEXT);
    expect(host.requests).toHaveLength(1);
    expect(host.requests[0]?.encoding).toMatch(/\bgzip\b/);
  });

  it('whose packed form is damaged is asked for again', async () => {
    skipRetryWaits();
    const damaged = Buffer.from(gzipSync(TEXT)).fill(0xff, 1_000);
    pack('gzip', damaged, gzipSync(TEXT));
    await downloadDailyFile(context, NAME);
    expect(saved(NAME).toString()).toBe(TEXT);
    expect(host.requests).toHaveLength(2);

    pack('gzip', damaged);
    const error = await mcpRejectionOf(downloadDailyFile(context, NAME));
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(host.requests).toHaveLength(7);
  });
});

describe('the archive', () => {
  it('is asked for as it is and saved byte for byte, whole or resumed', async () => {
    const remote = await inspectArchive(context);
    expect(remote.sizeBytes).toBe(ARCHIVE.byteLength);
    const { path } = await downloadArchive(context, remote);
    expect(readFileSync(path).equals(ARCHIVE)).toBe(true);

    writeFileSync(path, ARCHIVE.subarray(0, 1_234));
    await downloadArchive(context, remote);
    expect(readFileSync(path).equals(ARCHIVE)).toBe(true);
    expect(host.downloads).toEqual(['all', 'bytes=1234-']);
    // Node says it twice when it asks for a range.
    for (const { encoding } of host.requests) expect(encoding).toMatch(/^identity(, identity)?$/);
  });
});
