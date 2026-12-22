/**
 * @fileoverview Preloaded into a process under test. Requests for the catalog host go to a
 * server on the loopback interface, any other request fails, and no name is looked up.
 * @module tests/fixtures/offline
 */

import { createRequire, syncBuiltinESMExports } from 'node:module';

const { TEST_CATALOG_ADDRESS: address, TEST_CATALOG_ORIGIN: origin } = process.env;

const dns = createRequire(import.meta.url)('node:dns/promises');
dns.resolve4 = async () => [address];
dns.resolve6 = async () => [];
dns.lookup = async () => [{ address, family: 4 }];
syncBuiltinESMExports();

const { fetch } = globalThis;
globalThis.fetch = Object.assign(async (...[input, init]: Parameters<typeof fetch>) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== 'https://public.podcastindex.org') {
    throw new Error(`A test asked for ${url.origin}.`);
  }
  return await fetch(new URL(url.pathname, origin), init);
}, fetch);
