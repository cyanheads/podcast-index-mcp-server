/**
 * @fileoverview Fetches Podcast Index's public files into `build/`: the weekly archive,
 * which resumes where an earlier run stopped, and the small daily files, which do not.
 * @module services/catalog/build/download
 */

import { statSync } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { McpError, serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import { defaultIsTransient, withRetry } from '@cyanheads/mcp-ts-core/utils';
import type { PublicFetch } from '@/services/public-fetch.js';
import { readJsonFile, writeJsonFile } from '../store-files.js';

const SOURCE = 'https://public.podcastindex.org/';
const ARCHIVE_URL = new URL('podcastindex_feeds.db.tgz', SOURCE);

/** The archive as far as it has arrived, and the validator that says which upload it belongs to. */
const PARTIAL_ARCHIVE = 'archive.tgz';
const PARTIAL_STATE = 'archive.json';

/** What a later run needs to resume the archive. Everything else in `build/` is disposable. */
export const RESUMABLE_FILES: readonly string[] = [PARTIAL_ARCHIVE, PARTIAL_STATE];

/** Bounds a request that keeps sending: 1.9 GB in this time is 90 KB/s. */
const REQUEST_CEILING_MS = 6 * 60 * 60 * 1000;
const IDLE_TIMEOUT_MS = 60_000;
const ATTEMPTS = 5;

/** Where the downloader reads, writes and reports. */
export interface DownloadContext {
  buildDir: string;
  fetch: PublicFetch;
  /** Called with one line for a person to read. */
  report: (line: string) => void;
}

/** One upload of the archive, as its response headers describe it. */
export interface RemoteArchive {
  /** Absent when the host sends none, and then a partial download cannot be resumed. */
  etag?: string;
  sizeBytes: number;
  /** The UTC date of `Last-Modified`: the catalog's snapshot date. */
  snapshotDate: string;
}

const ArchiveHeadersSchema = z.object({
  etag: z.string().min(1).optional(),
  sizeBytes: z.coerce.number().int().positive(),
  snapshotDate: z.coerce.date().transform((date) => date.toISOString().slice(0, 10)),
});

function readArchiveHeaders(headers: Headers): RemoteArchive {
  const parsed = ArchiveHeadersSchema.safeParse({
    etag: headers.get('etag') ?? undefined,
    sizeBytes: headers.get('content-length') ?? undefined,
    snapshotDate: headers.get('last-modified') ?? undefined,
  });
  if (parsed.success) {
    const { etag, ...rest } = parsed.data;
    return { ...rest, ...(etag !== undefined && { etag }) };
  }
  throw serviceUnavailable(
    'The catalog host answered without a usable Content-Length and Last-Modified, so the download could not be checked. Try again later.',
    { reason: 'source_headers_missing' },
  );
}

/** Aborts a request that has gone quiet. The timer restarts on every chunk. */
class IdleWatch {
  readonly #controller = new AbortController();
  #timer: NodeJS.Timeout | undefined;

  constructor() {
    this.touch();
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  touch(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(
      () => this.#controller.abort(new DOMException('The host went quiet.', 'TimeoutError')),
      IDLE_TIMEOUT_MS,
    );
  }

  stop(): void {
    clearTimeout(this.#timer);
  }
}

/**
 * Runs one request up to five times. Each attempt gets a fresh idle watch.
 * @throws {McpError} the last attempt's error.
 */
function withAttempts<T>(operation: string, attempt: (watch: IdleWatch) => Promise<T>): Promise<T> {
  return withRetry(
    async () => {
      const watch = new IdleWatch();
      try {
        return await attempt(watch);
      } catch (error) {
        /** Reported as this request's own timeout, which is worth another attempt. */
        if (watch.signal.aborted) {
          throw timeout(
            `The catalog host sent nothing for ${IDLE_TIMEOUT_MS / 1000} seconds.`,
            { reason: 'source_stalled' },
            { cause: error },
          );
        }
        throw error;
      } finally {
        watch.stop();
      }
    },
    {
      operation,
      maxRetries: ATTEMPTS - 1,
      baseDelayMs: 2_000,
      /** A full disk or a missing permission fails the same way every time. */
      isTransient: (error) => error instanceof McpError && defaultIsTransient(error),
    },
  );
}

/** Appends or writes a response body to a file, chunk by chunk. */
async function saveBody(
  response: Response,
  path: string,
  {
    append,
    onBytes,
    watch,
  }: { append: boolean; onBytes: (count: number) => void; watch: IdleWatch },
): Promise<void> {
  const file = await open(path, append ? 'a' : 'w');
  try {
    for await (const chunk of response.body ?? []) {
      watch.touch();
      await file.appendFile(chunk);
      onBytes(chunk.byteLength);
    }
  } finally {
    await file.close();
  }
}

/** Asks what the current archive is, without downloading it. */
export function inspectArchive({ fetch }: DownloadContext): Promise<RemoteArchive> {
  return withAttempts('inspectArchive', async ({ signal }) => {
    const response = await fetch(ARCHIVE_URL, {
      method: 'HEAD',
      headers: { 'Accept-Encoding': 'identity' },
      timeoutMs: IDLE_TIMEOUT_MS,
      signal,
    });
    return readArchiveHeaders(response.headers);
  });
}

const PartialStateSchema = z.object({ etag: z.string() });

/**
 * Bytes on disk that belong to this upload of the archive. More than the upload holds cannot
 * be part of it.
 */
export function resumableBytes(buildDir: string, remote: RemoteArchive): number {
  const sizeBytes = statSync(join(buildDir, PARTIAL_ARCHIVE), { throwIfNoEntry: false })?.size;
  if (!sizeBytes || sizeBytes > remote.sizeBytes) return 0;
  const partial = readJsonFile(join(buildDir, PARTIAL_STATE), PartialStateSchema);
  return partial !== undefined && partial.etag === remote.etag ? sizeBytes : 0;
}

/** Forgets the partial download. */
export async function discardArchive(buildDir: string): Promise<void> {
  await Promise.all(RESUMABLE_FILES.map((name) => rm(join(buildDir, name), { force: true })));
}

const megabytes = (bytes: number) => `${Math.round(bytes / 1e6).toLocaleString('en-US')} MB`;

/**
 * Completes the archive in `build/`, resuming a partial download of the same upload.
 * @param expected What {@link inspectArchive} returned.
 * @returns The archive's path, and the upload it holds: a newer one than `expected` when the
 *   host replaced the file in between.
 */
export async function downloadArchive(
  context: DownloadContext,
  expected: RemoteArchive,
): Promise<{ path: string; remote: RemoteArchive }> {
  const { buildDir, fetch, report } = context;
  const path = join(buildDir, PARTIAL_ARCHIVE);
  let remote = expected;

  await withAttempts('downloadArchive', async (watch) => {
    let received = resumableBytes(buildDir, remote);
    if (received === remote.sizeBytes) {
      report(`Using the archive already downloaded (${megabytes(received)}).`);
      return;
    }
    const response = await fetch(ARCHIVE_URL, {
      headers: {
        /** A transparently compressed answer would not match the size or the byte offsets. */
        'Accept-Encoding': 'identity',
        ...(received > 0 &&
          remote.etag !== undefined && {
            Range: `bytes=${received}-`,
            'If-Range': remote.etag,
          }),
      },
      timeoutMs: REQUEST_CEILING_MS,
      signal: watch.signal,
    });

    const resumed = response.status === 206;
    if (resumed) {
      const range = response.headers.get('content-range');
      if (range !== `bytes ${received}-${remote.sizeBytes - 1}/${remote.sizeBytes}`) {
        await response.body?.cancel();
        await discardArchive(buildDir);
        throw serviceUnavailable('The catalog host resumed the download at the wrong place.', {
          reason: 'source_range_mismatch',
        });
      }
      report(`Resuming the archive at ${megabytes(received)} of ${megabytes(remote.sizeBytes)}.`);
    } else {
      /** The whole file: a first request, a host that ignores ranges, or a new upload. */
      remote = readArchiveHeaders(response.headers);
      received = 0;
      await discardArchive(buildDir);
      if (remote.etag !== undefined) {
        writeJsonFile(join(buildDir, PARTIAL_STATE), { etag: remote.etag });
      }
      report(`Downloading the archive (${megabytes(remote.sizeBytes)}).`);
    }

    const stepBytes = remote.sizeBytes / 20;
    let nextReport = received + stepBytes;
    await saveBody(response, path, {
      append: resumed,
      watch,
      onBytes: (count) => {
        received += count;
        if (received < nextReport || received >= remote.sizeBytes) return;
        nextReport = received + stepBytes;
        report(`  ${megabytes(received)} of ${megabytes(remote.sizeBytes)}`);
      },
    });
    if (received === remote.sizeBytes) return;
    if (received > remote.sizeBytes) await discardArchive(buildDir);
    throw serviceUnavailable(
      `The archive download ended at ${received} of ${remote.sizeBytes} bytes.`,
      { reason: 'source_size_mismatch' },
    );
  });
  return { path, remote };
}

/**
 * Downloads one of the daily files whole.
 * @returns Its path in `build/`.
 */
export async function downloadDailyFile(
  { buildDir, fetch, report }: DownloadContext,
  name: 'recommendations.json' | 'lookalike_feeds_all.csv' | 'podcastindex_dead_feeds.csv',
): Promise<string> {
  const path = join(buildDir, name);
  report(`Downloading ${name}.`);
  await withAttempts(`download ${name}`, async (watch) => {
    const response = await fetch(new URL(name, SOURCE), {
      timeoutMs: REQUEST_CEILING_MS,
      signal: watch.signal,
    });
    let received = 0;
    await saveBody(response, path, {
      append: false,
      watch,
      onBytes: (count) => {
        received += count;
      },
    });
    /** With a content encoding, the header counts compressed bytes and the body is plain. */
    const declared = response.headers.get('content-length');
    if (declared !== null && !response.headers.has('content-encoding')) {
      if (Number(declared) !== received) {
        throw serviceUnavailable(`${name} ended at ${received} of ${declared} bytes.`, {
          reason: 'source_size_mismatch',
        });
      }
    }
  });
  return path;
}
