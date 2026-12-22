/**
 * @fileoverview The limits on requests at once, one call's and the process's, and who goes next
 * when a slot comes free.
 * @module tests/services/feeds/request-slots.test
 */

import { describe, expect, it } from 'vitest';
import { RequestBudget, RequestSlots } from '@/services/feeds/request-slots.js';

const patient = new AbortController().signal;

/** Lets every promise that can settle do so. Nothing here waits on more than that. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Requests for slots, by name, in the order they were let in. */
class Line {
  readonly going: string[] = [];
  readonly slots = new RequestSlots();
  readonly #releases = new Map<string, () => void>();

  /** Asks for a slot. The name goes into {@link going} once it has one. */
  ask(
    name: string,
    host: string,
    budgets: RequestBudget | (() => Iterable<RequestBudget>) = new RequestBudget(),
    signal = patient,
  ): Promise<void> {
    const from = typeof budgets === 'function' ? budgets : () => [budgets];
    return this.slots.take(host, from, signal).then((release) => {
      this.going.push(name);
      this.#releases.set(name, release);
    });
  }

  async finish(...names: string[]): Promise<void> {
    for (const name of names) {
      const release = this.#releases.get(name);
      if (!release) throw new Error(`${name} has no slot.`);
      this.#releases.delete(name);
      release();
    }
    await settle();
  }
}

describe('a budget', () => {
  it('has room up to its total and its share for one host', () => {
    const budget = new RequestBudget(3, 2);
    expect(budget.hasRoom('a')).toBe(true);
    budget.add('a');
    budget.add('a');
    expect([budget.hasRoom('a'), budget.hasRoom('b')]).toEqual([false, true]);
    budget.add('b');
    expect(['a', 'b', 'c'].map((host) => budget.hasRoom(host))).toEqual([false, false, false]);
    budget.remove('a');
    expect(['a', 'b', 'c'].map((host) => budget.hasRoom(host))).toEqual([true, true, true]);
    budget.remove('a');
    budget.remove('b');
    for (const host of ['a', 'a', 'b']) budget.add(host);
    expect(budget.hasRoom('c')).toBe(false);
  });
});

describe('one call', () => {
  it('has five requests going at most', async () => {
    const line = new Line();
    const call = new RequestBudget();
    for (let i = 1; i <= 7; i++) void line.ask(`r${i}`, `host${i}`, call);
    await settle();
    expect(line.going).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
    await line.finish('r3');
    expect(line.going.slice(5)).toEqual(['r6']);
    await line.finish('r1', 'r2');
    expect(line.going.slice(6)).toEqual(['r7']);
  });

  it('has two to one host at most, and what waits for it holds up no other host', async () => {
    const line = new Line();
    const call = new RequestBudget();
    for (const name of ['a1', 'a2', 'a3', 'a4']) void line.ask(name, 'a', call);
    void line.ask('b1', 'b', call);
    await settle();
    expect(line.going).toEqual(['a1', 'a2', 'b1']);
    await line.finish('b1');
    expect(line.going.slice(3)).toEqual([]);
    await line.finish('a2');
    expect(line.going.slice(3)).toEqual(['a3']);
  });
});

describe('the process', () => {
  it('has ten requests going at most, over all calls', async () => {
    const line = new Line();
    for (let i = 1; i <= 12; i++) void line.ask(`r${i}`, `host${i}`);
    await settle();
    expect(line.going).toHaveLength(10);
    await line.finish('r10');
    expect(line.going.slice(10)).toEqual(['r11']);
  });

  it('has four to one host at most, over all calls', async () => {
    const line = new Line();
    for (let i = 1; i <= 6; i++) void line.ask(`a${i}`, 'a');
    void line.ask('b', 'b');
    await settle();
    expect(line.going).toEqual(['a1', 'a2', 'a3', 'a4', 'b']);
    await line.finish('a1');
    expect(line.going.slice(5)).toEqual(['a5']);
  });
});

describe('a slot that comes free', () => {
  it('goes to the call whose last one is longest ago, and in one call to the oldest request', async () => {
    const line = new Line();
    const [a, b, c] = [new RequestBudget(), new RequestBudget(), new RequestBudget()];
    for (let i = 1; i <= 7; i++) void line.ask(`a${i}`, `a${i}.example`, a);
    for (let i = 1; i <= 7; i++) void line.ask(`b${i}`, `b${i}.example`, b);
    void line.ask('c1', 'c1.example', c);
    void line.ask('c2', 'c2.example', c);
    await settle();
    expect(line.going.toSorted()).toEqual(
      [1, 2, 3, 4, 5].flatMap((i) => [`a${i}`, `b${i}`]).toSorted(),
    );
    // Both calls have room again, and the third has waited behind their later requests.
    await line.finish('a1', 'b1');
    expect(line.going.slice(10)).toEqual(['c1', 'a6']);
    await line.finish('a2', 'b2', 'a3');
    expect(line.going.slice(12)).toEqual(['b6', 'c2', 'a7']);
  });
});

describe('a request wanted by several calls', () => {
  it('goes as soon as one of them has room, and counts against that one', async () => {
    const line = new Line();
    const full = new RequestBudget();
    for (let i = 1; i <= 5; i++) void line.ask(`f${i}`, `host${i}`, full);
    const free = new RequestBudget();
    void line.ask('shared', 'x', () => [full, free]);
    await settle();
    expect(line.going).toContain('shared');
    void line.ask('second', 'x', free);
    void line.ask('third', 'x', free);
    await settle();
    // `free` has two to this host now, the shared one included.
    expect(line.going.slice(6)).toEqual(['second']);
    await line.finish('shared');
    expect(line.going.slice(7)).toEqual(['third']);
  });

  it('is looked at again when a call with room joins it', async () => {
    const line = new Line();
    const full = new RequestBudget(1, 1);
    void line.ask('first', 'a', full);
    const callers = [full];
    void line.ask('waiting', 'b', () => callers);
    await settle();
    expect(line.going).toEqual(['first']);
    callers.push(new RequestBudget());
    line.slots.admit();
    await settle();
    expect(line.going).toEqual(['first', 'waiting']);
  });
});

describe('a request nobody wants any more', () => {
  const reason = new Error('The caller has gone.');

  it('leaves the line, and those behind it move up', async () => {
    const line = new Line();
    const call = new RequestBudget(1, 1);
    const leaving = new AbortController();
    void line.ask('first', 'a', call);
    const left = line.ask('second', 'b', call, leaving.signal);
    void line.ask('third', 'c', call);
    leaving.abort(reason);
    await expect(left).rejects.toBe(reason);
    await line.finish('first');
    expect(line.going).toEqual(['first', 'third']);
  });

  it('before it asked never gets a slot', async () => {
    const line = new Line();
    const call = new RequestBudget(1, 1);
    await expect(line.ask('gone', 'a', call, AbortSignal.abort(reason))).rejects.toBe(reason);
    await line.ask('next', 'a', call);
    expect(line.going).toEqual(['next']);
  });

  it('after it got its slot keeps it until it gives it back', async () => {
    const line = new Line();
    const call = new RequestBudget(1, 1);
    const leaving = new AbortController();
    await line.ask('first', 'a', call, leaving.signal);
    void line.ask('second', 'b', call);
    void line.ask('third', 'c', call);
    leaving.abort(reason);
    await settle();
    expect(line.going).toEqual(['first']);
    await line.finish('first');
    expect(line.going).toEqual(['first', 'second']);
    // Nobody else lost their place in the line over it.
    await line.finish('second');
    expect(line.going).toEqual(['first', 'second', 'third']);
  });
});
