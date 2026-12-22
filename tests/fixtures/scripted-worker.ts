/**
 * @fileoverview A worker that does what a test tells it to, and shares memory with the test
 * so that each can wait for the other without sleeping.
 * @module tests/fixtures/scripted-worker
 */

import { threadId } from 'node:worker_threads';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';

/** Imported by URL: Node runs this file as it is, and would not find `source.js`. */
const { importSource } = (await import(
  new URL('./source.ts', import.meta.url).href
)) as typeof import('./source.js');
const { serveWorker } = await importSource<typeof import('@/services/worker-client.js')>(
  'services/worker-client.ts',
);

/** `gate` holds two cells: the worker sets the first when it arrives, the test the second to let it go on. */
export type Script =
  | { do: 'answer'; value: unknown }
  | { do: 'answer later'; value: unknown }
  | { do: 'count requests' }
  | { do: 'crash' }
  | { do: 'exit' }
  | { bytes: ArrayBuffer; do: 'measure' }
  | { do: 'name the thread' }
  | { do: 'fail'; how: 'mcp' | 'error' | 'text' }
  | { do: 'hold'; gate: SharedArrayBuffer }
  | { do: 'step until cancelled'; gate: SharedArrayBuffer }
  | { do: 'report closing'; gate: SharedArrayBuffer };

let requests = 0;
let closing: SharedArrayBuffer | undefined;

function arrive(gate: SharedArrayBuffer): Int32Array {
  const cells = new Int32Array(gate);
  Atomics.store(cells, 0, 1);
  return cells;
}

serveWorker({
  close() {
    if (closing) arrive(closing);
  },
  handle(payload, checkpoint) {
    const script = payload as Script;
    requests++;
    switch (script.do) {
      case 'answer':
        return script.value;
      case 'answer later':
        return new Promise((resolve) => setImmediate(() => resolve(script.value)));
      case 'count requests':
        return requests;
      case 'crash':
        setImmediate(() => {
          throw new Error('The worker fell over.');
        });
        return new Promise(() => {});
      case 'exit':
        process.exit(0);
        break;
      case 'measure':
        return script.bytes.byteLength;
      case 'name the thread':
        return threadId;
      case 'fail':
        if (script.how === 'mcp') {
          throw new McpError(JsonRpcErrorCode.NotFound, 'No such show.', {
            reason: 'unknown_show',
            tried: [1, 2],
          });
        }
        if (script.how === 'error') throw new RangeError('Out of range.');
        throw 'only a string';
      case 'hold':
        Atomics.wait(arrive(script.gate), 1, 0);
        return threadId;
      case 'step until cancelled': {
        const cells = arrive(script.gate);
        for (;;) {
          checkpoint();
          Atomics.wait(cells, 1, 0, 1);
        }
      }
      case 'report closing':
        closing = script.gate;
        return threadId;
    }
  },
});
