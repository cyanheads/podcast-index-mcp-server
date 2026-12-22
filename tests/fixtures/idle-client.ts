/**
 * @fileoverview A process that asks a worker one thing and then has nothing left to do.
 * @module tests/fixtures/idle-client
 */

const { WorkerClient } = (await import(
  new URL('../../src/services/worker-client.ts', import.meta.url).href
)) as typeof import('@/services/worker-client.js');

const client = new WorkerClient({ size: 1, url: new URL('./scripted-worker.ts', import.meta.url) });
const { signal } = new AbortController();
process.stdout.write(String(await client.request({ do: 'answer', value: 'done' }, { signal })));
