/**
 * @fileoverview One catalog build by the compiled `CatalogBuilder`, against a server on the
 * loopback interface: `run-build.ts <dist> <data directory> <origin> [halt]`. Prints the
 * build's lines and then its outcome as `RESULT <JSON>`. At the first line that starts with
 * `halt`, the thread stops for good, so a test can kill the process at a known place.
 * @module tests/fixtures/run-build
 */

import { writeSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [dist = '', dataDir = '', origin = '', halt] = process.argv.slice(2);
const compiled = (path: string) => import(pathToFileURL(join(dist, path)).href);

const { CatalogBuilder } = (await compiled(
  'services/catalog/build/catalog-builder.js',
)) as typeof import('@/services/catalog/build/catalog-builder.js');
const { createPublicFetch } = (await compiled(
  'services/public-fetch.js',
)) as typeof import('@/services/public-fetch.js');

const publicFetch = createPublicFetch({ rejectPrivateIPs: false });
const result = await new CatalogBuilder({
  dataDir,
  fetch: (url, init) => {
    const { origin: asked, pathname } = new URL(url);
    if (asked !== 'https://public.podcastindex.org') throw new Error(`A build asked for ${asked}.`);
    return publicFetch(new URL(pathname, origin), init);
  },
  minimumShows: 100,
  report: (line) => {
    writeSync(1, `${line}\n`);
    if (halt !== undefined && line.startsWith(halt)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
  },
}).build();
writeSync(1, `RESULT ${JSON.stringify(result)}\n`);
process.exit(0);
