/**
 * @fileoverview A name resolver that never leaves the process, for tests of the guard against
 * private addresses. It has to be in place before anything imports `node:dns/promises`:
 *
 * ```ts
 * const resolver = await vi.hoisted(async () =>
 *   (await import('../helpers/fake-resolver.js')).fakeResolver(),
 * );
 * ```
 * @module tests/helpers/fake-resolver
 */

import { createRequire, syncBuiltinESMExports } from 'node:module';

export interface FakeResolver {
  /** The address of each name that has one of its own. Every other name has a public one. */
  readonly addresses: Map<string, string>;
  /** Throws unless the code under test would get this resolver too. */
  check(): Promise<void>;
  /** Every name looked up so far. */
  readonly names: string[];
  /** Never answers for this name. Resolves once it is looked up. */
  stall(name: string): Promise<void>;
}

export function fakeResolver(): FakeResolver {
  const dns = createRequire(import.meta.url)('node:dns/promises');
  const addresses = new Map<string, string>();
  const names: string[] = [];
  const stalled = new Map<string, () => void>();
  const addressOf = async (name: string) => {
    const onLookup = stalled.get(name);
    if (onLookup) {
      onLookup();
      await new Promise(() => {});
    }
    return addresses.get(name) ?? '93.184.216.34';
  };
  const resolve4 = async (name: string) => {
    names.push(name);
    return [await addressOf(name)];
  };
  const resolve6 = async () => [];
  const lookup = async (name: string) => [{ address: await addressOf(name), family: 4 }];
  Object.assign(dns, { lookup, resolve4, resolve6 });
  syncBuiltinESMExports();
  return {
    addresses,
    async check() {
      const seen: Record<string, unknown> = await import('node:dns/promises');
      if (seen.lookup !== lookup || seen.resolve4 !== resolve4 || seen.resolve6 !== resolve6) {
        throw new Error('The fake resolver is not in place, so this test would do real lookups.');
      }
    },
    names,
    stall: (name) =>
      new Promise((resolve) => {
        stalled.set(name, resolve);
      }),
  };
}
