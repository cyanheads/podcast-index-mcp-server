/**
 * @fileoverview Reads publishers' files: from the worker's cache while a copy is fresh, else
 * over the network, once for every call that wants the same file at the same time. The limits
 * on requests, bytes and time are applied here, and here alone.
 * @module services/feeds/publisher-files
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  logger,
  type RequestContext,
  requestContextService,
  withExtra,
} from '@cyanheads/mcp-ts-core/utils';
import type { PublicFetch } from '@/services/public-fetch.js';
import {
  isTimeout,
  siblingModule,
  WorkerClient,
  WorkerDeadlineError,
  WorkerExitError,
} from '@/services/worker-client.js';
import {
  type CachedAnswer,
  describeFault,
  type FileAnswer,
  type FileFailureReason,
  type FileKind,
  type FileOperation,
  type FileOperations,
  type FileQuestion,
  fileKey,
  type LoadResult,
  type PublisherFile,
  type Validators,
} from './feed-index.js';
import type { FeedWorkerRequest } from './feed-worker.js';
import { type RequestBudget, type RequestPriority, RequestSlots } from './request-slots.js';

/** How long a host may send nothing, before its answer or in the middle of it. */
const SILENCE_MS = 10_000;
/**
 * Bounds one request, its body included. It is less than a call has, so that a host which sends
 * too slowly leaves time to answer from an older copy, or to try the next transcript file.
 */
const REQUEST_TIMEOUT_MS = 25_000;
const RETRY_DELAY_MS = 500;
const ATTEMPTS = 2;

const MB = 1_000_000;
const HOUR_MS = 3_600_000;

interface FilePolicy {
  /** How long a copy answers without asking the publisher again. */
  freshMs: number;
  /** The largest body read, after decompression. */
  maxBytes: number;
  /** How old a copy may be to stand in for a file that cannot be read. */
  staleMs: number;
}

const POLICIES: Readonly<Record<FileKind, FilePolicy>> = {
  chapters: { freshMs: HOUR_MS, maxBytes: MB, staleMs: 0 },
  feed: { freshMs: HOUR_MS / 4, maxBytes: 50 * MB, staleMs: 24 * HOUR_MS },
  transcript: { freshMs: HOUR_MS, maxBytes: 10 * MB, staleMs: 0 },
};

/** The call a file is read for. */
export interface FileCall {
  budget: RequestBudget;
  /** Correlates the log records of the requests made for it. */
  context?: RequestContext;
  /** Shared slot priority: primary reads use `'normal'`, optional extra pages use `'low'`. */
  priority?: RequestPriority;
  /** The caller's cancel and the call's deadline. */
  signal: AbortSignal;
}

export type FileReading<Operation extends FileOperation> =
  | {
      answer: FileOperations[Operation]['result'];
      /** Decoded byte length of the file body. */
      bodyBytes: number;
      /** Final URL of the fetched page (after redirects), or the requested URL. */
      finalUrl: string;
      /** Whether this answer came from a fresh cache hit without a network fetch. */
      fromCache: boolean;
      /** Whether an old copy stands in for one that could not be read just now. */
      isStale: boolean;
      ok: true;
      readAtMs: number;
    }
  | FileFailure;

/** Result of an optional extra-page read that may stop before fetching when a call's fetch cap is full. */
export type OptionalFileReading<Operation extends FileOperation> =
  FileReading<Operation> | { capped: true; ok: false };

/** Why there is no copy of a file. */
export interface FileFailure {
  /** What the host answered, when that was the reason. */
  httpStatus?: number;
  ok: false;
  reason: FileFailureReason;
}

interface AttemptFailure extends FileFailure {
  /** Whether another attempt right away may do better. */
  isTransient: boolean;
}

/** What a host sent. No `body` means that the copy with these validators is still current. */
interface Download {
  body?: ArrayBuffer;
  contentType?: string;
  finalUrl: string;
  ok: true;
  validators: Validators;
}

/** Each answer with the waiter it is for, who may have left while the worker had the body. */
interface Answered {
  bodyBytes: number;
  finalUrl: string;
  ok: true;
  readAtMs: number;
  replies: { answer: FileAnswer; waiter: Waiter }[];
}

/** A question waiting on a read, and the call that asks it. */
interface Waiter {
  call: FileCall;
  question: FileQuestion;
  reject: (error: unknown) => void;
  resolve: (reading: FileReading<FileOperation>) => void;
}

/** One read of one file, shared by every call that wants it. */
interface SharedRead {
  /** Aborted once nobody waits any more. */
  cancel: AbortController;
  /** The first caller's. */
  context: RequestContext;
  file: PublisherFile;
  /** The body has gone to the worker, so a new question can no longer travel with it. */
  isParsing: boolean;
  /** Those of the cached copy, while there may be one. */
  validators: Validators | undefined;
  waiters: Set<Waiter>;
}

export class PublisherFiles {
  readonly #fetch: PublicFetch;
  readonly #now: () => number;
  readonly #reads = new Map<string, SharedRead>();
  readonly #running = new Set<Promise<void>>();
  /** The files that took the worker's whole time or the worker itself, by key, and until when each is left alone. */
  readonly #setAside = new Map<string, number>();
  readonly #slots = new RequestSlots();
  /** One worker, so there is one cache, and what is asked while it has a body is answered after it. */
  readonly #worker = new WorkerClient({
    size: 1,
    url: siblingModule('./feed-worker', import.meta.url),
  });

  constructor({ fetch, now }: { fetch: PublicFetch; now: () => number }) {
    this.#fetch = fetch;
    this.#now = now;
  }

  /**
   * Asks a question of a file. One that cannot be read within the call's time is a failure
   * with a reason, not an error.
   * @throws the caller's own reason when it cancels, and any fault of this server.
   */
  async read<Operation extends FileOperation>(
    file: PublisherFile,
    question: { operation: Operation } & FileOperations[Operation]['request'],
    call: FileCall,
  ): Promise<FileReading<Operation>> {
    return (await this.#read(file, question as FileQuestion, call)) as FileReading<Operation>;
  }

  /**
   * Like {@link read}, but checks the fresh cache first and calls `tryClaimFetch` before
   * starting a network read. When `tryClaimFetch` returns `false`, stops with `{ ok: false, capped: true }`.
   */
  async readOptional<Operation extends FileOperation>(
    file: PublisherFile,
    question: { operation: Operation } & FileOperations[Operation]['request'],
    call: FileCall,
    tryClaimFetch: () => boolean,
  ): Promise<OptionalFileReading<Operation>> {
    return (await this.#read(
      file,
      question as FileQuestion,
      call,
      tryClaimFetch,
    )) as OptionalFileReading<Operation>;
  }

  /** Aborts every read, stops the worker, and refuses further questions. */
  async close(): Promise<void> {
    const closing = new Error('The server is shutting down.');
    for (const { cancel } of this.#reads.values()) cancel.abort(closing);
    await Promise.all([this.#worker.close(), ...this.#running]);
  }

  async #read(
    file: PublisherFile,
    question: FileQuestion,
    call: FileCall,
    tryClaimFetch?: () => boolean,
  ): Promise<OptionalFileReading<FileOperation>> {
    const { freshMs, staleMs } = POLICIES[file.kind];
    try {
      for (;;) {
        const cached = await this.#ask(file, question, freshMs, call);
        if (cached.hit) return toReading(cached, false, true);
        /** From here to the join is one turn, so a read never starts for a caller who has gone. */
        call.signal.throwIfAborted();
        if (this.#isSetAside(file)) return { ok: false, reason: 'too_large' };
        const existing = this.#reads.get(fileKey(file));
        /** The next question reaches the worker after the body, and finds the file in the cache. */
        if (existing?.isParsing) continue;
        if (tryClaimFetch && !tryClaimFetch()) return { capped: true, ok: false };
        const read = existing ?? this.#start(file, cached.validators, call);

        const reading = await this.#join(read, question, call);
        if (reading.ok || cached.readAtMs === undefined) return reading;
        const old = await this.#ask(file, question, staleMs, call);
        return old.hit ? toReading(old, true, false) : reading;
      }
    } catch (error) {
      if (isTimeout(call.signal.reason)) return { ok: false, reason: 'timed_out' };
      /** The call has time left, so the question held the worker for its whole limit, and would again. */
      if (error instanceof WorkerDeadlineError) return { ok: false, reason: 'too_large' };
      throw error;
    }
  }

  /** Asks the cache. A worker that dies on the question took its cache along, so that is a miss. */
  async #ask(
    file: PublisherFile,
    question: FileQuestion,
    maxAgeMs: number,
    call: FileCall,
  ): Promise<CachedAnswer> {
    const sinceMs = this.#now() - maxAgeMs;
    const request: FeedWorkerRequest = { action: 'ask', file, question, sinceMs };
    try {
      return await this.#worker.request<CachedAnswer>(request, {
        calls: () => [call],
        onWorkerLost: (error) => {
          if (error instanceof WorkerDeadlineError) this.#putAside(file);
        },
        signal: call.signal,
      });
    } catch (error) {
      if (!(error instanceof WorkerExitError)) throw error;
      logWorkerDeath(error, file, call.context);
      return { hit: false };
    }
  }

  /** Leaves a file alone for as long as a copy of it would be fresh. */
  #putAside(file: PublisherFile): void {
    const nowMs = this.#now();
    for (const [key, untilMs] of this.#setAside) {
      if (untilMs < nowMs) this.#setAside.delete(key);
    }
    this.#setAside.set(fileKey(file), nowMs + POLICIES[file.kind].freshMs);
  }

  #isSetAside(file: PublisherFile): boolean {
    const untilMs = this.#setAside.get(fileKey(file));
    return untilMs !== undefined && this.#now() <= untilMs;
  }

  // Shared reads

  /** Begins a read. It takes no slot before its first waiter joins, which the caller does next. */
  #start(
    file: PublisherFile,
    validators: Validators | undefined,
    { context }: FileCall,
  ): SharedRead {
    const read: SharedRead = {
      cancel: new AbortController(),
      context:
        context ?? requestContextService.createRequestContext({ operation: 'readPublisherFile' }),
      file,
      isParsing: false,
      validators,
      waiters: new Set(),
    };
    this.#reads.set(fileKey(file), read);
    const running = this.#run(read).finally(() => this.#running.delete(running));
    this.#running.add(running);
    return read;
  }

  /** Waits for a read together with whoever else does. The last to leave aborts it. */
  #join(
    read: SharedRead,
    question: FileQuestion,
    call: FileCall,
  ): Promise<FileReading<FileOperation>> {
    const { signal } = call;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        read.waiters.delete(waiter);
        if (read.waiters.size === 0) {
          this.#forget(read);
          read.cancel.abort(signal.reason);
        }
        reject(signal.reason);
      };
      const detach = () => signal.removeEventListener('abort', onAbort);
      const waiter: Waiter = {
        call,
        question,
        reject: (error) => {
          detach();
          reject(error);
        },
        resolve: (reading) => {
          detach();
          resolve(reading);
        },
      };
      signal.addEventListener('abort', onAbort, { once: true });
      read.waiters.add(waiter);
      this.#slots.admit();
    });
  }

  #forget(read: SharedRead): void {
    const key = fileKey(read.file);
    if (this.#reads.get(key) === read) this.#reads.delete(key);
  }

  /** Reads the file and settles every waiter. Never rejects. */
  async #run(read: SharedRead): Promise<void> {
    const { cancel, context, file, waiters } = read;
    try {
      const host = URL.parse(file.url)?.hostname ?? '';
      const budgets = () => [...waiters].map(({ call }) => call.budget);
      const priority = (): RequestPriority =>
        [...waiters].some(({ call }) => (call.priority ?? 'normal') === 'normal')
          ? 'normal'
          : 'low';
      const release = await this.#slots.take(host, budgets, cancel.signal, priority);
      let outcome: Answered | AttemptFailure;
      try {
        outcome = await this.#attempt(read);
        for (let made = 1; !outcome.ok && outcome.isTransient && made < ATTEMPTS; made++) {
          await untilAborted(pause(RETRY_DELAY_MS), cancel.signal);
          outcome = await this.#attempt(read);
        }
      } finally {
        /** Held through the parse, so there are never more bodies in memory than slots. */
        release();
      }
      this.#forget(read);
      if (outcome.ok) {
        const { bodyBytes, finalUrl, readAtMs, replies } = outcome;
        for (const { answer, waiter } of replies) {
          waiter.resolve({
            answer,
            bodyBytes,
            finalUrl,
            fromCache: false,
            isStale: false,
            ok: true,
            readAtMs,
          });
        }
        return;
      }
      const { httpStatus, reason } = outcome;
      const why = { reason, ...(httpStatus !== undefined && { httpStatus }) };
      logger.info(
        `Could not read a ${file.kind} file from ${host || 'an address that is not a URL'}.`,
        withExtra(context, why),
      );
      for (const waiter of waiters) waiter.resolve({ ok: false, ...why });
    } catch (error) {
      this.#forget(read);
      for (const waiter of waiters) waiter.reject(error);
    }
  }

  async #attempt(read: SharedRead): Promise<Answered | AttemptFailure> {
    const { file } = read;
    let download = await this.#download(read);
    const isConditional = Boolean(read.validators?.etag ?? read.validators?.lastModified);
    if (download.ok && !download.body && isConditional) {
      const { validators } = download;
      const readAtMs = this.#now();
      const answered = await this.#deliver(read, readAtMs, (questions) => ({
        action: 'renew',
        file,
        questions,
        readAtMs,
        validators,
      }));
      if (answered) return answered;
      /** The worker dropped its copy meanwhile, so the whole file is wanted after all. */
      read.validators = undefined;
      download = await this.#download(read);
    }
    if (!download.ok) return download;
    const { body, contentType, finalUrl, validators } = download;
    /** A 304 to a request that named no version. */
    if (!body) return { httpStatus: 304, isTransient: false, ok: false, reason: 'unreachable' };
    const readAtMs = this.#now();
    const answered = await this.#deliver(
      read,
      readAtMs,
      (questions) => ({
        action: 'load',
        body,
        file,
        finalUrl,
        questions,
        readAtMs,
        validators,
        ...(contentType && { contentType }),
      }),
      [body],
    );
    if (!answered) throw new Error('The feed worker gave no answer to a file it was sent.');
    return answered;
  }

  /** Makes one request. Rejects only when the read is no longer wanted. */
  async #download({
    cancel,
    context,
    file,
    validators,
  }: SharedRead): Promise<Download | AttemptFailure> {
    const exchange = new AbortController();
    const signal = AbortSignal.any([cancel.signal, exchange.signal]);
    const silence = setTimeout(
      () => exchange.abort(new DOMException('The host sent nothing for too long.', 'TimeoutError')),
      SILENCE_MS,
    );
    try {
      const response = await untilAborted(
        this.#fetch(file.url, {
          context,
          headers: {
            ...(validators?.etag && { 'If-None-Match': validators.etag }),
            ...(validators?.lastModified && { 'If-Modified-Since': validators.lastModified }),
          },
          signal,
          timeoutMs: REQUEST_TIMEOUT_MS,
        }),
        signal,
      );
      silence.refresh();
      const contentType = response.headers.get('content-type');
      const etag = response.headers.get('etag');
      const lastModified = response.headers.get('last-modified');
      const received: Download = {
        finalUrl: response.url || file.url,
        ok: true,
        validators: { ...(etag && { etag }), ...(lastModified && { lastModified }) },
        ...(contentType && { contentType }),
      };
      if (response.status === 304) return received;
      const body = await readBody(response, {
        maxBytes: POLICIES[file.kind].maxBytes,
        onPiece: () => silence.refresh(),
        signal,
      });
      return body ? { ...received, body } : { isTransient: false, ok: false, reason: 'too_large' };
    } catch (error) {
      cancel.signal.throwIfAborted();
      return toFailure(error);
    } finally {
      clearTimeout(silence);
      /** Ends whatever is left of it: the rest of a body over the cap, or a lookup still going. */
      exchange.abort();
    }
  }

  /**
   * Hands the worker a file with every question waiting on it by the time the worker takes it.
   * @returns `undefined` when the worker had no copy to renew.
   */
  async #deliver(
    read: SharedRead,
    readAtMs: number,
    toRequest: (questions: FileQuestion[]) => FeedWorkerRequest,
    transfer: ArrayBuffer[] = [],
  ): Promise<Answered | AttemptFailure | undefined> {
    const { cancel, context, file } = read;
    let waiters: Waiter[] = [];
    const makeRequest = () => {
      read.isParsing = true;
      waiters = [...read.waiters];
      return toRequest(waiters.map(({ question }) => question));
    };
    let result: LoadResult | undefined;
    try {
      result = await this.#worker.request<LoadResult | undefined>(makeRequest, {
        calls: () => Array.from(read.waiters, ({ call }) => call),
        onWorkerLost: () => this.#putAside(file),
        signal: cancel.signal,
        transfer,
      });
    } catch (error) {
      if (error instanceof WorkerExitError) logWorkerDeath(error, file, context);
      else if (!(error instanceof WorkerDeadlineError) || cancel.signal.aborted) throw error;
      /** The document took all of its memory or of its time, and would again. */
      return { isTransient: false, ok: false, reason: 'too_large' };
    }
    if (result?.ok) {
      /** Still parsing, as far as a newcomer is concerned: the cache answers it from here on. */
      const replies = result.answers.flatMap((answer, index) => {
        const waiter = waiters[index];
        return waiter ? [{ answer, waiter }] : [];
      });
      return {
        bodyBytes: result.bodyBytes,
        finalUrl: result.finalUrl,
        ok: true,
        readAtMs,
        replies,
      };
    }
    read.isParsing = false;
    if (!result) return;
    const { fault, reason } = result;
    if (fault) logger.error(`The ${file.kind} parser broke.`, withExtra(context, { fault }));
    return { isTransient: reason === 'truncated', ok: false, reason };
  }
}

/** Logs what the worker died of, without the message, which could quote a document. */
function logWorkerDeath(
  { cause }: WorkerExitError,
  { kind }: PublisherFile,
  context: RequestContext = requestContextService.createRequestContext({
    operation: 'readPublisherFile',
  }),
): void {
  logger.error(
    `The feed worker died while it had a ${kind} file.`,
    withExtra(context, { fault: describeFault(cause) }),
  );
}

function toReading(
  { answer, bodyBytes, finalUrl, readAtMs }: Extract<CachedAnswer, { hit: true }>,
  isStale: boolean,
  fromCache: boolean,
): FileReading<FileOperation> {
  return { answer, bodyBytes, finalUrl, fromCache, isStale, ok: true, readAtMs };
}

/** A request that failed on its own account, while its read was still wanted. */
function toFailure(error: unknown): AttemptFailure {
  /** A host that was silent for the whole limit is not given a second one. */
  if (isTimeout(error)) return { isTransient: false, ok: false, reason: 'unreachable' };
  if (!(error instanceof McpError)) throw error;
  const httpStatus = typeof error.data?.status === 'number' ? error.data.status : undefined;
  if (httpStatus !== undefined) {
    /** A host that says when to come back is not asked again sooner. */
    const isTransient = httpStatus >= 500 && error.data?.retryAfter === undefined;
    return { httpStatus, isTransient, ok: false, reason: 'unreachable' };
  }
  /** No connection, which may do better, or the end of the time a request has. */
  const isTransient = error.code === JsonRpcErrorCode.ServiceUnavailable;
  return { isTransient, ok: false, reason: 'unreachable' };
}

/**
 * The body after decompression, or `undefined` once it passes `maxBytes`.
 * @param options.onPiece Called for each piece that arrives.
 */
async function readBody(
  response: Response,
  { maxBytes, onPiece, signal }: { maxBytes: number; onPiece: () => void; signal: AbortSignal },
): Promise<ArrayBuffer | undefined> {
  if (Number(response.headers.get('content-length')) > maxBytes) return;
  const chunks: Uint8Array[] = [];
  let sizeBytes = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await untilAborted(reader.read(), signal);
    if (done) break;
    onPiece();
    sizeBytes += value.byteLength;
    if (sizeBytes > maxBytes) return;
    chunks.push(value);
  }
  /** Copied into a buffer of its own, which can be handed to the worker whole. */
  const body = new Uint8Array(sizeBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body.buffer;
}

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Settles with a promise, or with the signal's reason as soon as it aborts, whatever the
 * promise is still doing.
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
