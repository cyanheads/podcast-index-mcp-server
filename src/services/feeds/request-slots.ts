/**
 * @fileoverview How many requests to publishers' hosts may go at once, for one call and for
 * the whole process. Many callers together must not flood a podcast host or fill memory.
 * @module services/feeds/request-slots
 */

import { Turns } from '@/services/turns.js';

const CALL_REQUESTS = 5;
const CALL_REQUESTS_PER_HOST = 2;
const PROCESS_REQUESTS = 10;
const PROCESS_REQUESTS_PER_HOST = 4;
/** Optional extra-page fetches take at most half the process's slots so primary page-1 reads keep room. */
const PROCESS_LOW_REQUESTS = 5;
const PROCESS_LOW_REQUESTS_PER_HOST = 2;

export type RequestPriority = 'normal' | 'low';

/** Counts the requests going on, in all and by host, against a limit for each. */
export class RequestBudget {
  readonly #byHost = new Map<string, number>();
  readonly #max: number;
  readonly #maxPerHost: number;
  #total = 0;

  /** @default The budget of one call. */
  constructor(max = CALL_REQUESTS, maxPerHost = CALL_REQUESTS_PER_HOST) {
    this.#max = max;
    this.#maxPerHost = maxPerHost;
  }

  hasRoom(host: string): boolean {
    return this.#total < this.#max && (this.#byHost.get(host) ?? 0) < this.#maxPerHost;
  }

  add(host: string): void {
    this.#total++;
    this.#byHost.set(host, (this.#byHost.get(host) ?? 0) + 1);
  }

  remove(host: string): void {
    this.#total--;
    const left = (this.#byHost.get(host) ?? 0) - 1;
    if (left > 0) this.#byHost.set(host, left);
    else this.#byHost.delete(host);
  }
}

/** A request waiting for its turn. */
interface Applicant {
  /** The calls it is for, which can change while it waits. One with room is enough. */
  readonly budgets: () => Iterable<RequestBudget>;
  readonly grant: (release: () => void) => void;
  readonly host: string;
  /** Re-evaluated on admission so a shared read promotes if a primary caller joins it. */
  readonly priority: () => RequestPriority;
}

/** Hands out the process's slots: primary requests precede optional ones, and calls take turns within each tier. */
export class RequestSlots {
  readonly #low = new RequestBudget(PROCESS_LOW_REQUESTS, PROCESS_LOW_REQUESTS_PER_HOST);
  readonly #process = new RequestBudget(PROCESS_REQUESTS, PROCESS_REQUESTS_PER_HOST);
  readonly #turns = new Turns();
  /** In the order of arrival. */
  readonly #waiting: Applicant[] = [];

  /**
   * Waits for a slot.
   * @returns Gives the slot back. Call it once.
   * @throws the signal's reason when it aborts first.
   */
  take(
    host: string,
    budgets: () => Iterable<RequestBudget>,
    signal: AbortSignal,
    priority: () => RequestPriority = () => 'normal',
  ): Promise<() => void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const onAbort = () => {
        this.#waiting.splice(this.#waiting.indexOf(applicant), 1);
        reject(signal.reason);
      };
      const applicant: Applicant = {
        budgets,
        grant: (release) => {
          signal.removeEventListener('abort', onAbort);
          resolve(release);
        },
        host,
        priority,
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.#waiting.push(applicant);
      this.admit();
    });
  }

  /** Lets in every waiting request that now has room. Called again when another call joins one. */
  admit(): void {
    for (let next = this.#next(); next; next = this.#next()) {
      const { applicant, budget, priority } = next;
      const { grant, host } = applicant;
      this.#waiting.splice(this.#waiting.indexOf(applicant), 1);
      this.#turns.take([budget]);
      this.#process.add(host);
      if (priority === 'low') this.#low.add(host);
      budget.add(host);
      grant(() => {
        this.#process.remove(host);
        if (priority === 'low') this.#low.remove(host);
        budget.remove(host);
        this.admit();
      });
    }
  }

  /** The waiting request to go next, and the budget with room that it counts against. */
  #next(): { applicant: Applicant; budget: RequestBudget; priority: RequestPriority } | undefined {
    const primary = this.#able('normal');
    if (primary.length > 0) return this.#turns.next(primary, ({ budget }) => [budget]);
    return this.#turns.next(this.#able('low'), ({ budget }) => [budget]);
  }

  #able(
    wanted: RequestPriority,
  ): { applicant: Applicant; budget: RequestBudget; priority: RequestPriority }[] {
    return this.#waiting
      .filter((applicant) => {
        if (applicant.priority() !== wanted) return false;
        if (!this.#process.hasRoom(applicant.host)) return false;
        return wanted === 'normal' || this.#low.hasRoom(applicant.host);
      })
      .flatMap((applicant) =>
        [...applicant.budgets()]
          .filter((budget) => budget.hasRoom(applicant.host))
          .map((budget) => ({ applicant, budget, priority: wanted })),
      );
  }
}
