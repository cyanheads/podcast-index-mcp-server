/**
 * @fileoverview The page sizes of the catalog tools with `PODCAST_INDEX_CLAMP_LIMITS` in both
 * positions, over a catalog with more rows than any of them returns at once. The switch is read
 * while the tools' modules load, so each position loads them anew.
 * @module tests/integration/catalog-page-sizes.int.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { readReference, readRelated, readSearch } from '../helpers/catalog-text.js';
import { catalogWorkers } from '../helpers/catalog-workers.js';
import { installStore } from '../helpers/small-store.js';
import { sourceShow } from '../helpers/source-catalog.js';
import { temporaryDirectory } from '../helpers/temporary-directory.js';
import { blocksOf, runTool } from '../helpers/tool-calls.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/catalog-workers.js')).withCatalogWorkers(await original()),
);

/** 1,010 shows, each with a language of its own, of which 255 recommend the first. */
let dataDir: string;
beforeAll(async () => {
  dataDir = temporaryDirectory(afterAll);
  await installStore(dataDir, {
    lookalikes: [{ a: 1, b: 2, label: 'copy', confidence: 0.5 }],
    recommendations: [
      { feedId: 1, sources: Array.from({ length: 255 }, (_, i) => ({ feedId: 2 + i })) },
    ],
    shows: Array.from({ length: 1_010 }, (_, i) =>
      sourceShow({ id: 1 + i, language: `en-${1_000 + i}` }),
    ),
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  catalogWorkers.reset();
});

/** The tools as a server with this variable has them, over the catalog above. */
async function load(clamp: string | undefined) {
  vi.stubEnv('PODCAST_INDEX_CLAMP_LIMITS', clamp);
  vi.resetModules();
  const { getCatalogService, initCatalogService } = await import(
    '@/services/catalog/catalog-service.js'
  );
  initCatalogService({ dataDir });
  onTestFinished(() => getCatalogService().close());
  const [{ podcastGetRelatedShows }, { podcastListReference }, { podcastSearchShows }] =
    await Promise.all([
      import('@/mcp-server/tools/definitions/podcast-get-related-shows.tool.js'),
      import('@/mcp-server/tools/definitions/podcast-list-reference.tool.js'),
      import('@/mcp-server/tools/definitions/podcast-search-shows.tool.js'),
    ]);
  return { podcastGetRelatedShows, podcastListReference, podcastSearchShows };
}
type Tools = Awaited<ReturnType<typeof load>>;

const cases = [
  {
    name: 'podcast_search_shows',
    standard: 25,
    cap: 750,
    total: 1_010,
    toolOf: (tools: Tools) => tools.podcastSearchShows,
    call: async (tools: Tools, page: { limit?: number }) => {
      const result = await runTool(tools.podcastSearchShows, page);
      const { shows, total } = result.structured;
      return { ...result, read: readSearch, rows: shows.length, total };
    },
  },
  {
    name: 'podcast_get_related_shows',
    standard: 10,
    cap: 250,
    total: 255,
    toolOf: (tools: Tools) => tools.podcastGetRelatedShows,
    call: async (tools: Tools, page: { limit?: number }) => {
      const result = await runTool(tools.podcastGetRelatedShows, { shows: ['1'], ...page });
      const list = result.structured.inputs[0]?.recommending_shows;
      return { ...result, read: readRelated, rows: list?.shows.length, total: list?.total };
    },
  },
  {
    name: 'podcast_list_reference',
    standard: 100,
    cap: 1_000,
    total: 1_010,
    toolOf: (tools: Tools) => tools.podcastListReference,
    call: async (tools: Tools, page: { limit?: number }) => {
      const result = await runTool(tools.podcastListReference, { topic: 'languages', ...page });
      const { rows, total } = result.structured;
      return { ...result, read: readReference, rows: rows?.length, total };
    },
  },
];

/** What `tools/list` tells a client about the limit. */
const publishedLimit = (tool: { input: z.ZodType }) =>
  z.toJSONSchema(tool.input, { io: 'input' }).properties?.limit;

describe.each(cases)('$name', ({ call, cap, name, standard, toolOf, total }) => {
  const maximum = cap.toLocaleString('en-US');

  it.each([
    ['unset', undefined],
    ['off', 'false'],
  ])('returns its usual page, and its largest, with the switch %s', async (_name, clamp) => {
    const tools = await load(clamp);
    for (const [page, rows] of [
      [{}, standard],
      [{ limit: cap }, cap],
    ] as const) {
      const result = await call(tools, page);
      expect(result.rows).toBe(rows);
      expect(result.total).toBe(total);
      expect(result.structured.next_offset).toBe(rows);
      expect(result.structured.notice ?? '').not.toContain('maximum');
      expect(result.read(blocksOf(result))).toEqual(result.structured);
    }
  });

  it('reduces a larger page to the largest and says so, unless told otherwise', async () => {
    const tools = await load(undefined);
    expect(publishedLimit(toolOf(tools))).toMatchObject({ default: standard });
    expect(publishedLimit(toolOf(tools))).not.toHaveProperty('maximum');

    const result = await call(tools, { limit: cap + 1 });
    expect(result.rows).toBe(cap);
    expect(result.total).toBe(total);
    expect(result.structured.next_offset).toBe(cap);
    expect(result.structured.notice).toMatch(
      new RegExp(`\\blimit ${cap + 1}\\b.*\\bmaximum of ${maximum}\\b.*\\bnext_offset\\b`),
    );
    expect(result.logged).toContainEqual(
      expect.objectContaining({
        level: 'info',
        data: { tool: name, field: 'limit', requested: cap + 1, cap },
      }),
    );
    expect(result.read(blocksOf(result))).toEqual(result.structured);
  });

  it('refuses a larger page with the switch off, and publishes the largest', async () => {
    const tools = await load('false');
    expect(publishedLimit(toolOf(tools))).toMatchObject({ default: standard, maximum: cap });

    const input = { shows: ['1'], topic: 'languages', limit: cap + 1 };
    const { content, isError, structuredContent } = await runToolContract(
      toolOf(tools),
      input as never,
    );
    expect(isError).toBe(true);
    expect(structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, message: expect.stringContaining('limit') },
    });
    const [block] = content;
    expect(block?.type === 'text' && block.text).toMatch(new RegExp(`\\blimit\\b.*\\b${cap}\\b`));
  });
});
