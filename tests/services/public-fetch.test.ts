/**
 * @fileoverview The server's one HTTP entry point: what it sends, how a 304 comes back, and
 * what it refuses to contact. The network is faked at `globalThis.fetch`, except in the last
 * suite, where the runtime's own `fetch` talks to a server on the loopback interface.
 * @module tests/services/public-fetch.test
 */

import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createFetchMock } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPublicFetch, USER_AGENT } from '@/services/public-fetch.js';
import { mcpRejectionOf } from '../helpers/failures.js';

/**
 * The addresses every host name resolves to. The guard looks names up before a request, so the
 * resolver is replaced before anything imports it: no lookup leaves the process.
 */
const resolver = await vi.hoisted(async () => {
  const { createRequire, syncBuiltinESMExports } = await import('node:module');
  const dns = createRequire(import.meta.url)('node:dns/promises');
  const state = { addresses: [] as string[], names: [] as string[] };
  dns.resolve4 = async (name: string) => {
    state.names.push(name);
    return state.addresses;
  };
  dns.resolve6 = async () => [];
  dns.lookup = async () => state.addresses.map((address) => ({ address, family: 4 }));
  syncBuiltinESMExports();
  return { fakes: { ...dns }, state };
});

const FEED = 'https://feeds.example.com/hive-hour.xml';
const timeoutMs = 10_000;

const http = createFetchMock();
beforeEach(() => http.install());
afterEach(() => {
  http.restore();
  http.reset();
});

const publicFetch = createPublicFetch({ rejectPrivateIPs: false });

describe('requests', () => {
  it('name the application and its version', async () => {
    const { version } = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    );
    http.route({ match: FEED, respond: new Response('<rss/>') });
    await publicFetch(FEED, { timeoutMs });
    expect(USER_AGENT).toBe(`podcast-index-mcp-server/${version}`);
    expect(http.calls[0]?.request.headers.get('user-agent')).toBe(USER_AGENT);
  });

  it('default to GET and add the caller’s headers', async () => {
    http.route({ match: FEED, respond: new Response('<rss/>') });
    await publicFetch(new URL(FEED), { headers: { 'If-None-Match': '"v1"' }, timeoutMs });
    const request = http.calls[0]?.request;
    expect(request?.method).toBe('GET');
    expect(request?.headers.get('if-none-match')).toBe('"v1"');
    expect(request?.headers.get('user-agent')).toBe(USER_AGENT);
  });

  it('can be HEAD', async () => {
    http.route({ match: FEED, method: 'HEAD', respond: new Response(null) });
    await expect(publicFetch(FEED, { method: 'HEAD', timeoutMs })).resolves.toMatchObject({
      status: 200,
    });
  });

  it('resolve to the response of a 2xx, with its headers and body', async () => {
    http.route({
      match: FEED,
      respond: new Response('<rss>é</rss>', { status: 203, headers: { etag: '"v1"' } }),
    });
    const response = await publicFetch(FEED, { timeoutMs });
    expect(response.status).toBe(203);
    expect(response.headers.get('etag')).toBe('"v1"');
    await expect(response.text()).resolves.toBe('<rss>é</rss>');
  });

  it('follow a redirect, User-Agent and validators included', async () => {
    http.route(
      { match: FEED, respond: new Response(null, { status: 301, headers: { location: '/new' } }) },
      { match: 'https://feeds.example.com/new', respond: new Response('moved') },
    );
    const response = await publicFetch(FEED, { headers: { 'If-None-Match': '"v1"' }, timeoutMs });
    expect(response.url).toBe('https://feeds.example.com/new');
    await expect(response.text()).resolves.toBe('moved');
    expect(http.calls[1]?.request.headers.get('user-agent')).toBe(USER_AGENT);
    expect(http.calls[1]?.request.headers.get('if-none-match')).toBe('"v1"');
  });
});

describe('a 304', () => {
  it('resolves to a bodiless response that carries the new validators', async () => {
    const modified = 'Tue, 05 Mar 2024 10:00:00 GMT';
    http.route({
      match: FEED,
      respond: new Response(null, {
        status: 304,
        headers: { ETag: 'W/"v2"', 'Last-Modified': modified, 'X-Host': 'feeds' },
      }),
    });
    const response = await publicFetch(FEED, { headers: { 'If-None-Match': '"v1"' }, timeoutMs });
    expect(response.status).toBe(304);
    expect(response.ok).toBe(false);
    expect(response.body).toBeNull();
    expect(Object.fromEntries(response.headers)).toEqual({
      etag: 'W/"v2"',
      'last-modified': modified,
    });
    await expect(response.text()).resolves.toBe('');
  });

  it('resolves with no headers when the host sends no validators', async () => {
    http.route({ match: FEED, respond: new Response(null, { status: 304 }) });
    const response = await publicFetch(FEED, { timeoutMs });
    expect(response.status).toBe(304);
    expect([...response.headers]).toEqual([]);
  });

  it('resolves the same way at the end of a redirect', async () => {
    http.route(
      {
        match: FEED,
        respond: new Response(null, {
          status: 302,
          headers: { location: 'https://cdn.example.com/f' },
        }),
      },
      {
        match: 'https://cdn.example.com/f',
        respond: new Response(null, { status: 304, headers: { etag: '"v3"' } }),
      },
    );
    const response = await publicFetch(FEED, { headers: { 'If-None-Match': '"v3"' }, timeoutMs });
    expect(response.status).toBe(304);
    expect(response.headers.get('etag')).toBe('"v3"');
  });
});

describe('a failure', () => {
  it.each([
    [300, JsonRpcErrorCode.InvalidRequest],
    [403, JsonRpcErrorCode.Forbidden],
    [404, JsonRpcErrorCode.NotFound],
    [429, JsonRpcErrorCode.RateLimited],
    [503, JsonRpcErrorCode.ServiceUnavailable],
  ])('of status %i passes through as its own error', async (status, code) => {
    http.route({ match: FEED, respond: new Response('no', { status, headers: { etag: '"e"' } }) });
    const error = await mcpRejectionOf(publicFetch(FEED, { timeoutMs }));
    expect(error.data).toMatchObject({ status, headers: { etag: '"e"' } });
    expect(error.code).toBe(code);
  });

  it('reports a publisher’s Retry-After in whole seconds', async () => {
    http.route({
      match: FEED,
      respond: new Response(null, { status: 503, headers: { 'Retry-After': '90' } }),
    });
    const error = await mcpRejectionOf(publicFetch(FEED, { timeoutMs }));
    expect(error.data).toMatchObject({ status: 503, retryAfter: 90 });
  });

  it('of the network passes through', async () => {
    http.route({ match: FEED, respond: () => Promise.reject(new TypeError('socket closed')) });
    const error = await mcpRejectionOf(publicFetch(FEED, { timeoutMs }));
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  });

  it('of the scheme happens before any request', async () => {
    for (const url of ['file:///etc/hosts', 'ftp://example.com/feed', 'data:text/xml,<rss/>']) {
      const error = await mcpRejectionOf(publicFetch(url, { timeoutMs }));
      expect(error.data).toMatchObject({ reason: 'invalid_url' });
    }
    expect(http.calls).toHaveLength(0);
  });
});

describe('the deadline', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A host that answers with these chunks and then goes silent, until the request is aborted. */
  const stall = (request: Request, chunks?: string[]) =>
    new Promise<Response>((resolve, reject) => {
      const { signal } = request;
      if (!chunks) {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        return;
      }
      const body = new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        },
      });
      resolve(new Response(body));
    });

  it('covers the wait for the headers', async () => {
    http.route({ match: FEED, respond: (request) => stall(request) });
    const settled = vi.fn();
    const failure = mcpRejectionOf(publicFetch(FEED, { timeoutMs })).finally(settled);
    await vi.advanceTimersByTimeAsync(timeoutMs - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await failure).code).toBe(JsonRpcErrorCode.Timeout);
  });

  it('covers the body as well', async () => {
    http.route({ match: FEED, respond: (request) => stall(request, ['<rss>']) });
    const response = await publicFetch(FEED, { timeoutMs });
    const failure = mcpRejectionOf(response.text());
    await vi.advanceTimersByTimeAsync(timeoutMs);
    expect((await failure).code).toBe(JsonRpcErrorCode.Timeout);
  });

  it('is not needed when the caller cancels first, before or during the body', async () => {
    http.route({ match: FEED, respond: (request) => stall(request) });
    const early = new AbortController();
    const waiting = mcpRejectionOf(publicFetch(FEED, { signal: early.signal, timeoutMs }));
    early.abort();
    expect((await waiting).code).toBe(JsonRpcErrorCode.RequestCancelled);

    http.reset();
    http.route({ match: FEED, respond: (request) => stall(request, ['<rss>']) });
    const late = new AbortController();
    const response = await publicFetch(FEED, { signal: late.signal, timeoutMs });
    const reading = mcpRejectionOf(response.text());
    late.abort();
    expect((await reading).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });
});

describe('the private-address guard', () => {
  const guarded = createPublicFetch({ rejectPrivateIPs: true });

  beforeAll(async () => {
    const { lookup, resolve4, resolve6 } = await import('node:dns/promises');
    const { fakes } = resolver;
    if (lookup !== fakes.lookup || resolve4 !== fakes.resolve4 || resolve6 !== fakes.resolve6) {
      throw new Error('The fake resolver is not in place, so these tests would do real lookups.');
    }
  });
  beforeEach(() => {
    resolver.state.addresses = ['93.184.216.34'];
    resolver.state.names = [];
  });

  it('lets a public host through', async () => {
    http.route({ match: FEED, respond: new Response('<rss/>') });
    await expect(guarded(FEED, { timeoutMs })).resolves.toMatchObject({ status: 200 });
    expect(resolver.state.names).toEqual(['feeds.example.com']);
  });

  it.each([
    'http://127.0.0.1/feed',
    'http://localhost:3000/feed',
    'http://10.0.0.8/feed',
    'http://192.168.1.1/feed',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/feed',
    'http://[::ffff:127.0.0.1]/feed',
    'http://0x7f000001/feed',
  ])('refuses %s without a request', async (url) => {
    const error = await mcpRejectionOf(guarded(url, { timeoutMs }));
    expect(error.data).toMatchObject({ reason: 'private_address_blocked' });
    expect(http.calls).toHaveLength(0);
  });

  it('refuses a public name with a private address', async () => {
    resolver.state.addresses = ['93.184.216.34', '10.0.0.8'];
    const error = await mcpRejectionOf(guarded(FEED, { timeoutMs }));
    expect(error.data).toMatchObject({ reason: 'private_address_blocked' });
    expect(http.calls).toHaveLength(0);
  });

  it('refuses a redirect to a private address', async () => {
    http.route({
      match: FEED,
      respond: new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:3000/' } }),
    });
    const error = await mcpRejectionOf(guarded(FEED, { timeoutMs }));
    expect(error.data).toMatchObject({ reason: 'private_address_blocked' });
    expect(http.calls.map(({ request }) => request.url)).toEqual([FEED]);
  });

  it('stops after twenty redirects', async () => {
    http.route({
      match: /^https:\/\/feeds\.example\.com\//,
      respond: (request) =>
        new Response(null, { status: 302, headers: { location: `${request.url}x` } }),
    });
    const error = await mcpRejectionOf(guarded(FEED, { timeoutMs }));
    expect(error.data).toMatchObject({ reason: 'too_many_redirects' });
    expect(http.calls).toHaveLength(21);
  });

  it('returns the validators after a redirect even if the 304 carries a Location', async () => {
    http.route(
      { match: FEED, respond: new Response(null, { status: 308, headers: { location: '/new' } }) },
      {
        match: 'https://feeds.example.com/new',
        respond: new Response(null, {
          status: 304,
          headers: { etag: '"v2"', location: '/ignored' },
        }),
      },
    );
    const response = await guarded(FEED, { headers: { 'If-None-Match': '"v1"' }, timeoutMs });
    expect(response.status).toBe(304);
    expect(response.body).toBeNull();
    expect(response.headers.get('etag')).toBe('"v2"');
    expect(http.calls).toHaveLength(2);
  });

  it('still reports a 304', async () => {
    http.route({
      match: FEED,
      respond: new Response(null, { status: 304, headers: { etag: '"v1"' } }),
    });
    const response = await guarded(FEED, { headers: { 'If-None-Match': '"v1"' }, timeoutMs });
    expect(response.status).toBe(304);
    expect(response.headers.get('etag')).toBe('"v1"');
  });
});

describe('over a real connection', () => {
  const body = '<rss><channel><title>Hive Hour</title></channel></rss>';
  let server: Server;
  let url: string;

  beforeAll(async () => {
    server = createServer((request, response) => {
      response.setHeader('ETag', '"v1"');
      if (request.headers['if-none-match'] === '"v1"') response.writeHead(304).end();
      else response.end(body);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/feed`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('reads a feed, then learns that it has not changed', async () => {
    // The mock was installed for this test too, and the runtime's own `fetch` is wanted.
    http.restore();
    const first = await publicFetch(url, { timeoutMs });
    await expect(first.text()).resolves.toBe(body);
    const etag = first.headers.get('etag') ?? '';

    const second = await publicFetch(url, { headers: { 'If-None-Match': etag }, timeoutMs });
    expect(second.status).toBe(304);
    expect(second.headers.get('etag')).toBe('"v1"');
    expect(second.body).toBeNull();

    const third = await publicFetch(url, { headers: { 'If-None-Match': '"v0"' }, timeoutMs });
    expect(third.status).toBe(200);
    await expect(third.text()).resolves.toBe(body);
  });
});
