/**
 * @fileoverview Requests over real worker threads: deadlines, cancels, and which worker gets
 * replaced. A worker is held inside a blocking call through shared memory, and only the main
 * thread's timers are fake, so no test waits on the clock.
 * @module tests/services/worker-client.test
 */

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  serveWorker,
  siblingModule,
  WorkerClient,
  WorkerDeadlineError,
  WorkerExitError,
} from '@/services/worker-client.js';
import type { Script } from '../fixtures/scripted-worker.js';
import { rejectionOf } from '../helpers/failures.js';

const url = new URL('../fixtures/scripted-worker.ts', import.meta.url);
const stallMs = 10_000;

/** Shared memory through which a test sees a worker arrive somewhere, and lets it go on. */
class Gate {
  readonly buffer = new SharedArrayBuffer(8);
  readonly #cells = new Int32Array(this.buffer);

  async arrival(): Promise<void> {
    while (Atomics.load(this.#cells, 0) === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  open(): void {
    Atomics.store(this.#cells, 1, 1);
    Atomics.notify(this.#cells, 1);
  }
}

const clients: WorkerClient[] = [];

function start(options: { size?: number; url?: URL } = {}) {
  const client = new WorkerClient({ size: 1, stallMs, url, ...options });
  clients.push(client);
  /** A caller that waits as long as it takes, unless given another signal. */
  const ask = <T>(script: Script, signal = new AbortController().signal) =>
    client.request<T>(script, { signal });
  const hold = (gate: Gate, signal?: AbortSignal) =>
    ask<number>({ do: 'hold', gate: gate.buffer }, signal);
  const thread = () => ask<number>({ do: 'name the thread' });
  return { ask, client, hold, thread };
}

/** What `AbortSignal.timeout()` aborts with. */
const timedOut = () => new DOMException('The operation timed out.', 'TimeoutError');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  vi.useRealTimers();
});

describe('a request', () => {
  it('resolves to what the handler returns, now or later', async () => {
    const { ask } = start();
    const value = { list: [1, null, 'é'], map: new Map([['a', 1]]) };
    await expect(ask({ do: 'answer', value })).resolves.toEqual(value);
    await expect(ask({ do: 'answer later', value: 7 })).resolves.toBe(7);
    await expect(ask({ do: 'answer', value: undefined })).resolves.toBeUndefined();
  });

  it('rejects with the handler’s McpError, code and data included', async () => {
    const { ask } = start();
    const error = await rejectionOf(ask({ do: 'fail', how: 'mcp' }));
    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'unknown_show', tried: [1, 2] },
      message: 'No such show.',
    });
  });

  it('rejects with the name, message and stack of any other error', async () => {
    const { ask } = start();
    const error = await rejectionOf(ask({ do: 'fail', how: 'error' }));
    expect(error).toMatchObject({ message: 'Out of range.', name: 'RangeError' });
    expect((error as Error).stack).toContain('scripted-worker');
    await expect(ask({ do: 'fail', how: 'text' })).rejects.toThrow('only a string');
  });

  it('leaves the worker in service after a failure', async () => {
    const { ask, thread } = start();
    const first = await thread();
    await rejectionOf(ask({ do: 'fail', how: 'mcp' }));
    await expect(thread()).resolves.toBe(first);
  });

  it('hands buffers over without a copy', async () => {
    const { client } = start();
    const bytes = new ArrayBuffer(1_000_000);
    const { signal } = new AbortController();
    const size = client.request({ bytes, do: 'measure' }, { signal, transfer: [bytes] });
    await expect(size).resolves.toBe(1_000_000);
    expect(bytes.byteLength).toBe(0);
  });
});

describe('the queue', () => {
  it('gives one worker one request at a time, in order', async () => {
    const { ask, hold } = start();
    const gate = new Gate();
    const settled: string[] = [];
    const all = [
      hold(gate).then(() => settled.push('held')),
      ...['a', 'b', 'c'].map((value) =>
        ask<string>({ do: 'answer', value }).then((answer) => settled.push(answer)),
      ),
    ];
    await gate.arrival();
    expect(settled).toEqual([]);
    gate.open();
    await Promise.all(all);
    expect(settled).toEqual(['held', 'a', 'b', 'c']);
  });

  it('runs as many requests at once as there are workers, and starts none it does not need', async () => {
    const { hold, thread } = start({ size: 2 });
    const first = await thread();
    await expect(thread()).resolves.toBe(first);

    const gates = [new Gate(), new Gate()] as const;
    const held = gates.map((gate) => hold(gate));
    await Promise.all(gates.map((gate) => gate.arrival()));
    const third = thread();
    gates[1].open();
    const second = await held[1];
    expect(second).not.toBe(first);
    // The third request went to whichever worker came free, while the first is still held.
    await expect(third).resolves.toBe(second);
    gates[0].open();
    await expect(held[0]).resolves.toBe(first);
  });
});

describe('requests of several calls', () => {
  /** One worker held by a request of the first call, and requests that say when they are answered. */
  async function startLine(first: object) {
    const { client } = start();
    const { signal } = new AbortController();
    const answered: string[] = [];
    const send = (value: string, calls: readonly object[]) =>
      client
        .request<string>({ do: 'answer', value }, { calls: () => calls, signal })
        .then((answer) => answered.push(answer));
    const hold = async (call: object) => {
      const gate = new Gate();
      const held = client.request(
        { do: 'hold', gate: gate.buffer },
        { calls: () => [call], signal },
      );
      return { gate, held };
    };
    const { gate, held } = await hold(first);
    await gate.arrival();
    return { answered, gate, held, hold, send };
  }

  it('are taken in turn, and those of one call in order', async () => {
    const [a, b] = [{}, {}];
    const { answered, gate, send } = await startLine(a);
    const all = [
      ...['a1', 'a2', 'a3'].map((value) => send(value, [a])),
      ...['b1', 'b2'].map((value) => send(value, [b])),
    ];
    gate.open();
    await Promise.all(all);
    expect(answered).toEqual(['b1', 'a1', 'b2', 'a2', 'a3']);
  });

  it('go first for a call that has had no turn yet, however long the others have waited', async () => {
    const [a, b, c] = [{}, {}, {}];
    const { answered, gate, hold, send } = await startLine(a);
    const later = [send('a1', [a]), send('a2', [a])];
    const second = await hold(b);
    gate.open();
    await second.gate.arrival();
    later.push(send('b1', [b]), send('c1', [c]));
    second.gate.open();
    await Promise.all(later);
    expect(answered).toEqual(['c1', 'a1', 'b1', 'a2']);
  });

  it('go in the turn of any call that wants them, one that joined while they waited included', async () => {
    const [a, b] = [{}, {}];
    const { answered, gate, send } = await startLine(a);
    const callers = [a];
    const all = [send('a1', [a]), send('shared', callers), send('a2', [a])];
    callers.push(b);
    gate.open();
    await Promise.all(all);
    expect(answered).toEqual(['shared', 'a1', 'a2']);
  });

  it('take the turn of every call they are for', async () => {
    const [a, b] = [{}, {}];
    const { answered, gate, send } = await startLine(a);
    const all = [send('shared', [a, b]), send('a1', [a]), send('b1', [b]), send('c1', [{}])];
    gate.open();
    await Promise.all(all);
    expect(answered).toEqual(['shared', 'c1', 'a1', 'b1']);
  });
});

describe('a payload given as a function', () => {
  it('is made when a worker takes the request', async () => {
    const { client, hold } = start();
    const { signal } = new AbortController();
    const gate = new Gate();
    const running = hold(gate);
    await gate.arrival();
    const words = ['early'];
    const answer = client.request<string[]>(() => ({ do: 'answer', value: words }), { signal });
    words.push('late');
    gate.open();
    await running;
    await expect(answer).resolves.toEqual(['early', 'late']);
  });

  it('that throws fails its own request, and leaves the worker serving', async () => {
    const { client, thread } = start();
    const first = await thread();
    const { signal } = new AbortController();
    const error = new Error('Nothing to send.');
    const failing = client.request(
      () => {
        throw error;
      },
      { signal },
    );
    await expect(failing).rejects.toBe(error);
    await expect(thread()).resolves.toBe(first);
  });
});

describe('the loss of a worker', () => {
  /** Sends a request that notes what it is told of its worker's loss. */
  function sendWatched(script: Script, signal = new AbortController().signal) {
    const { client, thread } = start();
    const losses: unknown[] = [];
    const answer = client.request(script, { onWorkerLost: (error) => losses.push(error), signal });
    return { answer, losses, thread };
  }

  it('is told to the request that ran out of time, even after its caller has gone', async () => {
    const stayed = sendWatched({ do: 'hold', gate: new Gate().buffer });
    const outcome = rejectionOf(stayed.answer);
    await vi.advanceTimersByTimeAsync(stallMs);
    expect(stayed.losses).toEqual([await outcome]);

    const gate = new Gate();
    const caller = new AbortController();
    const left = sendWatched({ do: 'hold', gate: gate.buffer }, caller.signal);
    const gone = rejectionOf(left.answer);
    await gate.arrival();
    caller.abort(new Error('Gone.'));
    await gone;
    expect(left.losses).toEqual([]);
    await vi.advanceTimersByTimeAsync(stallMs);
    expect(left.losses).toEqual([expect.any(WorkerDeadlineError)]);
  });

  it('is told to the request the worker died of', async () => {
    const { answer, losses } = sendWatched({ do: 'crash' });
    const error = await rejectionOf(answer);
    expect(error).toBeInstanceOf(WorkerExitError);
    expect(losses).toEqual([error]);
  });

  it('is not told to a request that was answered, failed, or was given up in time', async () => {
    const answered = sendWatched({ do: 'answer', value: 1 });
    await answered.answer;
    const failed = sendWatched({ do: 'fail', how: 'error' });
    await rejectionOf(failed.answer);

    const gate = new Gate();
    const caller = new AbortController();
    const left = sendWatched({ do: 'hold', gate: gate.buffer }, caller.signal);
    const gone = rejectionOf(left.answer);
    await gate.arrival();
    caller.abort(new Error('Gone.'));
    await gone;
    gate.open();
    await left.thread();

    for (const { thread } of [answered, failed, left]) await thread();
    await vi.advanceTimersByTimeAsync(stallMs * 2);
    expect([answered, failed, left].flatMap(({ losses }) => losses)).toEqual([]);
  });

  it('is not told to a request that only waited behind it', async () => {
    const { client, hold } = start();
    const { signal } = new AbortController();
    const stuck = rejectionOf(hold(new Gate()));
    const onWorkerLost = vi.fn();
    const behind = client.request({ do: 'answer', value: 'b' }, { onWorkerLost, signal });
    await vi.advanceTimersByTimeAsync(stallMs);
    await stuck;
    await expect(behind).resolves.toBe('b');
    expect(onWorkerLost).not.toHaveBeenCalled();
  });
});

describe('a caller that gives up', () => {
  it('before the request never reaches a worker', async () => {
    const { ask } = start();
    const reason = new Error('Gone.');
    await expect(ask({ do: 'answer', value: 1 }, AbortSignal.abort(reason))).rejects.toBe(reason);
    const late = await rejectionOf(ask({ do: 'answer', value: 1 }, AbortSignal.abort(timedOut())));
    expect(late).toMatchObject({ name: 'WorkerDeadlineError', started: false });
    await expect(ask({ do: 'count requests' })).resolves.toBe(1);
  });

  it('while queued is dropped, and the request ahead of it is left alone', async () => {
    const { ask, client, hold } = start();
    const gate = new Gate();
    const caller = new AbortController();
    const deadline = new AbortController();
    const running = hold(gate);
    const bytes = new ArrayBuffer(8);
    const cancelled = rejectionOf(
      client.request({ bytes, do: 'measure' }, { signal: caller.signal, transfer: [bytes] }),
    );
    const expired = rejectionOf(ask({ do: 'answer', value: 2 }, deadline.signal));
    const behind = ask({ do: 'count requests' });
    await gate.arrival();

    const reason = new Error('Gone.');
    caller.abort(reason);
    expect(await cancelled).toBe(reason);
    const cause = timedOut();
    deadline.abort(cause);
    const error = await expired;
    expect(error).toBeInstanceOf(WorkerDeadlineError);
    expect(error).toMatchObject({
      cause,
      message: 'No worker was free to take the request in time.',
      started: false,
    });

    gate.open();
    await expect(running).resolves.toBeTypeOf('number');
    // The held request and this one, on one worker: neither dropped request ran, and nothing was replaced.
    await expect(behind).resolves.toBe(2);
    expect(bytes.byteLength, 'the buffer was never handed over').toBe(8);
  });

  it('while it runs is answered at once, and the worker stays when it finishes in time', async () => {
    const { hold, thread } = start();
    const first = await thread();
    const gate = new Gate();
    const deadline = new AbortController();
    const running = rejectionOf(hold(gate, deadline.signal));
    await gate.arrival();
    deadline.abort(timedOut());
    expect(await running).toMatchObject({
      message: 'The worker did not finish the request in time.',
      name: 'WorkerDeadlineError',
      started: true,
    });

    const next = thread();
    await vi.advanceTimersByTimeAsync(stallMs - 1);
    gate.open();
    await expect(next).resolves.toBe(first);
  });

  it('while it runs ends work that checks for it', async () => {
    const { ask, thread } = start();
    const first = await thread();
    const gate = new Gate();
    const caller = new AbortController();
    const reason = new Error('Gone.');
    const running = ask({ do: 'step until cancelled', gate: gate.buffer }, caller.signal);
    const outcome = rejectionOf(running);
    await gate.arrival();
    caller.abort(reason);
    expect(await outcome).toBe(reason);
    // The gate never opens: only the checkpoint can have freed the worker.
    await expect(thread()).resolves.toBe(first);
  });

  it('after the answer changes nothing', async () => {
    const { ask, thread } = start();
    const caller = new AbortController();
    const first = await ask({ do: 'name the thread' }, caller.signal);
    caller.abort();
    await expect(thread()).resolves.toBe(first);
  });
});

describe('a stuck worker', () => {
  it('is replaced after the stall time, and the requests behind it still run', async () => {
    const { ask, hold, thread } = start();
    const first = await thread();
    const stuck = rejectionOf(hold(new Gate()));
    const behind = [thread(), ask({ do: 'answer', value: 'b' }), ask({ do: 'answer', value: 'c' })];
    const settled = vi.fn();
    void stuck.then(settled);

    await vi.advanceTimersByTimeAsync(stallMs - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const error = await stuck;
    expect(error).toBeInstanceOf(WorkerDeadlineError);
    expect(error).toMatchObject({ started: true });

    const [second, ...answers] = await Promise.all(behind);
    expect(second).not.toBe(first);
    expect(answers).toEqual(['b', 'c']);
  });

  it('is replaced even when its caller has already gone', async () => {
    const { hold, thread } = start();
    const first = await thread();
    const gate = new Gate();
    const caller = new AbortController();
    const outcome = rejectionOf(hold(gate, caller.signal));
    await gate.arrival();
    caller.abort();
    await outcome;
    const next = thread();
    await vi.advanceTimersByTimeAsync(stallMs);
    await expect(next).resolves.not.toBe(first);
  });

  it('does not take the other workers with it', async () => {
    const { hold } = start({ size: 2 });
    const healthy = new Gate();
    const stuck = rejectionOf(hold(new Gate()));
    await vi.advanceTimersByTimeAsync(stallMs / 2);
    const other = hold(healthy);
    await healthy.arrival();
    await vi.advanceTimersByTimeAsync(stallMs / 2);
    expect(await stuck).toBeInstanceOf(WorkerDeadlineError);
    healthy.open();
    await expect(other).resolves.toBeTypeOf('number');
  });
});

describe('a healthy worker', () => {
  it('is not blamed for the time a request spent waiting for it', async () => {
    const { hold } = start();
    const gates = [new Gate(), new Gate(), new Gate()] as const;
    const held = gates.map((gate) => hold(gate));
    // Each takes almost the whole stall time, so the last has waited for twice that when it starts.
    for (const gate of gates) {
      await gate.arrival();
      await vi.advanceTimersByTimeAsync(stallMs - 1);
      gate.open();
    }
    const threads = await Promise.all(held);
    expect(new Set(threads).size).toBe(1);
  });

  it('stays in service however long it is idle', async () => {
    const { thread } = start();
    const first = await thread();
    await vi.advanceTimersByTimeAsync(stallMs * 100);
    await expect(thread()).resolves.toBe(first);
  });

  it('does not keep the process alive', async ({ signal }) => {
    const script = fileURLToPath(new URL('../fixtures/idle-client.ts', import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [script], { signal });
    expect(stdout).toBe('done');
  });
});

describe('a worker that dies', () => {
  it.each([
    ['crash', 'The worker fell over.'],
    ['exit', 'The worker exited early.'],
  ] as const)('of a %s fails only its own request', async (how, message) => {
    const { ask, thread } = start();
    const first = await thread();
    const dying = rejectionOf(ask({ do: how }));
    const behind = thread();
    expect(await dying).toMatchObject({ message });
    await expect(behind).resolves.not.toBe(first);
  });

  it('while loading fails every request instead of leaving it waiting', async () => {
    const { ask } = start({ url: new URL('../fixtures/no-such-worker.ts', import.meta.url) });
    const outcomes = await Promise.allSettled([
      ask({ do: 'answer', value: 1 }),
      ask({ do: 'answer', value: 2 }),
    ]);
    expect(outcomes.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
  });
});

describe('recycle', () => {
  it('lets an idle worker release what it holds, and starts a new one on demand', async () => {
    const { ask, client, thread } = start();
    const released = new Gate();
    const first = await ask({ do: 'report closing', gate: released.buffer });
    client.recycle();
    await released.arrival();
    await expect(thread()).resolves.not.toBe(first);
  });

  it('lets a busy worker finish, while a new one takes the requests behind it', async () => {
    const { ask, client, hold, thread } = start();
    const released = new Gate();
    const first = await ask({ do: 'report closing', gate: released.buffer });
    const gate = new Gate();
    const running = hold(gate);
    const queued = thread();
    await gate.arrival();

    client.recycle();
    const second = await queued;
    expect(second).not.toBe(first);
    await expect(thread()).resolves.toBe(second);
    gate.open();
    await expect(running).resolves.toBe(first);
    await released.arrival();
  });

  it('still replaces a retired worker that is stuck', async () => {
    const { client, hold } = start();
    const gate = new Gate();
    const stuck = rejectionOf(hold(gate));
    await gate.arrival();
    client.recycle();
    await vi.advanceTimersByTimeAsync(stallMs);
    expect(await stuck).toBeInstanceOf(WorkerDeadlineError);
  });
});

describe('close', () => {
  it('rejects running and waiting requests, stops a blocked worker, and refuses new requests', async () => {
    const { ask, client, hold } = start();
    const gate = new Gate();
    const running = rejectionOf(hold(gate));
    const waiting = rejectionOf(ask({ do: 'answer', value: 1 }));
    await gate.arrival();
    await client.close();
    expect(await running).toMatchObject({ message: 'The server is shutting down.' });
    expect(await waiting).toMatchObject({ message: 'The server is shutting down.' });
    await expect(ask({ do: 'answer', value: 1 })).rejects.toThrow('The worker client is closed.');
  });

  it('can be called twice, and before any worker has started', async () => {
    const { client } = start();
    await client.close();
    await expect(client.close()).resolves.toBeUndefined();
  });
});

describe('siblingModule', () => {
  it.each([
    ['file:///app/dist/services/catalog/service.js', 'file:///app/dist/services/catalog/reader.js'],
    ['file:///app/src/services/catalog/service.ts', 'file:///app/src/services/catalog/reader.ts'],
  ])('finds the file beside %s', (caller, expected) => {
    expect(siblingModule('./reader', caller).href).toBe(expected);
  });
});

describe('serveWorker', () => {
  it('refuses to run on the main thread', () => {
    expect(() => serveWorker({ handle: () => 1 })).toThrow('runs only as a worker thread');
  });
});

describe('a payload that cannot cross to a thread', () => {
  const uncloneable = { do: 'answer', value: () => 1 } as unknown as Script;

  it('fails its own request and leaves the worker serving', async () => {
    const { ask, thread } = start();
    const first = await thread();
    expect(await rejectionOf(ask(uncloneable))).toMatchObject({ name: 'DataCloneError' });
    await vi.advanceTimersByTimeAsync(stallMs * 2);
    expect(await thread()).toBe(first);
  });

  it('fails while queued without holding up the requests behind it', async () => {
    const { ask, hold, thread } = start();
    const gate = new Gate();
    const held = hold(gate);
    await gate.arrival();
    const queued = rejectionOf(ask(uncloneable));
    const next = thread();
    gate.open();
    await held;
    expect(await queued).toMatchObject({ name: 'DataCloneError' });
    expect(await next).toBeTypeOf('number');
  });
});
