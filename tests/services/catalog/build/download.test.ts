/**
 * @fileoverview The download of the three source files: what is asked of the host, what a
 * later run can resume, and what counts as a whole file. The network is faked at the global
 * `fetch`, under the server's own `createPublicFetch`.
 * @module tests/services/catalog/build/download.test
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createFetchMock } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type DownloadContext,
  discardArchive,
  downloadArchive,
  downloadDailyFile,
  inspectArchive,
  type RemoteArchive,
  resumableBytes,
} from '@/services/catalog/build/download.js';
import { createPublicFetch, USER_AGENT } from '@/services/public-fetch.js';
import { type ArchiveAnswer, CATALOG_ORIGIN, CatalogHost } from '../../../helpers/catalog-host.js';
import { skipRetryWaits } from '../../../helpers/retry-waits.js';
import { temporaryDirectory } from '../../../helpers/temporary-directory.js';

/** Two million bytes, no two thousand of them alike. */
const ARCHIVE = Buffer.from(
  Uint32Array.from({ length: 500_000 }, (_, i) => Math.imul(i + 1, 0x9e3779b1)).buffer,
);
const SIZE = 2_000_000;
/** Ten past midnight in UTC, and still the day before in the Americas. */
const LAST_MODIFIED = 'Sun, 20 Dec 2026 00:10:00 GMT';
const REMOTE: RemoteArchive = { etag: '"v1"', sizeBytes: SIZE, snapshotDate: '2026-12-20' };

const http = createFetchMock();
let host: CatalogHost;
let buildDir: string;
let lines: string[];
let context: DownloadContext;

beforeEach(() => {
  host = new CatalogHost({ archive: ARCHIVE, etag: '"v1"', lastModified: LAST_MODIFIED });
  buildDir = temporaryDirectory();
  lines = [];
  context = {
    buildDir,
    fetch: createPublicFetch({ rejectPrivateIPs: false }),
    report: (line) => lines.push(line),
  };
  http.route({
    match: ({ url }) => new URL(url).origin === CATALOG_ORIGIN,
    respond: (request) => host.respond(request),
  });
  http.install();
});
afterEach(() => {
  http.restore();
  http.reset();
});

const archivePath = () => join(buildDir, 'archive.tgz');
const saved = () => readFileSync(archivePath());

/** What an earlier run left behind. */
function leavePartial(bytes: Uint8Array, state?: string): void {
  writeFileSync(archivePath(), bytes);
  if (state !== undefined) writeFileSync(join(buildDir, 'archive.json'), state);
}

async function failureOf(promise: Promise<unknown>): Promise<McpError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (error instanceof McpError) return error;
  throw new Error('Expected an McpError.', { cause: error });
}

describe('inspectArchive', () => {
  it('asks for the headers alone, as this application, and reads the UTC date', async () => {
    await expect(inspectArchive(context)).resolves.toEqual(REMOTE);
    expect(host.requests).toEqual([
      {
        encoding: 'identity',
        ifRange: null,
        method: 'HEAD',
        path: '/podcastindex_feeds.db.tgz',
        range: null,
        userAgent: USER_AGENT,
      },
    ]);
  });

  it('does without an ETag', async () => {
    host.upload = { archive: ARCHIVE, lastModified: LAST_MODIFIED };
    await expect(inspectArchive(context)).resolves.toEqual({
      sizeBytes: SIZE,
      snapshotDate: '2026-12-20',
    });
  });

  it('tries again while the host is failing, waiting longer each time', async () => {
    const waits = skipRetryWaits();
    host.headFailures.push(503, 502, 504);
    await expect(inspectArchive(context)).resolves.toEqual(REMOTE);
    expect(host.requests).toHaveLength(4);
    expect(waits).toHaveLength(3);
    // Two seconds, doubled each time, give or take a quarter.
    for (const [i, wait] of waits.entries()) {
      expect(wait).toBeGreaterThanOrEqual(1_500 * 2 ** i);
      expect(wait).toBeLessThanOrEqual(2_500 * 2 ** i);
    }
  });

  it('gives up after five attempts, and at once when the file is not there', async () => {
    skipRetryWaits();
    host.headFailures.push(503, 503, 503, 503, 503);
    expect((await failureOf(inspectArchive(context))).message).toMatch(/failed after 5 attempts/);
    expect(host.requests).toHaveLength(5);

    host.headFailures.push(404);
    expect((await failureOf(inspectArchive(context))).code).toBe(JsonRpcErrorCode.NotFound);
    expect(host.requests).toHaveLength(6);
  });

  it.each([
    ['no date', { etag: '"v1"' }, SIZE],
    ['a date that is no date', { etag: '"v1"', lastModified: 'recently' }, SIZE],
    ['no size', { etag: '"v1"', lastModified: LAST_MODIFIED }, 0],
  ])('refuses an answer with %s', async (_name, headers, size) => {
    skipRetryWaits();
    host.upload = { archive: ARCHIVE, ...headers };
    host.headSize = size;
    const error = await failureOf(inspectArchive(context));
    expect(error.data?.reason).toBe('source_headers_missing');
  });
});

describe('downloadArchive', () => {
  const download = (expected = REMOTE) => downloadArchive(context, expected);

  it('saves the whole file and says how far it is', async () => {
    await expect(download()).resolves.toEqual({ path: archivePath(), remote: REMOTE });
    expect(saved().equals(ARCHIVE)).toBe(true);
    expect(host.requests).toEqual([
      {
        encoding: 'identity',
        ifRange: null,
        method: 'GET',
        path: '/podcastindex_feeds.db.tgz',
        range: null,
        userAgent: USER_AGENT,
      },
    ]);
    expect(lines).toEqual([
      'Downloading the archive (2 MB).',
      ...[0, 0, 1, 1, 1, 1, 1, 2, 2].map((megabytes) => `  ${megabytes} MB of 2 MB`),
    ]);
  });

  it('resumes where the connection broke', async () => {
    skipRetryWaits();
    host.answers.push('cut');
    await expect(download()).resolves.toEqual({ path: archivePath(), remote: REMOTE });
    expect(saved().equals(ARCHIVE)).toBe(true);
    expect(host.downloads).toEqual(['all', 'bytes=1000000-']);
    expect(host.requests[1]?.ifRange).toBe('"v1"');
    expect(lines).toContain('Resuming the archive at 1 MB of 2 MB.');
  });

  it('resumes what an earlier run left', async () => {
    leavePartial(ARCHIVE.subarray(0, 700_001), '{"etag":"\\"v1\\""}');
    await download();
    expect(host.downloads).toEqual(['bytes=700001-']);
    expect(saved().equals(ARCHIVE)).toBe(true);
  });

  it('asks for nothing when an earlier run left the whole file', async () => {
    leavePartial(ARCHIVE, '{"etag":"\\"v1\\""}');
    await expect(download()).resolves.toEqual({ path: archivePath(), remote: REMOTE });
    expect(host.requests).toEqual([]);
    expect(lines).toEqual(['Using the archive already downloaded (2 MB).']);
  });

  it.each([
    ['belongs to an older upload', ARCHIVE.subarray(0, 500), '{"etag":"\\"v0\\""}'],
    ['does not say which upload it belongs to', ARCHIVE.subarray(0, 500), undefined],
    ['has a state that cannot be read', ARCHIVE.subarray(0, 500), '{"etag":'],
    ['is longer than the upload', Buffer.concat([ARCHIVE, ARCHIVE]), '{"etag":"\\"v1\\""}'],
    ['is empty', Buffer.alloc(0), '{"etag":"\\"v1\\""}'],
  ])('starts over when what is there %s', async (_name, bytes, state) => {
    leavePartial(bytes, state);
    await download();
    expect(host.downloads).toEqual(['all']);
    expect(saved().equals(ARCHIVE)).toBe(true);
  });

  it('starts over when a new upload replaces the file half way, and reports that one', async () => {
    skipRetryWaits();
    host.answers.push('cut');
    const promise = download();
    const newer = Buffer.from(ARCHIVE).reverse().subarray(0, 1_500_000);
    host.upload = {
      archive: newer,
      etag: '"v2"',
      lastModified: 'Sat, 26 Dec 2026 23:30:21 GMT',
    };
    // The first request was answered before the host changed.
    expect(host.downloads).toEqual(['all']);
    await expect(promise).resolves.toEqual({
      path: archivePath(),
      remote: { etag: '"v2"', sizeBytes: 1_500_000, snapshotDate: '2026-12-26' },
    });
    expect(host.downloads).toEqual(['all', 'bytes=1000000-']);
    expect(host.requests[1]?.ifRange).toBe('"v1"');
    expect(saved().equals(newer)).toBe(true);
    expect(readFileSync(join(buildDir, 'archive.json'), 'utf8')).toBe('{"etag":"\\"v2\\""}\n');
  });

  it('takes the whole file from a host that ignores ranges', async () => {
    skipRetryWaits();
    host.answers.push('cut', 'range ignored');
    await download();
    expect(host.downloads).toEqual(['all', 'bytes=1000000-']);
    expect(saved().equals(ARCHIVE)).toBe(true);
  });

  it('starts over when the host resumes at the wrong place', async () => {
    skipRetryWaits();
    host.answers.push('cut', 'range off by one');
    await download();
    expect(host.downloads).toEqual(['all', 'bytes=1000000-', 'all']);
    expect(saved().equals(ARCHIVE)).toBe(true);
  });

  it('cannot resume without an ETag', async () => {
    skipRetryWaits();
    host.upload = { archive: ARCHIVE, lastModified: LAST_MODIFIED };
    host.answers.push('cut');
    const { etag: _, ...expected } = REMOTE;
    await expect(download(expected)).resolves.toEqual({ path: archivePath(), remote: expected });
    expect(host.downloads).toEqual(['all', 'all']);
    expect(saved().equals(ARCHIVE)).toBe(true);
    expect(existsSync(join(buildDir, 'archive.json'))).toBe(false);
  });

  it('gives up after five attempts and keeps what arrived for the next run', async () => {
    skipRetryWaits();
    host.answers.push(...Array<ArchiveAnswer>(5).fill('cut'));
    expect((await failureOf(download())).message).toMatch(/failed after 5 attempts/);
    // Each attempt brought half of what was missing.
    expect(host.downloads).toEqual([
      'all',
      'bytes=1000000-',
      'bytes=1500000-',
      'bytes=1750000-',
      'bytes=1875000-',
    ]);
    expect(saved().equals(ARCHIVE.subarray(0, 1_937_500))).toBe(true);

    await download();
    expect(host.downloads).toHaveLength(6);
    expect(host.downloads[5]).toBe('bytes=1937500-');
    expect(saved().equals(ARCHIVE)).toBe(true);
  });

  it('tries again after a server error, and not after a refusal', async () => {
    skipRetryWaits();
    host.answers.push(503);
    await download();
    expect(host.downloads).toHaveLength(2);

    rmSync(archivePath());
    host.answers.push(403, 'whole');
    expect((await failureOf(download())).code).toBe(JsonRpcErrorCode.Forbidden);
    expect(host.downloads).toHaveLength(3);
  });

  it('refuses a body longer than the host said, and keeps none of it', async () => {
    skipRetryWaits();
    http.reset();
    http.route({
      match: `${CATALOG_ORIGIN}/podcastindex_feeds.db.tgz`,
      respond: () =>
        new Response(ARCHIVE, {
          headers: { 'content-length': '1000', etag: '"v1"', 'last-modified': LAST_MODIFIED },
        }),
    });
    const error = await failureOf(download());
    expect(error.data?.reason).toBe('source_size_mismatch');
    expect(error.message).toMatch(/^The archive download ended at 2000000 of 1000 bytes\./);
    expect(readdirSync(buildDir)).toEqual([]);
  });

  it('does not repeat a download that this machine cannot save', async () => {
    rmSync(buildDir, { recursive: true });
    await expect(download()).rejects.toMatchObject({ code: 'ENOENT' });
    expect(host.downloads).toEqual(['all']);
  });

  describe('from a host that goes quiet', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const sizeOnDisk = () => statSync(archivePath(), { throwIfNoEntry: false })?.size ?? 0;

    it('hangs up after a minute without a byte, and resumes', async () => {
      host.answers.push('held');
      const promise = download();
      while (sizeOnDisk() < 1_000_000) await settle();
      await settle();
      await vi.advanceTimersByTimeAsync(59_999);
      expect(host.downloads).toEqual(['all']);
      expect(http.calls[0]?.request.signal.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      while (host.downloads.length < 2) {
        await settle();
        // Only the wait between two attempts is left to run out.
        await vi.advanceTimersByTimeAsync(100);
      }
      await expect(promise).resolves.toEqual({ path: archivePath(), remote: REMOTE });
      expect(host.downloads).toEqual(['all', 'bytes=1000000-']);
      expect(saved().equals(ARCHIVE)).toBe(true);
    });

    it('keeps listening as long as something arrives', async () => {
      http.reset();
      let send: (chunk: Uint8Array) => void = () => {};
      http.route({
        match: `${CATALOG_ORIGIN}/podcastindex_feeds.db.tgz`,
        respond: ({ signal }) => {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              signal.addEventListener('abort', () => controller.error(signal.reason));
              send = (chunk) => controller.enqueue(chunk);
            },
          });
          return new Response(body, {
            headers: { 'content-length': '5', etag: '"v1"', 'last-modified': LAST_MODIFIED },
          });
        },
      });
      const promise = download();
      const outcome = promise.then(
        () => 'whole',
        () => 'failed',
      );
      for (let i = 1; i <= 4; i++) {
        while (http.calls.length === 0) await settle();
        send(Uint8Array.of(i));
        while (sizeOnDisk() < i) await settle();
        await settle();
        await vi.advanceTimersByTimeAsync(59_000);
      }
      expect(http.calls[0]?.request.signal.aborted).toBe(false);
      await expect(Promise.race([outcome, settle().then(() => 'still going')])).resolves.toBe(
        'still going',
      );
      // With nothing after the fourth byte, the minute runs out.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(http.calls[0]?.request.signal.aborted).toBe(true);
      while ((await Promise.race([outcome, settle().then(() => 'pending')])) === 'pending') {
        await vi.advanceTimersByTimeAsync(60_000);
      }
      const error = await failureOf(promise);
      expect(error.data?.reason).toBe('source_stalled');
      expect(error.message).toMatch(/^The catalog host sent nothing for 60 seconds\./);
      expect(http.calls).toHaveLength(5);
    });
  });
});

describe('resumableBytes', () => {
  it('counts what is there for this upload', () => {
    expect(resumableBytes(buildDir, REMOTE)).toBe(0);
    leavePartial(ARCHIVE.subarray(0, 1_234), '{"etag":"\\"v1\\""}');
    expect(resumableBytes(buildDir, REMOTE)).toBe(1_234);
    expect(resumableBytes(buildDir, { ...REMOTE, sizeBytes: 1_234 })).toBe(1_234);
    expect(resumableBytes(buildDir, { ...REMOTE, sizeBytes: 1_233 })).toBe(0);
    expect(resumableBytes(buildDir, { ...REMOTE, etag: '"v2"' })).toBe(0);
    const { etag: _, ...unnamed } = REMOTE;
    expect(resumableBytes(buildDir, unnamed)).toBe(0);
  });
});

describe('discardArchive', () => {
  it('forgets the partial download and nothing else', async () => {
    leavePartial(ARCHIVE.subarray(0, 10), '{"etag":"\\"v1\\""}');
    writeFileSync(join(buildDir, 'state.json'), '{}');
    await discardArchive(buildDir);
    expect(readdirSync(buildDir)).toEqual(['state.json']);
    await expect(discardArchive(buildDir)).resolves.toBeUndefined();
  });
});

describe('downloadDailyFile', () => {
  const NAME = 'recommendations.json';
  const PATH = `/${NAME}`;
  const download = () => downloadDailyFile(context, NAME);

  it('saves the file under its own name, over an older one', async () => {
    writeFileSync(join(buildDir, NAME), 'an older and much longer file'.repeat(10));
    host.files.set(PATH, '[{"feedId":1,"sources":[]}] é');
    await expect(download()).resolves.toBe(join(buildDir, NAME));
    expect(readFileSync(join(buildDir, NAME), 'utf8')).toBe('[{"feedId":1,"sources":[]}] é');
    expect(host.requests).toMatchObject([{ method: 'GET', path: PATH, userAgent: USER_AGENT }]);
    expect(lines).toEqual(['Downloading recommendations.json.']);
  });

  it('starts over when a download was cut short', async () => {
    skipRetryWaits();
    const bodies = ['[1,', '[1,2]'];
    host.files.set(
      PATH,
      () => new Response(bodies.shift(), { headers: { 'content-length': '5' } }),
    );
    await download();
    expect(host.requests).toHaveLength(2);
    expect(readFileSync(join(buildDir, NAME), 'utf8')).toBe('[1,2]');
  });

  it('gives up when it is cut short five times', async () => {
    skipRetryWaits();
    host.files.set(PATH, () => new Response('[1,', { headers: { 'content-length': '5' } }));
    const error = await failureOf(download());
    expect(error.data?.reason).toBe('source_size_mismatch');
    expect(error.message).toMatch(/^recommendations\.json ended at 3 of 5 bytes\./);
    expect(host.requests).toHaveLength(5);
  });

  it('does not compare a compressed length with the plain file', async () => {
    host.files.set(
      PATH,
      () =>
        new Response('[1,2]', { headers: { 'content-encoding': 'gzip', 'content-length': '3' } }),
    );
    await download();
    expect(host.requests).toHaveLength(1);
  });

  it('accepts a file whose length the host does not state', async () => {
    host.files.set(PATH, () => new Response('[1,2]'));
    await download();
    expect(readFileSync(join(buildDir, NAME), 'utf8')).toBe('[1,2]');
  });

  it('does not repeat a download that this machine cannot save', async () => {
    mkdirSync(join(buildDir, NAME));
    await expect(download()).rejects.toMatchObject({ code: 'EISDIR' });
    expect(host.requests).toHaveLength(1);
  });
});
