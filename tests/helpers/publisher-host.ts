/**
 * @fileoverview The hosts of podcast publishers, faked behind `globalThis.fetch`: what each address
 * replies, in turn; a gate for each; and which requests came, with how many going at once.
 * @module tests/helpers/publisher-host
 */

import { createFetchMock } from '@cyanheads/mcp-ts-core/testing';
import { onTestFinished } from 'vitest';

type Bytes = string | Uint8Array;

/** A reply in parts. Without any, it is an empty 200. */
export interface ReplyParts {
  /** Several pieces arrive one after another. */
  body?: Bytes | readonly Bytes[];
  /** What follows the body: its proper end, silence until the request is given up, or a lost connection. */
  ending?: 'complete' | 'lost' | 'silence';
  headers?: Record<string, string>;
  status?: number;
}

/** A string is the body of a 200. A function sees the request, and one that throws is a failed connection. */
export type Reply = Bytes | ReplyParts | ((request: Request) => Promise<Response> | Response);

/** A connection that fails before any answer. */
export const NO_CONNECTION: Reply = () => {
  throw new TypeError('The connection was refused.');
};

/** A 304, with the version it confirms. */
export const notModified = (etag?: string): ReplyParts => ({
  status: 304,
  ...(etag && { headers: { etag } }),
});

export const redirectTo = (location: string): ReplyParts => ({
  status: 302,
  headers: { location },
});

const NULL_BODY = new Set([204, 304]);

/** Every request to an address, in the order they came, and its replies. */
interface Address {
  /** Closed while set. */
  gate?: PromiseWithResolvers<void> | undefined;
  /** Those not used up yet. The last stays. */
  replies: Reply[];
  requests: Request[];
}

export class PublisherHost {
  readonly #addresses = new Map<string, Address>();
  readonly #inFlight = new Map<string, number>();
  /** Requests to addresses no test gave a reply, which would otherwise pass for an outage. */
  readonly unexpected: string[] = [];
  #allGate: PromiseWithResolvers<void> | undefined;
  readonly #peaks = new Map<string, number>();
  #requests = 0;
  #total = 0;
  #totalPeak = 0;
  #watchers: { isMet: () => boolean; resolve: () => void }[] = [];

  /**
   * Says what an address replies: each reply once, in this order, and the last from then on.
   * Called again, it replaces the replies that are left.
   * @returns The address as given.
   */
  serve(url: string, ...replies: [Reply, ...Reply[]]): string {
    const { href } = new URL(url);
    const known = this.#addresses.get(href);
    this.#addresses.set(href, { ...known, replies, requests: known?.requests ?? [] });
    return url;
  }

  // Gates

  /** From now on, keeps requests to this address, or to all, waiting for their reply. */
  hold(url?: string): void {
    if (url === undefined) this.#allGate ??= Promise.withResolvers();
    else this.#address(url).gate ??= Promise.withResolvers();
  }

  /** Opens that gate, for those waiting at it and those to come. */
  release(url?: string): void {
    const at = url === undefined ? undefined : this.#address(url);
    (at ? at.gate : this.#allGate)?.resolve();
    if (at) at.gate = undefined;
    else this.#allGate = undefined;
  }

  // What came

  /** The requests to an address so far, for their headers and their number. */
  requests(url: string): readonly Request[] {
    return this.#address(url).requests;
  }

  /** How many requests came to all addresses, each hop of a redirect included. */
  get count(): number {
    return this.#requests;
  }

  /** How many are going on now, to all hosts or to one. One ends when its body has been taken or given up. */
  active(hostname?: string): number {
    return hostname === undefined ? this.#total : (this.#inFlight.get(hostname) ?? 0);
  }

  /** The most there ever were at once. */
  peak(hostname?: string): number {
    return hostname === undefined ? this.#totalPeak : (this.#peaks.get(hostname) ?? 0);
  }

  /** Waits until this many requests have come in all, or to one address. */
  arrived(count: number, url?: string): Promise<void> {
    return this.#until(() => (url === undefined ? this.count : this.requests(url).length) >= count);
  }

  /** Waits until no request is going on, and until what was waiting for the last body has had it. */
  async idle(): Promise<void> {
    await this.#until(() => this.#total === 0);
    await new Promise((resolve) => setImmediate(resolve));
  }

  /** Answers one request. Tests need not call it: {@link publisherHost} installs it as `fetch`. */
  async respond(request: Request): Promise<Response> {
    const address = this.#addresses.get(request.url);
    if (!address) {
      this.unexpected.push(request.url);
      throw new Error(`No test expected a request for ${request.url}`);
    }
    const reply = address.replies.length > 1 ? address.replies.shift() : address.replies[0];
    address.requests.push(request);
    const end = this.#begin(new URL(request.url).hostname);
    request.signal.addEventListener('abort', end, { once: true });
    try {
      await untilAborted(this.#allGate?.promise, request.signal);
      await untilAborted(address.gate?.promise, request.signal);
      if (typeof reply === 'function') {
        const response = await reply(request);
        end();
        return response;
      }
      return toResponse(toParts(reply), request.signal, end);
    } catch (error) {
      end();
      throw error;
    }
  }

  #address(url: string): Address {
    const address = this.#addresses.get(new URL(url).href);
    if (!address) throw new Error(`${url} has no reply yet: call serve() first.`);
    return address;
  }

  /** Counts a request in, and returns what counts it out once. */
  #begin(hostname: string): () => void {
    const change = (by: number) => {
      this.#total += by;
      this.#inFlight.set(hostname, this.active(hostname) + by);
      this.#totalPeak = Math.max(this.#totalPeak, this.#total);
      this.#peaks.set(hostname, Math.max(this.peak(hostname), this.active(hostname)));
      this.#notify();
    };
    this.#requests++;
    change(1);
    let isOver = false;
    return () => {
      if (isOver) return;
      isOver = true;
      change(-1);
    };
  }

  #until(isMet: () => boolean): Promise<void> {
    return new Promise((resolve) => {
      this.#watchers.push({ isMet, resolve });
      this.#notify();
    });
  }

  #notify(): void {
    this.#watchers = this.#watchers.filter(({ isMet, resolve }) => {
      if (!isMet()) return true;
      resolve();
      return false;
    });
  }
}

/** Installs a new host as `globalThis.fetch` until the test ends, and then fails it if a request came to an address without a reply. */
export function publisherHost(): PublisherHost {
  const host = new PublisherHost();
  const http = createFetchMock([], { onUnhandled: (request) => host.respond(request) });
  http.install();
  onTestFinished(() => {
    http.restore();
    if (host.unexpected.length > 0) {
      throw new Error(`Requests no test expected: ${host.unexpected.join(', ')}`);
    }
  });
  return host;
}

const toParts = (reply: Exclude<Reply, (request: Request) => unknown> = {}): ReplyParts =>
  typeof reply === 'string' || reply instanceof Uint8Array ? { body: reply } : reply;

function toResponse(
  { body = [], ending = 'complete', headers = {}, status = 200 }: ReplyParts,
  signal: AbortSignal,
  end: () => void,
): Response {
  if (NULL_BODY.has(status)) {
    end();
    return new Response(null, { headers, status });
  }
  const pieces = [...(typeof body === 'string' || body instanceof Uint8Array ? [body] : body)];
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      },
      /** Called when the reader wants more, so the last call means that it has everything. */
      async pull(controller) {
        const piece = pieces.shift();
        if (piece !== undefined) {
          controller.enqueue(typeof piece === 'string' ? new TextEncoder().encode(piece) : piece);
          return;
        }
        if (ending === 'silence') await new Promise(() => {});
        end();
        if (ending === 'complete') controller.close();
        else controller.error(new TypeError('The connection was lost.'));
      },
      cancel: end,
    },
    { highWaterMark: 0 },
  );
  return new Response(stream, { headers, status });
}

/** Settles with a promise, or with the signal's reason as soon as it aborts. */
async function untilAborted(promise: Promise<void> | undefined, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!promise) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}
