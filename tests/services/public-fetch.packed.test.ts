/**
 * @fileoverview Bodies that arrive packed under a Content-Encoding: every coding reads back whole,
 * a damaged one fails, and what nobody reads is not unpacked. The runtime's own `fetch` talks to a
 * host on the loopback interface, since unpacking is shared out differently on Bun and on Node.
 * @module tests/services/public-fetch.packed.test
 */

import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  brotliCompressSync,
  deflateRawSync,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from 'node:zlib';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPublicFetch } from '@/services/public-fetch.js';
import { mcpRejectionOf } from '../helpers/failures.js';
import { holdFeedTimers } from '../helpers/feed-timers.js';

const timeoutMs = 10_000;
const publicFetch = createPublicFetch({ rejectPrivateIPs: false });

/** Long enough to leave a decoder in several pieces, and nothing alike in it for one to skip. */
const TEXT = Array.from({ length: 40_000 }, (_, i) => Math.imul(i, 0x9e3779b1).toString(36)).join(
  ' ',
);

let respond: RequestListener;
let requested: { headers: IncomingHttpHeaders; url: string }[] = [];
let origin: string;
const server = createServer((request, response) => {
  requested.push({ headers: request.headers, url: request.url ?? '' });
  respond(request, response);
});

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

/** Makes the host answer everything with this body under this Content-Encoding. */
function serve(coding: string, body: Uint8Array | string): void {
  requested = [];
  respond = (_request, response) => {
    response.writeHead(200, {
      'Content-Encoding': coding,
      'Content-Length': Buffer.byteLength(body),
      ETag: '"v1"',
    });
    response.end(body);
  };
}

describe('a packed body', () => {
  it.each([
    ['gzip', gzipSync(TEXT)],
    ['x-gzip', gzipSync(TEXT)],
    ['GZip', gzipSync(TEXT)],
    ['deflate', deflateSync(TEXT)],
    ['deflate', deflateRawSync(TEXT)],
    ['br', brotliCompressSync(TEXT)],
    ['zstd', zstdCompressSync(TEXT)],
    ['deflate, gzip', gzipSync(deflateSync(TEXT))],
    ['gzip,br , zstd', zstdCompressSync(brotliCompressSync(gzipSync(TEXT)))],
    ['gzip', Buffer.concat([gzipSync(TEXT.slice(0, 1_000)), gzipSync(TEXT.slice(1_000))])],
  ])('under %j reads back whole, with the headers as they were sent', async (coding, body) => {
    serve(coding, body);
    const response = await publicFetch(`${origin}/feed`, { timeoutMs });
    expect(response.status).toBe(200);
    expect(response.url).toBe(`${origin}/feed`);
    expect(response.headers.get('content-encoding')).toBe(coding);
    expect(response.headers.get('content-length')).toBe(String(body.byteLength));
    expect(response.headers.get('etag')).toBe('"v1"');
    // Compared as a whole, since a failure would print both.
    expect((await response.text()) === TEXT).toBe(true);
  });

  it.each([
    ['identity', TEXT],
    ['br', ''],
    ['gzip', ''],
    // What is under a coding nobody asked for is the reader's to judge.
    ['made-up', TEXT],
  ])('that is not packed, under %j, is left alone', async (coding, body) => {
    serve(coding, body);
    const response = await publicFetch(`${origin}/feed`, { timeoutMs });
    expect((await response.text()) === body).toBe(true);
  });

  it('that is packed in an unknown way as well is left as it is', async () => {
    const body = gzipSync(TEXT);
    serve('gzip, made-up', body);
    const response = await publicFetch(`${origin}/feed`, { timeoutMs });
    expect(Buffer.from(await response.arrayBuffer()).equals(body)).toBe(true);
  });

  it('that is something else fails like a connection that broke', async () => {
    serve('gzip', TEXT);
    const response = await publicFetch(`${origin}/feed`, { timeoutMs });
    expect((await mcpRejectionOf(response.text())).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  });

  it('that the connection cuts off fails, however much could be unpacked', async () => {
    const body = gzipSync(TEXT);
    respond = (_request, response) => {
      response.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': body.byteLength });
      response.write(body.subarray(0, body.byteLength / 2), () => response.destroy());
    };
    const response = await publicFetch(`${origin}/feed`, { timeoutMs });
    expect((await mcpRejectionOf(response.text())).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  });

  it('that stops arriving fails when the time is up', async () => {
    const body = gzipSync(TEXT);
    respond = (_request, response) => {
      response.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': body.byteLength });
      response.write(body.subarray(0, 1_000));
    };
    const timers = holdFeedTimers();
    const response = await publicFetch(`${origin}/feed`, { timeoutMs });
    const reading = mcpRejectionOf(response.text());
    timers.passLimit();
    expect((await reading).code).toBe(JsonRpcErrorCode.Timeout);
  });

  it('that the caller gives up on ends at once, and lets go of the connection', async () => {
    const body = gzipSync(TEXT);
    const closed = new Promise<void>((resolve) => {
      respond = (_request, response) => {
        response.once('close', resolve);
        response.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': body.byteLength });
        response.write(body.subarray(0, 1_000));
      };
    });
    const leaving = new AbortController();
    const response = await publicFetch(`${origin}/feed`, { signal: leaving.signal, timeoutMs });
    const reading = mcpRejectionOf(response.text());
    leaving.abort();
    expect((await reading).code).toBe(JsonRpcErrorCode.RequestCancelled);
    await closed;
  });
});

describe('an answer without a body', () => {
  it('to HEAD keeps the headers that describe one', async () => {
    serve('gzip', gzipSync(TEXT));
    const response = await publicFetch(`${origin}/feed`, { method: 'HEAD', timeoutMs });
    expect(response.headers.get('content-length')).toBe(String(gzipSync(TEXT).byteLength));
    await expect(response.text()).resolves.toBe('');
  });

  it('is a 304, whatever coding it names', async () => {
    respond = (_request, response) => {
      response.writeHead(304, { 'Content-Encoding': 'gzip', ETag: '"v2"' }).end();
    };
    const headers = { 'If-None-Match': '"v2"' };
    const response = await publicFetch(`${origin}/feed`, { headers, timeoutMs });
    expect(response.status).toBe(304);
    expect(response.headers.get('etag')).toBe('"v2"');
    expect(response.body).toBeNull();
  });
});

describe('a request', () => {
  it('asks for a packed body', async () => {
    serve('gzip', gzipSync(TEXT));
    await (await publicFetch(`${origin}/feed`, { timeoutMs })).text();
    expect(requested[0]?.headers['accept-encoding']).toMatch(/\bgzip\b/);
  });

  it('asks for a plain one when the caller does', async () => {
    serve('identity', TEXT);
    const headers = { 'Accept-Encoding': 'identity' };
    await (await publicFetch(`${origin}/feed`, { headers, timeoutMs })).text();
    expect(requested[0]?.headers['accept-encoding']).toBe('identity');
  });
});

// Node unpacks a body only as far as it is read, so a body that is canceled costs it nothing.
describe.runIf(process.versions.bun)('on Bun, what is not read stays packed', () => {
  const page = gzipSync('Moved.'.repeat(10_000));

  /** The bodies the runtime handed over during one request, in order. */
  async function bodiesOf(request: () => Promise<unknown>): Promise<Buffer[]> {
    const real = globalThis.fetch;
    const bodies: Promise<ArrayBuffer>[] = [];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(async (...request: Parameters<typeof fetch>) => {
        const response = await real(...request);
        bodies.push(response.clone().arrayBuffer());
        return response;
      }, real),
    );
    try {
      await request();
    } finally {
      spy.mockRestore();
    }
    return (await Promise.all(bodies)).map((body) => Buffer.from(body));
  }

  it('behind a redirect', async () => {
    respond = ({ url }, response) => {
      const isMoved = url === '/new';
      response.writeHead(isMoved ? 200 : 302, { 'Content-Encoding': 'gzip', Location: '/new' });
      response.end(isMoved ? gzipSync(TEXT) : page);
    };
    let text = '';
    const [hop] = await bodiesOf(async () => {
      text = await (await publicFetch(`${origin}/old`, { timeoutMs })).text();
    });
    expect(hop?.byteLength).toBe(page.byteLength);
    expect(text === TEXT).toBe(true);
  });

  it('on an error page', async () => {
    respond = (_request, response) => {
      response.writeHead(503, { 'Content-Encoding': 'gzip' }).end(page);
    };
    const [body] = await bodiesOf(() =>
      mcpRejectionOf(publicFetch(`${origin}/feed`, { timeoutMs })),
    );
    expect(body?.byteLength).toBe(page.byteLength);
  });
});
