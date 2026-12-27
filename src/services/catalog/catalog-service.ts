/**
 * @fileoverview The catalog as the tools use it: it finds the live store, runs each query on
 * a pool of worker threads under one deadline, and moves to a new store when a build
 * publishes one. The serving thread never calls SQLite.
 * @module services/catalog/catalog-service
 */

import { McpError, serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import { siblingModule, WorkerClient, WorkerDeadlineError } from '@/services/worker-client.js';
import type { CatalogOperations, CatalogWorkerRequest, StoreMissing } from './catalog-worker.js';
import type { FacetKind } from './schema.js';
import type { ShowReference } from './show-reference.js';
import type { SearchRequest } from './show-search.js';
import {
  type BuildStatus,
  findOtherVersionStore,
  findReadyStore,
  type ReadyStore,
  type StorePointer,
} from './store-files.js';
import type { PageRequest } from './store-reader.js';

const WORKERS = 2;

/** One deadline for a whole call, time spent waiting for a worker included. */
const CALL_SECONDS = 10;

/** How far into a call an empty result may still be explained. */
const EXPLAIN_MS = 5_000;

/** How long the pointer to the live store is trusted between queries. */
const POINTER_FRESH_MS = 5_000;

/** How often an idle server looks: a deleted store keeps its disk space until its last reader lets go. */
const POINTER_POLL_MS = 60_000;

/** An answer and the snapshot it came from. */
export interface Dated<Result> {
  result: Result;
  snapshotDate: string;
}

type Answer<Operation extends keyof CatalogOperations> = Dated<
  CatalogOperations[Operation]['result']
>;

/** Whether there is a catalog to query, and what its build is doing. */
export interface CatalogStatus {
  build: BuildStatus;
  /** Set when the only catalog here was built for another version of the server. */
  otherVersion?: StorePointer;
  store?: StorePointer;
}

export interface CatalogServiceOptions {
  /** The directory `current.json` is in. */
  dataDir: string;
  now?: () => number;
}

const isStoreMissing = (error: unknown) =>
  error instanceof McpError &&
  error.data?.reason === ('store_missing' satisfies StoreMissing['reason']);

/**
 * Every query rejects with `catalog_not_ready` when there is no store, `search_timed_out`
 * past the deadline, and the caller's own reason when it cancels.
 */
export class CatalogService {
  readonly #dataDir: string;
  readonly #now: () => number;
  readonly #poll: NodeJS.Timeout;
  readonly #workers = new WorkerClient({
    size: WORKERS,
    url: siblingModule('./catalog-worker', import.meta.url),
  });
  #checkedAt = Number.NEGATIVE_INFINITY;
  #store: ReadyStore | undefined;

  constructor({ dataDir, now = Date.now }: CatalogServiceOptions) {
    this.#dataDir = dataDir;
    this.#now = now;
    this.#poll = setInterval(() => this.#checkWhileIdle(), POINTER_POLL_MS).unref();
  }

  /** @throws {McpError} also `unknown_filter_value`. */
  search(request: SearchRequest, signal: AbortSignal): Promise<Answer<'search'>> {
    return this.#query('search', { ...request, explainUntil: Date.now() + EXPLAIN_MS }, signal);
  }

  /** The shows each reference names, in the order of the references. */
  lookup(
    references: readonly ShowReference[],
    signal: AbortSignal,
    otherOffset = 0,
  ): Promise<Answer<'lookup'>> {
    return this.#query('lookup', { references, otherOffset }, signal);
  }

  related(
    references: readonly ShowReference[],
    page: PageRequest,
    signal: AbortSignal,
  ): Promise<Answer<'related'>> {
    return this.#query('related', { references, ...page }, signal);
  }

  /** The values a filter accepts, those with the most shows first. */
  facets(kind: FacetKind, page: PageRequest, signal: AbortSignal): Promise<Answer<'facets'>> {
    return this.#query('facets', { kind, ...page }, signal);
  }

  /** Answers with or without a catalog. */
  async status(signal: AbortSignal): Promise<CatalogStatus> {
    const store = this.#liveStore()?.pointer;
    const otherVersion = store ? undefined : findOtherVersionStore(this.#dataDir);
    const build = await this.#ask<BuildStatus>(
      { operation: 'build_status', dataDir: this.#dataDir },
      withDeadline(signal),
    );
    return { build, ...(otherVersion && { otherVersion }), ...(store && { store }) };
  }

  /** Stops the workers and refuses further queries. */
  async close(): Promise<void> {
    clearInterval(this.#poll);
    await this.#workers.close();
  }

  async #query<Operation extends keyof CatalogOperations>(
    operation: Operation,
    request: CatalogOperations[Operation]['request'],
    signal: AbortSignal,
  ): Promise<Answer<Operation>> {
    const deadline = withDeadline(signal);
    const run = async (store: ReadyStore | undefined): Promise<Answer<Operation>> => {
      if (!store) {
        throw notReady(
          await this.#ask<BuildStatus>(
            { operation: 'build_status', dataDir: this.#dataDir },
            deadline,
          ),
          findOtherVersionStore(this.#dataDir) !== undefined,
        );
      }
      return {
        result: await this.#ask(
          { operation, request, store: store.path } as CatalogWorkerRequest,
          deadline,
        ),
        snapshotDate: store.pointer.snapshot_date,
      };
    };
    try {
      return await run(this.#liveStore());
    } catch (error) {
      if (!isStoreMissing(error)) throw error;
      this.#checkedAt = Number.NEGATIVE_INFINITY;
      return await run(this.#liveStore());
    }
  }

  async #ask<Result>(request: CatalogWorkerRequest, signal: AbortSignal): Promise<Result> {
    try {
      return await this.#workers.request<Result>(request, { signal });
    } catch (error) {
      if (!(error instanceof WorkerDeadlineError)) throw error;
      throw timeout(
        error.started
          ? `The catalog did not finish this request within ${CALL_SECONDS} seconds.`
          : `The catalog was busy with other requests for ${CALL_SECONDS} seconds, so this one never ran.`,
        { reason: 'search_timed_out' },
        { cause: error },
      );
    }
  }

  /** The store to query. Without one every call looks again, so a finished build is seen at once. */
  #liveStore(): ReadyStore | undefined {
    const now = this.#now();
    if (this.#store && now - this.#checkedAt < POINTER_FRESH_MS) return this.#store;
    const store = findReadyStore(this.#dataDir);
    if (this.#store && this.#store.path !== store?.path) this.#workers.recycle();
    this.#store = store;
    this.#checkedAt = now;
    return store;
  }

  #checkWhileIdle(): void {
    this.#checkedAt = Number.NEGATIVE_INFINITY;
    try {
      this.#liveStore();
    } catch {
      /** An unreadable pointer is reported by the next query, which looks again. */
    }
  }
}

/**
 * Why there is no catalog to query. While a build runs the answer is to wait, so the hint takes the
 * place of the one the tools declare, which says how to start a build.
 */
function notReady(status: BuildStatus, hasOtherVersion: boolean): McpError {
  const reason = 'catalog_not_ready';
  switch (status.build) {
    case 'running': {
      const { state } = status;
      const progress = state
        ? ` The build started at ${state.started_at} and is at the step "${state.step}".`
        : '';
      return serviceUnavailable(
        `The podcast catalog of this server is still being built.${progress}`,
        {
          reason,
          retryable: true,
          recovery: {
            hint: 'Do not start another build. Call this tool again in a few minutes; podcast_list_reference with topic coverage shows the step the build is at.',
          },
        },
      );
    }
    case 'failed':
      return serviceUnavailable(
        `No complete podcast catalog is available on this server: its last build stopped at the step "${status.state.step}".`,
        { reason },
      );
    case 'none':
      return serviceUnavailable(
        hasOtherVersion
          ? 'The podcast catalog on this server was built for another version of it and has to be built again.'
          : 'No complete podcast catalog is available on this server yet.',
        { reason },
      );
  }
}

function withDeadline(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(CALL_SECONDS * 1_000)]);
}

let service: CatalogService | undefined;

/** Starts the one instance the tools share. Called from `setup()`. */
export function initCatalogService(options: CatalogServiceOptions): void {
  service = new CatalogService(options);
}

export function getCatalogService(): CatalogService {
  if (!service) throw new Error('The catalog service was used before setup() started it.');
  return service;
}
