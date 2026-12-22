/**
 * @fileoverview Real worker threads running the server's real workers, which a test can hold at a
 * known place, count and kill. `catalog-workers.ts` and `feed-workers.ts` each describe one kind.
 * @module tests/helpers/held-workers
 */

import type { Worker } from 'node:worker_threads';

type Threads = typeof import('node:worker_threads');

/** What the fixture `held-thread.ts` is started with. */
export interface HeldThreadData {
  /** The cells below. */
  control: SharedArrayBuffer;
  /** The number of each place, from 1. */
  places: Readonly<Record<string, number>>;
}

const HOLD = 0;
const ARRIVALS = 1;
const COUNT = 2;

export class HeldWorkers<Place extends string> {
  readonly data: HeldThreadData & { places: Readonly<Record<Place, number>> };
  /** The end of the path of the server's own worker module. */
  readonly module: string;
  /** Every thread started since the last {@link reset}, ended ones included. */
  readonly threads: Worker[] = [];
  readonly #cells: Int32Array;
  readonly #fixture: URL;

  constructor(options: {
    /** The module in `tests/fixtures/` that is started instead, and runs the server's. */
    fixture: string;
    module: string;
    places: Readonly<Record<Place, number>>;
  }) {
    const control = new SharedArrayBuffer(12);
    this.data = { control, places: options.places };
    this.module = options.module;
    this.#cells = new Int32Array(control);
    this.#fixture = new URL(`../fixtures/${options.fixture}`, import.meta.url);
  }

  /** What the fixture has counted since the last {@link reset}. */
  get counted(): number {
    return Atomics.load(this.#cells, COUNT);
  }

  /** Stops every worker that comes to this place from now on. */
  hold(place: Place): void {
    Atomics.store(this.#cells, ARRIVALS, 0);
    Atomics.store(this.#cells, HOLD, this.data.places[place]);
  }

  /** Waits until this many workers have come to stand still. */
  async held(count = 1): Promise<void> {
    while (Atomics.load(this.#cells, ARRIVALS) < count) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  /** Lets them all go on, and holds no more. */
  release(): void {
    Atomics.store(this.#cells, HOLD, 0);
    Atomics.notify(this.#cells, HOLD);
  }

  /**
   * Kills the newest thread and waits for its end. Hold it first, so that it is known what it dies on.
   * @param error What an uncaught error in the thread would have been.
   */
  async kill(error?: Error): Promise<void> {
    const thread = this.threads.at(-1);
    if (!thread) throw new Error('No worker has been started.');
    if (error) thread.emit('error', error);
    await thread.terminate();
  }

  reset(): void {
    this.release();
    Atomics.store(this.#cells, COUNT, 0);
    this.threads.length = 0;
  }

  /** The arguments of `new Worker()` that start the fixture. */
  get start(): [url: URL, options: { workerData: HeldThreadData }] {
    return [this.#fixture, { workerData: this.data }];
  }
}

/** `node:worker_threads` with a `Worker` that starts these kinds through their fixtures, and no other. */
export function withHeldWorkers(threads: Threads, ...kinds: HeldWorkers<string>[]): Threads {
  return {
    ...threads,
    Worker: class extends threads.Worker {
      constructor(url: URL | string) {
        const { pathname } = new URL(url);
        const kind = kinds.find(({ module }) => pathname.endsWith(module));
        if (!kind) throw new Error(`This test did not expect another worker: ${pathname}`);
        super(...kind.start);
        kind.threads.push(this);
      }
    },
  };
}
