/**
 * @fileoverview `podcast_list_reference` through its real handler and the catalog's worker
 * threads: its four topics on both surfaces, pages of values, the state of a build with and
 * without a catalog, and every failure it declares.
 * @module tests/integration/podcast-list-reference.int.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { podcastListReference } from '@/mcp-server/tools/definitions/podcast-list-reference.tool.js';
import { podcastSearchShows } from '@/mcp-server/tools/definitions/podcast-search-shows.tool.js';
import { SCHEMA_VERSION } from '@/services/catalog/schema.js';
import { parseShowReference } from '@/services/catalog/show-reference.js';
import {
  acquireBuildLock,
  type BuildState,
  writeBuildState,
  writePointer,
} from '@/services/catalog/store-files.js';
import { CatalogModel } from '../helpers/catalog-model.js';
import { readReference } from '../helpers/catalog-text.js';
import { catalogWorkers } from '../helpers/catalog-workers.js';
import { fakeDeadlines } from '../helpers/deadlines.js';
import { numbersIn } from '../helpers/output-schemas.js';
import { installStore } from '../helpers/small-store.js';
import {
  OWNER_DOMAIN_MARK,
  OWNER_MARK,
  SHOWS,
  SOURCE_SHOWS,
  sourceShow,
} from '../helpers/source-catalog.js';
import { temporaryDirectory } from '../helpers/temporary-directory.js';
import {
  blocksOf,
  failTool,
  reasonsOf,
  runTool,
  serveCatalog,
  serveDirectory,
  serveTogether,
} from '../helpers/tool-calls.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/catalog-workers.js')).withCatalogWorkers(await original()),
);

afterEach(() => {
  vi.restoreAllMocks();
  catalogWorkers.reset();
});

type Input = Parameters<typeof runTool<typeof podcastListReference>>[1];
const list = (input: Input) => runTool(podcastListReference, input);

it('counts a language under its code, whether shows give the code or a name', async () => {
  await serveCatalog({
    shows: [
      SHOWS.languageWord,
      sourceShow({ id: 1, language: 'eng' }),
      sourceShow({ id: 2, language: 'en' }),
      sourceShow({ id: 3, language: 'en-GB' }),
      sourceShow({ id: 4, language: 'Tagalog' }),
      sourceShow({ id: 5, language: 'tl' }),
    ],
  });
  const result = await runTool(podcastListReference, { topic: 'languages' });
  const { structured } = result;
  const blocks = blocksOf(result);
  expect(structured).toMatchObject({
    total: 3,
    rows: [
      { value: 'en', shows: 3 },
      { value: 'tl', shows: 2 },
      { value: 'en-gb', shows: 1 },
    ],
  });
  const lists = blocks.flatMap((block) => (block.kind === 'list' ? [block.items] : []));
  expect(lists).toMatchObject([[{ codes: ['en'] }, { codes: ['tl'] }, { codes: ['en-gb'] }]]);
});

it('publishes whole numbers as plain integers, without the range of a double', () => {
  expect(numbersIn(podcastListReference.output)).toEqual({
    'coverage.shows': { type: 'integer' },
    'rows.shows': { type: 'integer' },
    next_offset: { type: 'integer' },
    total: { type: 'integer' },
  });
});

describe('without a catalog', () => {
  it.each(['categories', 'languages'] as const)(
    'fails for %s, and says how to build one',
    async (topic) => {
      serveDirectory(temporaryDirectory());
      const { code, data } = await failTool(podcastListReference, { topic });
      expect(code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(data.reason).toBe('catalog_not_ready');
      expect(data).not.toHaveProperty('retryable');
      expect(data.recovery.hint).toMatch(/\bmirror init\b.*podcast_list_reference\b.*\bcoverage\b/);
    },
  );

  it('still lists the identifiers, each with an example that is read as one', async () => {
    serveDirectory(temporaryDirectory());
    const result = await list({ topic: 'identifiers' });
    const { identifiers = [], ...rest } = result.structured;
    expect(rest).toEqual({ topic: 'identifiers' });
    const shows = identifiers.filter(({ form }) => form !== 'Episode');
    expect(shows.map(({ example, form }) => [form, parseShowReference(example).kind])).toEqual([
      ['Feed ID', 'feed_id'],
      ['Podcast GUID', 'podcast_guid'],
      ['Feed URL', 'feed_url'],
      ['Apple Podcasts ID or link', 'apple_id'],
      ['Share link with an Apple ID', 'apple_id'],
      ['podcastindex.org link', 'feed_id'],
    ]);
    const episode = identifiers.find(({ form }) => form === 'Episode');
    expect(episode?.example).toMatch(/^\d+\/\S+$/);
    expect(episode?.notes).toContain('podcast_list_episodes');
    expect(episode?.notes).toMatch(/pod\.link.*episodes\.fm/);
    expect(episode?.notes).toMatch(/\?i=/);

    const notesOf = (name: string) => identifiers.find(({ form }) => form === name)?.notes;
    expect(notesOf('Apple Podcasts ID or link')).toMatch(/\?i=.*podcast_list_episodes/);
    expect(notesOf('Podcast GUID')).toMatch(/\bOnly a GUID in the form of a UUID\b.*\bfeed_id\b/);
    expect(parseShowReference('hive-text-guid').kind).toBe('unrecognized');
    expect(notesOf('Feed URL')).toMatch(/\bhost, path and query string must match\b/);
    const shareLinks =
      notesOf('Share link with an Apple ID')?.match(/[\w.]+\/[\w/]*\{apple_id\}/g) ?? [];
    expect(shareLinks.toSorted()).toEqual([
      'castro.fm/itunes/{apple_id}',
      'episodes.fm/{apple_id}',
      'overcast.fm/itunes{apple_id}',
      'pca.st/itunes/{apple_id}',
      'plinkhq.com/i/{apple_id}',
      'pod.link/{apple_id}',
      'podcastrepublic.net/podcast/{apple_id}',
      'podfollow.com/{apple_id}',
    ]);
    for (const shareLink of shareLinks) {
      expect(parseShowReference(shareLink.replace('{apple_id}', '1056838077')), shareLink).toEqual({
        kind: 'apple_id',
        appleId: 1_056_838_077,
      });
    }
    expect(readReference(blocksOf(result))).toEqual(result.structured);
  });
});

describe('coverage', () => {
  const state: BuildState = { step: 'loading', started_at: '2026-12-22T06:00:00.000Z' };
  const building = { build_step: 'loading', build_started_at: '2026-12-22T06:00:00.000Z' };
  const catalog = {
    ready: true,
    snapshot_date: '2026-12-12',
    shows: 2,
    built_at: '2026-12-14T05:00:00.000Z',
  };

  /** A data directory, with a catalog of two shows or without, and a build that runs or has stopped. */
  async function serve(options: {
    build?: 'failed' | 'running';
    catalog: boolean;
    schema?: number;
  }) {
    const dataDir = temporaryDirectory();
    if (options.catalog) {
      const { pointer } = await installStore(dataDir, {
        builtAt: new Date('2026-12-14T05:00:00.000Z'),
        shows: [SHOWS.hiveHour, SHOWS.latin],
        snapshotDate: '2026-12-12',
      });
      writePointer(dataDir, { ...pointer, schema: options.schema ?? pointer.schema });
    }
    if (options.build) {
      const lock = acquireBuildLock(dataDir);
      if (!lock) throw new Error('The build lock is held already.');
      writeBuildState(dataDir, state);
      if (options.build === 'running') onTestFinished(() => lock.release());
      else lock.release();
    }
    serveDirectory(dataDir);
  }

  it.each([
    {
      name: 'nothing built yet',
      given: { catalog: false },
      coverage: { ready: false, build: 'none' },
      notice: /^No catalog has been built\b.*\bmirror init\b.*PODCAST_INDEX_DATA_DIR\b/,
    },
    {
      name: 'the first build running',
      given: { catalog: false, build: 'running' },
      coverage: { ready: false, build: 'running', ...building },
      notice: /\bbuild is running\b.*\bcheck again\b/,
    },
    {
      name: 'the first build stopped',
      given: { catalog: false, build: 'failed' },
      coverage: { ready: false, build: 'failed', ...building },
      notice: /\bstopped before it finished\b.*\bno catalog\b.*\bmirror init\b/,
    },
    {
      name: 'a catalog',
      given: { catalog: true },
      coverage: { ...catalog, build: 'none' },
      notice: undefined,
    },
    {
      name: 'a catalog and the next build running',
      given: { catalog: true, build: 'running' },
      coverage: { ...catalog, build: 'running', ...building },
      notice: /\bbuild is running\b.*\bcurrent catalog keeps answering\b/,
    },
    {
      name: 'a catalog and the next build stopped',
      given: { catalog: true, build: 'failed' },
      coverage: { ...catalog, build: 'failed', ...building },
      notice: /\bstopped before it finished\b.*\bearlier catalog still answers\b/,
    },
  ] as const)('with $name', async ({ coverage, given, notice }) => {
    await serve(given);
    const result = await list({ topic: 'coverage' });
    const { coverage: said, notice: told, ...rest } = result.structured;
    expect(rest).toEqual({ topic: 'coverage' });
    expect(said).toEqual({ ...coverage, not_available: expect.any(Array) });
    expect(said?.not_available).toContain('Play or download counts');
    if (notice) expect(told).toMatch(notice);
    else expect(told).toBeUndefined();
    // Only a first build that is needed is asked for.
    if (given.catalog || coverage.build === 'running') {
      expect(told ?? '').not.toContain('mirror init');
    }
    expect(readReference(blocksOf(result))).toEqual(result.structured);
  });

  it.each([
    [
      undefined,
      /^The catalog on this server was built for another version of it and has to be built again\. .*\bmirror init\b/,
    ],
    ['running', /^A catalog build is running\. Search works as soon as it finishes/],
    ['failed', /\bstopped before it finished\b.*\bno catalog is available\b.*\bmirror init\b/],
  ] as const)('with a catalog of another version and a build that is %s', async (build, notice) => {
    for (const schema of [SCHEMA_VERSION - 1, SCHEMA_VERSION + 1]) {
      await serve({ catalog: true, schema, ...(build && { build }) });
      const result = await list({ topic: 'coverage' });
      expect(result.structured.coverage).toMatchObject({ ready: false, build: build ?? 'none' });
      expect(result.structured.coverage).not.toHaveProperty('snapshot_date');
      expect(result.structured.notice).toMatch(notice);
      expect(result.text).toContain('- Built at: none');
      expect(readReference(blocksOf(result))).toEqual(result.structured);
    }
  });

  it('says that the catalog cannot tell which shows still publish', async () => {
    await serve({ catalog: true });
    const { structured } = await list({ topic: 'coverage' });
    expect(structured.coverage?.not_available).toContain(
      'A complete list of shows that still publish: newest_episode and episode_count hold as of episodes_as_of, which can be months before the snapshot. Use podcast_list_episodes with limit 1 for an activity check, newest_to_date_in_feed when the feed has future dates, and full_count for counts across linked pages',
    );
  });
});

it('lists nothing, and names no page, when no show gives a language', async () => {
  await serveCatalog({ shows: [SHOWS.blank] });
  const { structured } = await runTool(podcastListReference, { topic: 'languages' });
  expect(structured).toMatchObject({ rows: [], total: 0 });
  expect(structured).not.toHaveProperty('notice');
});

describe('over the made-up shows', () => {
  const shows = [
    ...SOURCE_SHOWS,
    ...['`x`', '<b>|</b>', '``', '[en](x)'].map((language, i) =>
      sourceShow({ id: 9_001 + i, language }),
    ),
  ];
  const model = new CatalogModel({ shows });
  serveTogether({ shows });

  it.each([
    ['categories', 'category', 'Culture'],
    ['languages', 'language', 'en'],
  ] as const)('lists the %s with their number of shows, most first', async (topic, kind, first) => {
    const result = await list({ topic });
    const rows = model.facets(kind);
    expect(result.structured).toEqual({
      topic,
      rows,
      total: rows.length,
      snapshot_date: '2026-12-19',
    });
    expect(rows[0]?.value).toBe(first);
    expect(rows.length).toBeGreaterThan(9);
    expect(readReference(blocksOf(result))).toEqual(result.structured);
  });

  it('lists values that the filters of a search take, and count alike', async () => {
    for (const topic of ['categories', 'languages'] as const) {
      const { rows = [] } = (await list({ topic })).structured;
      for (const { shows: count, value } of rows) {
        const { structured } = await runTool(podcastSearchShows, { [topic]: [value], limit: 1 });
        expect(structured.total, `${topic} ${value}`).toBeGreaterThanOrEqual(count);
        // Only a language without a region finds more: its regions.
        if (topic === 'categories' || !/^\p{L}+$/u.test(value)) {
          expect(structured.total, `${topic} ${value}`).toBe(count);
        }
      }
    }
  });

  it('pages through the values, each one once', async () => {
    const expected = model.facets('language');
    const found: unknown[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const result: Awaited<ReturnType<typeof list>> = await list({
        topic: 'languages',
        limit: 10,
        offset,
      });
      const { next_offset: next, rows = [], total } = result.structured;
      expect(readReference(blocksOf(result))).toEqual(result.structured);
      expect(total).toBe(expected.length);
      expect(result.structured.snapshot_date).toBe('2026-12-19');
      expect(result.structured).not.toHaveProperty('notice');
      found.push(...rows);
      expect(next).toBe(found.length < expected.length ? found.length : undefined);
      offset = next;
    }
    expect(found).toEqual(expected);
  });

  it('past the last value names the last page', async () => {
    const total = model.facets('category').length;
    const result = await list({ topic: 'categories', limit: 5, offset: total });
    expect(result.structured).toMatchObject({ rows: [], total });
    expect(result.structured.snapshot_date).toBe('2026-12-19');
    expect(result.structured).not.toHaveProperty('next_offset');
    const last = Math.ceil(total / 5) * 5 - 5;
    expect(result.structured.notice).toMatch(
      new RegExp(`Offset ${total} is past\\b.*\\b${total} values\\b.*\\boffset ${last}\\.$`),
    );
    expect(readReference(blocksOf(result))).toEqual(result.structured);
  });

  describe('a failure', () => {
    it('has one of the reasons tested here', () => {
      expect(reasonsOf(podcastListReference)).toEqual(['catalog_not_ready', 'search_timed_out']);
    });

    it.each(['categories', 'languages', 'coverage'] as const)(
      'of %s after ten seconds is worth another try',
      async (topic) => {
        const deadlines = fakeDeadlines();
        catalogWorkers.hold('request');
        const failing = failTool(podcastListReference, { topic });
        await catalogWorkers.held();
        expect(deadlines.map(({ ms }) => ms)).toEqual([10_000]);
        deadlines[0]?.pass();
        const { code, data } = await failing;
        expect(code).toBe(JsonRpcErrorCode.Timeout);
        expect(data).toMatchObject({ reason: 'search_timed_out', retryable: true });
        expect(data.recovery.hint).toMatch(/\bbusy\b.*\bagain\b/);
      },
    );
  });

  it('tells nobody who owns a feed, in a result or the log', async () => {
    const results = [
      await list({ topic: 'categories' }),
      await list({ topic: 'languages' }),
      await list({ topic: 'coverage' }),
    ];
    expect(results[0]?.logged.length).toBeGreaterThan(0);
    const said = JSON.stringify(results);
    expect(said).not.toContain(OWNER_MARK);
    expect(said).not.toContain(OWNER_DOMAIN_MARK);
  });
});
