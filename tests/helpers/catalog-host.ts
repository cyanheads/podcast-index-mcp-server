/**
 * @fileoverview A stand-in for the host the catalog is downloaded from. It answers like the
 * real one, or badly when a test asks for that. A test in this process gives {@link
 * CatalogHost.respond} to `createFetchMock`, and one that starts other processes serves the
 * same answers on the loopback interface with {@link serveCatalogHost}.
 * @module tests/helpers/catalog-host
 */

import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import {
  lookalikesCsv,
  packArchive,
  recommendationsJson,
  writeSourceDatabase,
} from './source-catalog.js';

export const CATALOG_ORIGIN = 'https://public.podcastindex.org';

const ARCHIVE = '/podcastindex_feeds.db.tgz';

/** One upload of the weekly archive. */
export interface Upload {
  archive: Uint8Array;
  etag?: string;
  /** An HTTP date. Absent when the host sends none. */
  lastModified?: string;
}

/**
 * How one download of the archive goes: all of it, `cut` off half way, `held` open half way
 * and then silent, the whole file in spite of a range, a range that starts one byte late, or
 * nothing but an error status.
 */
export type ArchiveAnswer =
  'whole' | 'cut' | 'held' | 'range ignored' | 'range off by one' | number;

/** What a request asked for, in the terms a download depends on. */
export interface CatalogRequest {
  encoding: string | null;
  ifRange: string | null;
  method: string;
  path: string;
  range: string | null;
  userAgent: string | null;
}

export class CatalogHost {
  /** How the next downloads of the archive go, first one first. `whole` once they are used up. */
  readonly answers: ArchiveAnswer[] = [];
  /** Daily files by path. A `Response` factory is called for each request. */
  readonly files = new Map<string, string | (() => Response)>([
    ['/recommendations.json', recommendationsJson()],
    ['/lookalike_feeds_all.csv', lookalikesCsv()],
    ['/podcastindex_dead_feeds.csv', '5296965,101\n42,\n'],
  ]);
  /** Statuses the next `HEAD` requests fail with. */
  readonly headFailures: number[] = [];
  /** `Content-Length` as `HEAD` states it, when that is not the archive's size. */
  headSize: number | undefined;
  readonly requests: CatalogRequest[] = [];
  upload: Upload;

  constructor(upload: Upload) {
    this.upload = upload;
  }

  /** The `GET`s of the archive so far, each as its range or `all`. */
  get downloads(): string[] {
    return this.requests
      .filter(({ method, path }) => method === 'GET' && path === ARCHIVE)
      .map(({ range }) => range ?? 'all');
  }

  respond(request: Request): Response {
    const { pathname: path } = new URL(request.url);
    const { headers, method } = request;
    this.requests.push({
      encoding: headers.get('accept-encoding'),
      ifRange: headers.get('if-range'),
      method,
      path,
      range: headers.get('range'),
      userAgent: headers.get('user-agent'),
    });
    if (path === ARCHIVE) return method === 'HEAD' ? this.#head() : this.#archive(request);
    const file = this.files.get(path);
    if (file === undefined) return new Response('No such file.', { status: 404 });
    return typeof file === 'string'
      ? new Response(file, { headers: { 'content-length': String(Buffer.byteLength(file)) } })
      : file();
  }

  #validators(): Record<string, string> {
    const { etag, lastModified } = this.upload;
    return { ...(etag && { etag }), ...(lastModified && { 'last-modified': lastModified }) };
  }

  #head(): Response {
    const failure = this.headFailures.shift();
    if (failure !== undefined) return new Response(null, { status: failure });
    const size = this.headSize ?? this.upload.archive.length;
    return new Response(null, {
      headers: { ...this.#validators(), 'content-length': String(size) },
    });
  }

  #archive(request: Request): Response {
    const answer = this.answers.shift() ?? 'whole';
    if (typeof answer === 'number') return new Response('Sorry.', { status: answer });
    const { archive, etag } = this.upload;
    const range = /^bytes=(\d+)-$/.exec(request.headers.get('range') ?? '');
    const resumes =
      range !== null && request.headers.get('if-range') === etag && answer !== 'range ignored';
    const start = resumes ? Number(range[1]) : 0;
    const body = archive.subarray(start);
    const stated = answer === 'range off by one' ? start + 1 : start;
    return new Response(sendBody(body, answer, request.signal), {
      status: resumes ? 206 : 200,
      headers: {
        ...this.#validators(),
        'content-length': String(body.length),
        ...(resumes && {
          'content-range': `bytes ${stated}-${archive.length - 1}/${archive.length}`,
        }),
      },
    });
  }
}

/** Sends a body in ten chunks, or the first five of them. */
function sendBody(
  body: Uint8Array,
  answer: ArchiveAnswer,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  const chunkBytes = Math.max(1, Math.ceil(body.length / 10));
  const end = answer === 'cut' || answer === 'held' ? chunkBytes * 5 : body.length;
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
    async pull(controller) {
      if (sent < end) {
        controller.enqueue(body.slice(sent, Math.min(sent + chunkBytes, end)));
        sent += chunkBytes;
      } else if (answer === 'cut') controller.error(new TypeError('The connection was closed.'));
      else if (answer === 'held') await new Promise(() => {});
      else controller.close();
    },
  });
}

/**
 * An archive packed the way the real one is. Its database is written to `directory` first.
 * @param write Writes the database, when it is not to hold the made-up shows.
 */
export async function packShows(
  directory: string,
  write: (path: string) => void = writeSourceDatabase,
): Promise<Buffer> {
  const path = join(directory, `${randomUUID()}.db`);
  write(path);
  return await packArchive({ 'podcastindex_feeds.db': readFileSync(path) });
}

export interface ServedHost {
  close(): Promise<void>;
  /** `http://127.0.0.1:<port>`. */
  origin: string;
}

/** Serves a host's answers over HTTP on the loopback interface, at a port the system picks. */
export async function serveCatalogHost(host: CatalogHost): Promise<ServedHost> {
  const server = createServer(async (incoming, outgoing) => {
    const left = new AbortController();
    outgoing.once('close', () => left.abort());
    const response = host.respond(
      new Request(new URL(incoming.url ?? '/', CATALOG_ORIGIN), {
        method: incoming.method ?? 'GET',
        headers: Object.entries(incoming.headers).map(([name, value]) => [name, String(value)]),
        signal: left.signal,
      }),
    );
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    try {
      for await (const chunk of response.body ?? []) {
        if (!outgoing.write(chunk)) await once(outgoing, 'drain', { signal: left.signal });
      }
      outgoing.end();
    } catch {
      /** A connection that ends early is what the client is meant to see. */
      outgoing.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}
