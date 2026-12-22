/**
 * @fileoverview Whose turn it is when the requests of several calls wait for the same thing, so
 * that the later requests of one call do not stand ahead of another call's first.
 * @module services/turns
 */

/** Remembers when each call last had a turn. A call is any object that stands for one. */
export class Turns {
  #count = 0;
  readonly #last = new WeakMap<object, number>();

  /**
   * The request to go next: one of the call whose last turn is longest ago, and before those one
   * of a call that has had none. Among several it is the first of `waiting`, as it is among
   * requests that name no call.
   * @param callsOf The calls a request is for. The turn of any of them will do.
   */
  next<Request>(
    waiting: Iterable<Request>,
    callsOf: (request: Request) => Iterable<object>,
  ): Request | undefined {
    let next: Request | undefined;
    let earliest = Number.POSITIVE_INFINITY;
    for (const request of waiting) {
      const turns = Array.from(callsOf(request), (call) => this.#last.get(call) ?? 0);
      const last = turns.length > 0 ? Math.min(...turns) : 0;
      if (last >= earliest) continue;
      next = request;
      earliest = last;
    }
    return next;
  }

  /** Notes that these calls are having their turn. */
  take(calls: Iterable<object>): void {
    this.#count++;
    for (const call of calls) this.#last.set(call, this.#count);
  }
}
