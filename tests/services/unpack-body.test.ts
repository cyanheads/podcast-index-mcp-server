/**
 * @fileoverview The decoder for packed bodies on its own, the same on both runtimes: how far ahead
 * of its reader it works, what stops it, and what becomes of a body it cannot read. The source is a
 * stream that counts what is taken from it.
 * @module tests/services/unpack-body.test
 */

import {
  brotliCompressSync,
  constants,
  deflateRawSync,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from 'node:zlib';
import { JsonRpcErrorCode, notFound } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { unpackBody } from '@/services/unpack-body.js';
import { fakeDeadlines } from '../helpers/deadlines.js';
import { mcpRejectionOf } from '../helpers/failures.js';

const MB = 1_000_000;
const timeoutMs = 10_000;

/** A packed body in pieces, and what became of it. */
interface Source {
  canceled: boolean;
  response: Response;
  /** How many pieces were taken. */
  taken: number;
}

/** @param end How it goes on after the last piece: it ends, or stays silent, or fails with this error. */
function sourceOf(
  coding: string,
  pieces: readonly Uint8Array[],
  end: 'complete' | 'silence' | Error = 'complete',
): Source {
  const source: Source = { canceled: false, response: new Response(), taken: 0 };
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const piece = pieces[source.taken];
        if (piece) {
          source.taken++;
          controller.enqueue(piece);
        } else if (end === 'complete') controller.close();
        else if (end === 'silence') await new Promise(() => {});
        else controller.error(end);
      },
      cancel() {
        source.canceled = true;
      },
    },
    { highWaterMark: 0 },
  );
  source.response = new Response(body, { headers: { 'content-encoding': coding } });
  return source;
}

const readerOf = (response: Response) => {
  if (!response.body) throw new Error('No body.');
  return response.body.getReader();
};

/** Lets everything run that is ready to. */
async function settle(): Promise<void> {
  for (let i = 0; i < 100; i++) await new Promise((resolve) => setImmediate(resolve));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a body that unpacks to far more than it is', () => {
  /** 200 pieces of about 4 KB, each 4 MB unpacked: 800 MB. */
  const piece = gzipSync(Buffer.alloc(4 * MB, ' '));
  const pieces = Array.from({ length: 200 }, () => piece);

  it('is unpacked only as it is read', async () => {
    const source = sourceOf('gzip', pieces);
    const response = unpackBody(source.response, { timeoutMs });
    await settle();
    expect(source.taken).toBe(0);

    const reader = readerOf(response);
    let sizeBytes = 0;
    while (sizeBytes < MB) sizeBytes += (await reader.read()).value?.byteLength ?? 0;
    await settle();
    // The queue before a decoder takes 64 KB, and one that ran on would have taken them all.
    expect(source.taken).toBeLessThan(25);
    await reader.cancel();
  });

  it('is let go of when its reader leaves', async () => {
    const source = sourceOf('gzip', pieces);
    const reader = readerOf(unpackBody(source.response, { timeoutMs }));
    await reader.read();
    await reader.cancel();
    expect(source.canceled).toBe(true);
    const { taken } = source;
    await settle();
    expect(source.taken).toBe(taken);
  });

  it('is let go of when its reader leaves before the first read, or during one', async () => {
    const unread = sourceOf('gzip', pieces);
    await readerOf(unpackBody(unread.response, { timeoutMs })).cancel();
    expect(unread).toMatchObject({ canceled: true, taken: 0 });

    const source = sourceOf('gzip', [piece.subarray(0, 5)], 'silence');
    const reader = readerOf(unpackBody(source.response, { timeoutMs }));
    const reading = reader.read();
    await settle();
    await reader.cancel();
    expect(source.canceled).toBe(true);
    await expect(reading).resolves.toEqual({ done: true, value: undefined });
  });
});

describe('the time and the caller’s signal', () => {
  const packed = gzipSync('hive '.repeat(1_000));

  it('end a read that waits for more, each in its own way', async () => {
    const deadlines = fakeDeadlines();
    const caller = new AbortController();
    const start = () => {
      const { response } = sourceOf('gzip', [packed.subarray(0, 12)], 'silence');
      return mcpRejectionOf(
        unpackBody(response, { signal: caller.signal, timeoutMs: 7_000 }).text(),
      );
    };
    const late = start();
    await settle();
    expect(deadlines.map(({ ms }) => ms)).toEqual([7_000]);
    deadlines[0]?.pass();
    expect((await late).code).toBe(JsonRpcErrorCode.Timeout);

    const left = start();
    await settle();
    caller.abort();
    expect((await left).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });

  it('end the unpacking of a body that has arrived whole', async () => {
    const deadlines = fakeDeadlines();
    const { response } = sourceOf('gzip', [gzipSync(Buffer.alloc(20 * MB))]);
    const reader = readerOf(unpackBody(response, { timeoutMs }));
    await reader.read();
    deadlines[0]?.pass();
    const rest = async () => {
      while (!(await reader.read()).done);
    };
    expect((await mcpRejectionOf(rest())).code).toBe(JsonRpcErrorCode.Timeout);
  });

  it('end one that produces nothing', async () => {
    // Two million bytes of empty members under a second coding, over and over.
    const empty = gzipSync('');
    const members = Buffer.concat(Array(Math.ceil((2 * MB) / empty.byteLength)).fill(empty));
    const source = sourceOf('gzip, br', [brotliCompressSync(members)], 'silence');
    const caller = new AbortController();
    const reading = unpackBody(source.response, { signal: caller.signal, timeoutMs }).text();
    await settle();
    caller.abort();
    expect((await mcpRejectionOf(reading)).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });

  it('may have ended it before the first piece arrives, and then nothing starts', async () => {
    const { response } = sourceOf('gzip', [packed]);
    const reading = unpackBody(response, { signal: AbortSignal.abort(), timeoutMs }).text();
    expect((await mcpRejectionOf(reading)).code).toBe(JsonRpcErrorCode.RequestCancelled);
    // A decoder whose error nothing listens to would be reported against this run.
    await settle();
  });

  it('change nothing after the end', async () => {
    const deadlines = fakeDeadlines();
    const { response } = sourceOf('gzip', [packed]);
    await expect(unpackBody(response, { timeoutMs }).text()).resolves.toHaveLength(5_000);
    deadlines[0]?.pass();
    await settle();
  });
});

describe('a damaged body', () => {
  const text = Array.from({ length: 5_000 }, (_, i) => (i * i).toString(36)).join(' ');

  it.each([
    ['gzip', gzipSync(text)],
    ['deflate', deflateSync(text)],
    ['deflate', deflateRawSync(text)],
    ['br', brotliCompressSync(text)],
  ])('cut off under %s fails instead of ending early', async (coding, packed) => {
    for (const sizeBytes of [packed.byteLength - 1, packed.byteLength >> 1, 1]) {
      const { response } = sourceOf(coding, [packed.subarray(0, sizeBytes)]);
      const error = await mcpRejectionOf(unpackBody(response, { timeoutMs }).text());
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    }
  });

  it('that needs a larger window than HTTP allows zstd is refused', async () => {
    const packed = zstdCompressSync(Buffer.alloc(40 * MB, 'abc'), {
      params: { [constants.ZSTD_c_windowLog]: 25 },
    });
    const { response } = sourceOf('zstd', [packed]);
    const error = await mcpRejectionOf(unpackBody(response, { timeoutMs }).arrayBuffer());
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  });

  it('fails with the error of its connection when that is what broke', async () => {
    const broken = notFound('The connection was lost.');
    const { response } = sourceOf('gzip', [gzipSync(text).subarray(0, 100)], broken);
    expect(await mcpRejectionOf(unpackBody(response, { timeoutMs }).text())).toBe(broken);
  });
});

describe('the number of codings', () => {
  it.each([
    ['none', 'identity, '],
    ['one that is unknown', 'gzip, compress'],
    ['more than any host needs', Array(6).fill('gzip').join(', ')],
  ])('that leaves a body as it is: %s', (_name, coding) => {
    const { response } = sourceOf(coding, [gzipSync('x')]);
    expect(unpackBody(response, { timeoutMs })).toBe(response);
  });

  it('that is undone is up to five', async () => {
    let packed: Uint8Array = Buffer.from('hive');
    for (let i = 0; i < 5; i++) packed = gzipSync(packed);
    const { response } = sourceOf(Array(5).fill('gzip').join(', '), [packed]);
    await expect(unpackBody(response, { timeoutMs }).text()).resolves.toBe('hive');
  });
});

it('reads a body the same wherever its pieces are cut', async () => {
  const text = 'Käse, 蜂蜜 & honey. '.repeat(50);
  for (const [coding, packed] of [
    ['deflate', deflateRawSync(text)],
    ['zstd', zstdCompressSync(text)],
    ['gzip, br', brotliCompressSync(gzipSync(text))],
  ] as const) {
    const pieces = Array.from(packed, (_, i) => packed.subarray(i, i + 1));
    const { response } = sourceOf(coding, pieces);
    await expect(unpackBody(response, { timeoutMs }).text()).resolves.toBe(text);
  }
});
