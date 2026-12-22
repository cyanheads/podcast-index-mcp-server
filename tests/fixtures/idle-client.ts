/**
 * @fileoverview A process that asks a worker one thing and then has nothing left to do.
 * @module tests/fixtures/idle-client
 */

/** Imported by URL: Node runs this file as it is, and would not find `source.js`. */
const { importSource } = (await import(
  new URL('./source.ts', import.meta.url).href
)) as typeof import('./source.js');
const { WorkerClient } = await importSource<typeof import('@/services/worker-client.js')>(
  'services/worker-client.ts',
);

const client = new WorkerClient({ size: 1, url: new URL('./scripted-worker.ts', import.meta.url) });
const { signal } = new AbortController();
process.stdout.write(String(await client.request({ do: 'answer', value: 'done' }, { signal })));
