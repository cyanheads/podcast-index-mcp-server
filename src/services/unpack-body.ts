/**
 * @fileoverview Undoes the Content-Encoding of a response whose body is still packed, no further
 * than the caller reads, so that a limit on unpacked bytes holds.
 * @module services/unpack-body
 */

import { addAbortSignal, pipeline, Readable, type Transform } from 'node:stream';
import {
  constants,
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createInflateRaw,
  createZstdDecompress,
} from 'node:zlib';
import {
  McpError,
  requestCancelled,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import { isTimeout } from './worker-client.js';

/**
 * What to ask a host for. zstd is read but not asked for: Bun's decoder ends quietly on a body
 * that was cut off.
 */
export const ACCEPTED_CODINGS = 'gzip, deflate, br';

/** Node's `fetch` stops at as many. Hosts use one, and each takes a decoder's memory. */
const MAX_CODINGS = 5;

/** The window RFC 9659 allows a zstd body, as a power of two: 8 MB. */
const ZSTD_WINDOW_LOG = 23;

/** Makes the decoder for a body that begins with this byte. */
type MakeDecoder = (firstByte: number) => Transform;

const DECODERS: ReadonlyMap<string, MakeDecoder> = new Map<string, MakeDecoder>([
  ['br', () => createBrotliDecompress()],
  /** Meant to have a zlib header, whose low four bits are always 8. Some hosts leave it out. */
  ['deflate', (firstByte) => ((firstByte & 0x0f) === 8 ? createInflate() : createInflateRaw())],
  ['gzip', () => createGunzip()],
  ['x-gzip', () => createGunzip()],
  [
    'zstd',
    () => createZstdDecompress({ params: { [constants.ZSTD_d_windowLogMax]: ZSTD_WINDOW_LOG } }),
  ],
]);

/** What undoes each coding of a body, the last one applied first. `undefined` when one is unknown. */
function decodersFor(headers: Headers): MakeDecoder[] | undefined {
  const codings = (headers.get('content-encoding') ?? '')
    .split(',')
    .map((coding) => coding.trim().toLowerCase())
    .filter((coding) => coding !== '' && coding !== 'identity');
  if (codings.length > MAX_CODINGS) return;
  const decoders = codings.reverse().map((coding) => DECODERS.get(coding));
  return decoders.every((decoder) => decoder !== undefined) ? decoders : undefined;
}

/**
 * The same response with its body unpacked as it is read. The headers stay as sent, so
 * `Content-Length` counts packed bytes wherever `Content-Encoding` is present. A body under a
 * coding that is not known here stays packed, and an empty one is empty under any.
 *
 * A body that cannot be unpacked fails the read with `ServiceUnavailable`, as a connection that
 * broke does.
 * @param options.signal The caller's cancel.
 * @param options.timeoutMs What is left of the request's time. It bounds the unpacking as well.
 */
export function unpackBody(
  response: Response,
  { signal, timeoutMs }: { signal?: AbortSignal | undefined; timeoutMs: number },
): Response {
  const decoders = decodersFor(response.headers);
  if (!response.body || !decoders?.length) return response;

  const reader = response.body.getReader();
  const deadline = AbortSignal.timeout(timeoutMs);
  const given = signal ? AbortSignal.any([signal, deadline]) : deadline;
  /** Aborted when the caller cancels the body. */
  const left = new AbortController();
  const ended = AbortSignal.any([left.signal, given]);
  let chunks = readChunks(reader);
  for (const makeDecoder of decoders) chunks = undo(chunks, makeDecoder, ended);

  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await chunks.next();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (error) {
          controller.error(toMcpError(error, given));
        }
      },
      async cancel(reason) {
        left.abort(reason);
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  const { headers, redirected, status, statusText, url } = response;
  /** A constructed response cannot be given these two. */
  return Object.defineProperties(new Response(body, { headers, status, statusText }), {
    redirected: { value: redirected },
    url: { value: url },
  });
}

type Chunks = AsyncGenerator<Uint8Array, void, undefined>;

async function* readChunks(reader: ReadableStreamDefaultReader<Uint8Array>): Chunks {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    yield value;
  }
}

/** Undoes one coding. The decoder stops whenever it holds output nobody has taken. */
async function* undo(packed: Chunks, makeDecoder: MakeDecoder, signal: AbortSignal): Chunks {
  const first = await packed.next();
  if (first.done) return;
  /** Given a signal that is already aborted, a decoder would raise it before anything listens. */
  signal.throwIfAborted();
  const whole = async function* () {
    yield first.value;
    yield* packed;
  };
  const decoder = addAbortSignal(signal, makeDecoder(first.value[0] ?? 0));
  /**
   * `Readable.from` holds one piece, where `pipeline` would hold sixteen of a generator's. Every
   * failure also ends the iteration, which is where it is handled.
   */
  yield* pipeline(Readable.from(whole()), decoder, () => {});
}

/** A failure in the terms `fetchWithTimeout` uses. One it raised itself passes through. */
function toMcpError(error: unknown, signal: AbortSignal): McpError {
  if (error instanceof McpError) return error;
  if (isTimeout(signal.reason)) return timeout('The body took too long to unpack.');
  if (signal.aborted) return requestCancelled('The request was given up while its body was read.');
  return serviceUnavailable('The body could not be unpacked.', {}, { cause: error });
}
