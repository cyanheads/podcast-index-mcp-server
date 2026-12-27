/**
 * @fileoverview The one place this server makes an HTTP request. Every address it reads
 * was written by a stranger, so the private-address check, the User-Agent, and how a 304
 * is reported are decided here for the catalog download and for publishers' files alike.
 * @module services/public-fetch
 */

import { readFileSync } from 'node:fs';
import { z } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  fetchWithTimeout,
  type RequestContext,
  requestContextService,
} from '@cyanheads/mcp-ts-core/utils';
import { ACCEPTED_CODINGS, unpackBody } from './unpack-body.js';

/** Two levels up from both `src/services/` and `dist/services/`. */
const { version } = z
  .object({ version: z.string() })
  .parse(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')));

/** Names the application, which the catalog host requires: it answers generic agents with a 403. */
export const USER_AGENT = `podcast-index-mcp-server/${version}`;

export interface PublicFetchInit {
  /** Correlates the request's log records with the call that made it. */
  context?: RequestContext;
  headers?: Record<string, string>;
  method?: 'GET' | 'HEAD';
  signal?: AbortSignal;
  /** Bounds the headers and the body together. */
  timeoutMs: number;
}

/**
 * Resolves to the response for a 2xx, and to a bodiless 304 when the caller's validators
 * still hold. Any other status, a network failure, a timeout, or a blocked address throws
 * the `McpError` that `fetchWithTimeout` documents.
 */
export type PublicFetch = (url: string | URL, init: PublicFetchInit) => Promise<Response>;

/**
 * Node decodes as the body is read. On Bun, explicit `decompress: false` also disables
 * fetchWithTimeout's single-coding decoder. {@link unpackBody} handles stacked codings
 * and bounds the zstd window, so it needs the original bytes.
 */
const isBun = process.versions.bun !== undefined;
const PACKED = isBun ? { decompress: false } : {};
const PACKED_HEADERS = isBun ? { 'Accept-Encoding': ACCEPTED_CODINGS } : {};

/** Every status that is thrown. The caller decides what one means, so none is logged as this server's error. */
const FAILURE_STATUSES = Array.from({ length: 300 }, (_, index) => 300 + index);

function isNotModified(error: unknown): error is McpError {
  return error instanceof McpError && error.data?.status === 304;
}

/**
 * Builds the fetch every service takes.
 * @param options.rejectPrivateIPs `true` in production. Tests pass `false` so a mocked
 *   request makes no DNS lookup.
 */
export function createPublicFetch({
  rejectPrivateIPs,
}: {
  rejectPrivateIPs: boolean;
}): PublicFetch {
  return async (url, { context, headers, method = 'GET', signal, timeoutMs }) => {
    const startedMs = performance.now();
    try {
      const response = await fetchWithTimeout(
        url,
        timeoutMs,
        context ?? requestContextService.createRequestContext({ operation: 'publicFetch' }),
        {
          ...PACKED,
          method,
          headers: { ...PACKED_HEADERS, 'User-Agent': USER_AGENT, ...headers },
          rejectPrivateIPs,
          expectedStatuses: FAILURE_STATUSES,
          /** An error page can be a whole feed, its owner's address included, and this text is logged. */
          errorBodyLimit: 0,
          errorHeaders: ['etag', 'last-modified'],
          ...(signal && { signal }),
        },
      );
      if (!isBun) return response;
      /** The timeout given above ends once the packed body is here, however long it takes to unpack. */
      const remainingMs = Math.max(0, startedMs + timeoutMs - performance.now());
      return unpackBody(response, { signal, timeoutMs: remainingMs });
    } catch (error) {
      if (!isNotModified(error)) throw error;
      const validators = z.record(z.string(), z.string()).safeParse(error.data?.headers);
      return new Response(null, { status: 304, headers: validators.data ?? {} });
    }
  };
}
