/**
 * @fileoverview Request/response over worker threads, both halves of it. The main thread
 * keeps one queue and gives each worker a single request at a time, so a request can be
 * dropped while it waits, calls can take turns, and a worker stuck in one long native call
 * can be replaced without losing the requests behind it.
 * @module services/worker-client
 */

import { parentPort, type Transferable, Worker } from 'node:worker_threads';
import { type JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { Turns } from './turns.js';

const DEFAULT_STALL_MS = 10_000;
const CLOSE_GRACE_MS = 5_000;

/**
 * The compiled or source module beside the caller: `.ts` when the caller itself runs from
 * source, as it does under tests, else `.js`.
 * @param name Module path without its extension, such as `./catalog-worker`.
 */
export function siblingModule(name: string, importMetaUrl: string): URL {
  return new URL(`${name}${importMetaUrl.endsWith('.ts') ? '.ts' : '.js'}`, importMetaUrl);
}

/** Whether a signal's reason, or a thrown value, is a deadline's and not a caller's cancel. */
export function isTimeout(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === 'TimeoutError';
}

/** The request's own deadline passed, or its worker was replaced after running it too long. */
export class WorkerDeadlineError extends Error {
  /** Whether a worker had taken the request, or it only waited in the queue. */
  readonly started: boolean;

  constructor(started: boolean, options?: ErrorOptions) {
    super(
      started
        ? 'The worker did not finish the request in time.'
        : 'No worker was free to take the request in time.',
      options,
    );
    this.name = 'WorkerDeadlineError';
    this.started = started;
  }
}

/** The worker died while it was running the request. The message says what it died of. */
export class WorkerExitError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'WorkerExitError';
  }
}

/** How a failure crosses the thread boundary: a structured clone would drop `code` and `data`. */
type WireError =
  | { code: JsonRpcErrorCode; data?: Record<string, unknown>; kind: 'mcp'; message: string }
  | { kind: 'error'; message: string; name: string; stack?: string };

interface WorkerRequest {
  cancel: SharedArrayBuffer;
  id: number;
  kind: 'request';
  payload: unknown;
}

type ToWorker = WorkerRequest | { kind: 'close' };
type FromWorker = { id: number; value: unknown } | { error: WireError; id: number };

interface Job extends Pick<WorkerRequestOptions, 'onWorkerLost'> {
  readonly calls: () => Iterable<object>;
  readonly cancel: SharedArrayBuffer;
  readonly id: number;
  readonly payload: unknown;
  /** Settles the caller once. Later calls do nothing. */
  readonly reject: (error: unknown) => void;
  readonly resolve: (value: unknown) => void;
  started: boolean;
  readonly transfer: readonly Transferable[];
}

interface Slot {
  job?: Job | undefined;
  stallTimer?: NodeJS.Timeout | undefined;
  readonly worker: Worker;
}

export interface WorkerClientOptions {
  /** Workers to run at once. Each starts on the first request that needs it. */
  size: number;
  /** How long one request may hold a worker before the worker is replaced. */
  stallMs?: number;
  /** The worker's module, which calls {@link serveWorker}. */
  url: URL;
}

export interface WorkerRequestOptions {
  /**
   * The calls the request is for, which take turns at the workers. Asked for again each time a
   * worker comes free, since they can change while the request waits.
   * @default None, which waits in the order of arrival.
   */
  calls?: () => Iterable<object>;
  /** Told that the request took its worker with it, even when its caller has gone by then. */
  onWorkerLost?: (error: WorkerDeadlineError | WorkerExitError) => void;
  /** The caller's cancel combined with the call's deadline (`AbortSignal.any`). */
  signal: AbortSignal;
  /** Buffers handed over without a copy. */
  transfer?: readonly Transferable[];
}

export class WorkerClient {
  readonly #options: Required<WorkerClientOptions>;
  /** In the order of arrival. */
  readonly #queue: Job[] = [];
  readonly #slots = new Set<Slot>();
  readonly #turns = new Turns();
  /** Workers taken out of service that have not exited yet. */
  readonly #leaving = new Set<Slot>();
  #closed = false;
  #nextId = 1;

  constructor(options: WorkerClientOptions) {
    this.#options = { stallMs: DEFAULT_STALL_MS, ...options };
  }

  /**
   * Runs one request on a worker.
   * @param payload What the handler gets, or a function that makes it when a worker takes the request.
   * @throws {WorkerDeadlineError} when `signal` aborts with a `TimeoutError`, or the worker
   *   is replaced while running this request.
   * @throws {WorkerExitError} when the worker dies while running this request.
   * @throws the signal's own reason when the caller cancels, and whatever the handler threw.
   */
  request<T>(
    payload: unknown,
    { calls = () => [], onWorkerLost, signal, transfer = [] }: WorkerRequestOptions,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.#closed) {
        reject(new Error('The worker client is closed.'));
        return;
      }
      const cancel = new SharedArrayBuffer(4);
      const onAbort = () => {
        Atomics.store(new Int32Array(cancel), 0, 1);
        const queued = this.#queue.indexOf(job);
        if (queued !== -1) this.#queue.splice(queued, 1);
        const { reason } = signal;
        job.reject(
          isTimeout(reason) ? new WorkerDeadlineError(job.started, { cause: reason }) : reason,
        );
      };
      const detach = () => signal.removeEventListener('abort', onAbort);
      const job: Job = {
        id: this.#nextId++,
        payload,
        transfer,
        calls,
        cancel,
        started: false,
        ...(onWorkerLost && { onWorkerLost }),
        resolve: (value) => {
          detach();
          resolve(value as T);
        },
        reject: (error) => {
          detach();
          reject(error);
        },
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      this.#queue.push(job);
      this.#pump();
    });
  }

  /**
   * Retires every worker after the request it is running, letting it release what it holds.
   * New workers start on demand, so requests already queued are not affected.
   */
  recycle(): void {
    for (const slot of [...this.#slots]) {
      this.#slots.delete(slot);
      this.#leaving.add(slot);
      if (!slot.job) this.#askToClose(slot);
    }
    this.#pump();
  }

  /** Rejects what is waiting, stops every worker, and refuses further requests. */
  async close(): Promise<void> {
    this.#closed = true;
    const closing = new Error('The server is shutting down.');
    for (const job of this.#queue.splice(0)) job.reject(closing);
    const slots = [...this.#slots, ...this.#leaving];
    this.#slots.clear();
    await Promise.all(
      slots.map((slot) => {
        clearTimeout(slot.stallTimer);
        slot.job?.reject(closing);
        slot.job = undefined;
        return slot.worker.terminate();
      }),
    );
  }

  #pump(): void {
    while (this.#queue.length > 0) {
      let slot = [...this.#slots].find((candidate) => !candidate.job);
      if (!slot && this.#slots.size < this.#options.size) slot = this.#spawn();
      if (!slot) return;
      const job = this.#turns.next(this.#queue, ({ calls }) => calls());
      if (!job) return;
      this.#queue.splice(this.#queue.indexOf(job), 1);
      this.#turns.take(job.calls());
      this.#run(slot, job);
    }
  }

  #spawn(): Slot {
    const slot: Slot = { worker: new Worker(this.#options.url) };
    slot.worker.on('message', (reply: FromWorker) => this.#onReply(slot, reply));
    slot.worker.on('error', (error) => this.#onGone(slot, error));
    slot.worker.on('exit', () => this.#onGone(slot, new Error('The worker exited early.')));
    this.#slots.add(slot);
    return slot;
  }

  #run(slot: Slot, job: Job): void {
    const { cancel, id, payload } = job;
    try {
      const message: ToWorker = {
        kind: 'request',
        id,
        payload: typeof payload === 'function' ? payload() : payload,
        cancel,
      };
      slot.worker.postMessage(message, job.transfer);
    } catch (error) {
      /** There is no payload, or it cannot cross to a thread: the caller's fault and not the worker's. */
      job.reject(error);
      return;
    }
    slot.job = job;
    job.started = true;
    slot.worker.ref();
    slot.stallTimer = setTimeout(() => this.#replace(slot), this.#options.stallMs).unref();
  }

  #onReply(slot: Slot, reply: FromWorker): void {
    const { job } = slot;
    if (job?.id !== reply.id) return;
    clearTimeout(slot.stallTimer);
    slot.job = undefined;
    /** An idle worker must not keep the process alive. */
    slot.worker.unref();
    if ('error' in reply) job.reject(fromWire(reply.error));
    else job.resolve(reply.value);
    if (this.#leaving.has(slot)) this.#askToClose(slot);
    this.#pump();
  }

  /** The worker is inside one native call that cannot be interrupted: leave it to die and move on. */
  #replace(slot: Slot): void {
    this.#slots.delete(slot);
    this.#leaving.add(slot);
    this.#lose(slot, new WorkerDeadlineError(true));
    this.#terminate(slot);
    this.#pump();
  }

  /** Ends the request a worker was running when it was lost, if there was one. */
  #lose(slot: Slot, error: WorkerDeadlineError | WorkerExitError): void {
    const { job } = slot;
    slot.job = undefined;
    job?.onWorkerLost?.(error);
    job?.reject(error);
  }

  #askToClose(slot: Slot): void {
    slot.worker.postMessage({ kind: 'close' } satisfies ToWorker);
    slot.stallTimer = setTimeout(() => this.#terminate(slot), CLOSE_GRACE_MS).unref();
  }

  /** `terminate()` settles once the worker's current native call returns; its `exit` event does the bookkeeping. */
  #terminate(slot: Slot): void {
    slot.worker.unref();
    slot.worker.terminate().catch((error: unknown) => this.#onGone(slot, error));
  }

  #onGone(slot: Slot, error: unknown): void {
    clearTimeout(slot.stallTimer);
    this.#slots.delete(slot);
    this.#leaving.delete(slot);
    this.#lose(slot, new WorkerExitError(error));
    if (!this.#closed) this.#pump();
  }
}

function toWire(error: unknown): WireError {
  if (error instanceof McpError) {
    return {
      kind: 'mcp',
      code: error.code,
      message: error.message,
      ...(error.data && { data: error.data }),
    };
  }
  if (error instanceof Error) {
    return {
      kind: 'error',
      name: error.name,
      message: error.message,
      ...(error.stack !== undefined && { stack: error.stack }),
    };
  }
  return { kind: 'error', name: 'Error', message: String(error) };
}

function fromWire(wire: WireError): Error {
  if (wire.kind === 'mcp') return new McpError(wire.code, wire.message, wire.data);
  const error = new Error(wire.message);
  error.name = wire.name;
  if (wire.stack !== undefined) error.stack = wire.stack;
  return error;
}

/** Throws once nobody waits for the answer, so long work calls it between its steps. */
export type Checkpoint = () => void;

/** What a worker module does with a request. */
export interface WorkerHandler {
  /** Releases what the worker holds before it exits. */
  close?(): void;
  handle(payload: unknown, checkpoint: Checkpoint): unknown;
}

/** The worker's half: answers requests one at a time until asked to close. */
export function serveWorker(handler: WorkerHandler): void {
  if (!parentPort) throw new Error('This module runs only as a worker thread.');
  const port = parentPort;
  port.on('message', async (message: ToWorker) => {
    if (message.kind === 'close') {
      handler.close?.();
      port.close();
      return;
    }
    const { id, payload } = message;
    const cancelled = new Int32Array(message.cancel);
    const checkpoint: Checkpoint = () => {
      if (Atomics.load(cancelled, 0) === 1) throw new Error('The caller has gone.');
    };
    let reply: FromWorker;
    try {
      checkpoint();
      reply = { id, value: await handler.handle(payload, checkpoint) };
    } catch (error) {
      reply = { id, error: toWire(error) };
    }
    port.postMessage(reply);
  });
}
