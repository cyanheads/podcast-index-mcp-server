/**
 * @fileoverview `podcast_get_related_shows` through its real handler and the catalog's worker
 * threads: its four lists and which way each one points, pages over lists of different lengths,
 * what both surfaces say, and every failure it declares. How the links are counted is in
 * `catalog-queries.test.ts`.
 * @module tests/integration/podcast-get-related-shows.int.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { podcastGetRelatedShows } from '@/mcp-server/tools/definitions/podcast-get-related-shows.tool.js';
import { CatalogModel } from '../helpers/catalog-model.js';
import { readRelated } from '../helpers/catalog-text.js';
import { catalogWorkers } from '../helpers/catalog-workers.js';
import { fakeDeadlines } from '../helpers/deadlines.js';
import { HOSTILE_SHOWS, namesRead } from '../helpers/hostile-shows.js';
import { numbersIn } from '../helpers/output-schemas.js';
import {
  LOOKALIKES,
  OWNER_DOMAIN_MARK,
  OWNER_MARK,
  RECOMMENDATIONS,
  SOURCE_SHOWS,
} from '../helpers/source-catalog.js';
import { temporaryDirectory } from '../helpers/temporary-directory.js';
import {
  blocksOf,
  failTool,
  reasonsOf,
  runTool,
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

const recommends = (feedId: number, ...sources: number[]) => ({
  feedId,
  sources: sources.map((source) => ({ feedId: source })),
});
const sources = {
  lookalikes: [
    ...LOOKALIKES,
    { a: 7_001, b: 7_002, label: 'copy', confidence: 0.9 },
    // Named for being listed first, which the date of 7001 speaks against. Feed 352 has none.
    { a: 7_003, b: 7_001, label: 'host_migration', confidence: 0.25, basis: 'first_stored' },
    { a: 7_003, b: 352, label: 'copy', confidence: 0.2, basis: 'first_stored' },
  ],
  recommendations: [
    ...RECOMMENDATIONS,
    // Two feeds of one author, Café Studio.
    recommends(371, 502, 503),
    recommends(7_001, 7_002, 7_003, 7_004),
    recommends(7_005, 7_002, 7_003, 7_006, 7_007),
    recommends(7_003, 7_001, 7_004),
  ],
  shows: [...HOSTILE_SHOWS, ...SOURCE_SHOWS],
};
const model = new CatalogModel(sources);

type Input = Parameters<typeof runTool<typeof podcastGetRelatedShows>>[1];
const related = (input: Input) => runTool(podcastGetRelatedShows, input);
const idsOf = (list: { shows: { feed_id: number }[] } | undefined) =>
  list?.shows.map((show) => show.feed_id);

it('without a catalog, says how to build one', async () => {
  serveDirectory(temporaryDirectory());
  const { code, data } = await failTool(podcastGetRelatedShows, { shows: ['501'] });
  expect(code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  expect(data.reason).toBe('catalog_not_ready');
  expect(data).not.toHaveProperty('retryable');
  expect(data.recovery.hint).toMatch(/\bmirror init\b.*podcast_list_reference\b.*\bcoverage\b/);
});

it('publishes whole numbers as plain integers, without the range of a double', () => {
  const lists = ['also_recommended', 'inputs.recommending_shows', 'inputs.recommended_shows'];
  const integers = [...lists, 'inputs.other_feeds'].flatMap((list) => [
    `${list}.total`,
    ...['episode_count', 'feed_id', 'newest_duration_s', 'popularity', 'recommended_by'].map(
      (field) => `${list}.shows.${field}`,
    ),
  ]);
  integers.push(
    'also_recommended.shows.recommenders.feed_id',
    'also_recommended.shows.shared_recommenders',
    'also_recommended.shows.shared_with',
    'inputs.feed_id',
    'next_offset',
  );
  expect(numbersIn(podcastGetRelatedShows.output)).toEqual({
    ...Object.fromEntries(integers.map((path) => [path, { type: 'integer' }])),
    'inputs.other_feeds.shows.confidence': { type: 'number' },
    'inputs.replaced_by': { type: 'integer', minimum: 1 },
  });
});

describe('over the made-up shows', () => {
  serveTogether(sources);

  it('tells who recommends a show from what the show recommends', async () => {
    const result = await related({ shows: ['501', '504'] });
    const [recommended, recommender] = result.structured.inputs;
    // Feed 504 recommends 501, 201, 601 and 602. Feed 501 recommends none but itself.
    expect(recommended?.recommending_shows?.total).toBe(5);
    expect(idsOf(recommended?.recommending_shows)).toEqual([506, 505, 504, 503, 502]);
    expect(recommended?.recommended_shows).toEqual({ total: 0, shows: [] });
    expect(recommender?.recommending_shows).toEqual({ total: 0, shows: [] });
    expect(recommender?.recommended_shows?.total).toBe(4);
    expect(idsOf(recommender?.recommended_shows)).toEqual([602, 601, 201, 501]);

    // On a show, `recommended_by` is a number. On an input, no name may repeat it.
    expect(Object.keys(recommended ?? {}).toSorted()).toEqual([
      'added',
      'categories',
      'feed_id',
      'found',
      'input',
      'language',
      'other_feeds',
      'recommended_shows',
      'recommending_shows',
      'title',
    ]);
    const headings = blocksOf(result).flatMap((block) =>
      block.kind === 'heading' ? [block.line.text] : [],
    );
    expect(headings.slice(1, 4)).toEqual(['501', 'Recommended by', 'Recommends']);
    expect(readRelated(blocksOf(result))).toEqual(result.structured);
  });

  it('says on every row of every list as of when its dates hold, or that nobody knows', async () => {
    const result = await related({ shows: ['501', '504', '511'] });
    const { also_recommended: also, inputs } = result.structured;
    const [recommended, recommender, original] = inputs;
    const lists = [
      also,
      recommended?.recommending_shows,
      recommender?.recommended_shows,
      original?.other_feeds,
    ];
    const datesOf = (list: (typeof lists)[number]) =>
      list?.shows.map((show) => [show.feed_id, show.episodes_as_of]);
    expect(lists.map(datesOf)).toEqual([
      [
        // Two authors who recommend 501 also recommend 201, and one each of the others.
        [201, '2026-05-01'],
        [602, '2026-05-01'],
        [601, undefined],
        [371, '2026-05-01'],
        [508, '2026-05-01'],
      ],
      [
        [506, '2026-05-01'],
        [505, '2026-05-01'],
        [504, undefined],
        [503, '2026-05-01'],
        [502, '2026-05-01'],
      ],
      [
        [602, '2026-05-01'],
        [601, undefined],
        [201, '2026-05-01'],
        [501, '2026-05-01'],
      ],
      [
        [512, undefined],
        [201, '2026-05-01'],
      ],
    ]);
    expect(result.text).toContain('| 62 episodes, newest 2026-01-01, as of 2026-05-01 |');
    expect(result.text).toContain('| 71 episodes, newest 2026-01-01, as of not given |');
    expect(readRelated(blocksOf(result))).toEqual(result.structured);
  });

  it('lists what the same podcasters also recommend, without the inputs', async () => {
    const { structured } = await related({ shows: ['501', '504'] });
    const { shows, total } = structured.also_recommended;
    expect(total).toBe(5);
    expect(
      shows.map((show) => [
        show.feed_id,
        show.shared_recommenders,
        show.shared_with,
        show.recommenders.map((recommender) => recommender.feed_id),
      ]),
    ).toEqual([
      [201, 2, [501], [505, 504]],
      [602, 1, [501], [504]],
      [601, 1, [501], [504]],
      // The two feeds of one author.
      [371, 1, [501], [503, 502]],
      [508, 1, [501], [502]],
    ]);
    expect(structured).not.toHaveProperty('next_offset');
    expect(structured).not.toHaveProperty('notice');

    const both = await related({ shows: ['201', '501'] });
    expect(both.structured.also_recommended.shows[0]).toMatchObject({
      feed_id: 602,
      shared_with: [201, 501],
      recommenders: [{ feed_id: 504, title: 'Show 504' }],
    });
  });

  it('counts the two feeds of one author once, and lists both', async () => {
    const { structured } = await related({ shows: ['371'] });
    const [input] = structured.inputs;
    expect(input?.recommending_shows?.total).toBe(2);
    expect(idsOf(input?.recommending_shows)).toEqual([503, 502]);
    const seen = await related({ shows: ['502'] });
    const [cafe] = seen.structured.inputs;
    expect(cafe?.recommended_shows?.shows.find((show) => show.feed_id === 371)).toMatchObject({
      recommended_by: 1,
    });
  });

  it('says which of two feeds is likely the original, and that labels are to be checked', async () => {
    const result = await related({ shows: ['511', '512'] });
    const [original, copy] = result.structured.inputs;
    expect(original?.other_feeds).toMatchObject({
      total: 2,
      shows: [
        { feed_id: 512, label: 'copy', confidence: 0.98, likely_original: 'this_show' },
        { feed_id: 201, label: 'unclear', confidence: 0.5, likely_original: 'this_show' },
      ],
    });
    expect(copy?.other_feeds).toMatchObject({
      total: 1,
      shows: [{ feed_id: 511, label: 'copy', confidence: 0.98, likely_original: 'other_feed' }],
    });
    expect(result.structured.notice).toMatch(/\bverify\b.*\bpodcast_list_episodes\b/);
    expect(result.structured.notice).not.toContain('likely_original');
    expect(readRelated(blocksOf(result))).toEqual(result.structured);
  });

  it('names no original where the dates speak against the source’s choice, and says why', async () => {
    const result = await related({ shows: ['7001', '7003', '352'] });
    const pairsOf = (index: number) =>
      result.structured.inputs[index]?.other_feeds?.shows.map((other) => [
        other.feed_id,
        other.added,
        other.label,
        other.likely_original,
      ]);
    // 2,000 days before 2026-01-01, and the feed ID in seconds.
    expect(result.structured.inputs.map(({ added }) => added)).toEqual([
      '2020-07-11',
      '2020-07-11',
      undefined,
    ]);
    expect(pairsOf(0)).toEqual([
      [7_002, '2020-07-11', 'copy', 'this_show'],
      [7_003, '2020-07-11', 'host_migration', undefined],
    ]);
    expect(pairsOf(1)).toEqual([
      [7_001, '2020-07-11', 'host_migration', undefined],
      [352, undefined, 'copy', 'this_show'],
    ]);
    expect(pairsOf(2)).toEqual([[7_003, '2020-07-11', 'copy', 'other_feed']]);
    expect(result.structured.notice).toMatch(
      /\bverify\b.*\blikely_original is missing\b.*\bdates\b/,
    );
    expect(readRelated(blocksOf(result))).toEqual(result.structured);
    for (const said of ['Added not given | Language', 'Added not given | Label: copy']) {
      expect(result.text).toContain(said);
    }
    expect(result.text).toContain('likely original: not given');

    // The first page of 7001 holds only the pair that has one.
    const page = await related({ shows: ['7001'], limit: 1 });
    expect(page.structured.inputs[0]?.other_feeds?.total).toBe(2);
    expect(page.structured.notice).not.toContain('likely_original');
  });

  it('gives each connected show as the catalog has it, on both surfaces', async () => {
    const ids = [...HOSTILE_SHOWS.map(({ id }) => id), 501, 504, 511, 344];
    const result = await related({ shows: ids.map(String), limit: 250 });
    const { also_recommended: also, inputs } = result.structured;
    expect(readRelated(blocksOf(result))).toEqual(result.structured);

    expect(also).toEqual(model.alsoRecommended(ids));
    const whole = <Row>(shows: Row[]) => ({ total: shows.length, shows });
    for (const [index, id] of ids.entries()) {
      expect(inputs[index], String(id)).toMatchObject({
        input: String(id),
        found: true,
        feed_id: id,
        categories: model.row(id).show.categories,
        recommending_shows: whole(model.recommendedBy(id)),
        recommended_shows: whole(model.recommends(id)),
        other_feeds: whole(model.otherFeeds(id)),
      });
      expect(inputs[index]?.added).toBe(model.row(id).show.added);
      expect(inputs[index]?.title).toBe(model.row(id).show.title);
      expect(inputs[index]?.language).toBe(model.row(id).show.language);
    }
    expect(inputs[0]?.recommending_shows?.shows.map((show) => show.title)).toEqual(
      HOSTILE_SHOWS.slice(1, 4).map((show) => namesRead(show).title),
    );
  });

  describe('a page', () => {
    it('leads to the next until the longest list ends, and a shorter one keeps its total', async () => {
      const shows = ['501', '511'];
      const all = (await related({ shows, limit: 250 })).structured;
      const lists = ({ also_recommended, inputs }: typeof all) => [
        also_recommended,
        inputs[0]?.recommending_shows,
        inputs[1]?.other_feeds,
        inputs[1]?.recommended_shows,
      ];
      expect(lists(all).map((list) => list?.total)).toEqual([5, 5, 2, 0]);

      const found: (number[] | undefined)[][] = [];
      let offset: number | undefined = 0;
      const offsets: number[] = [];
      while (offset !== undefined) {
        offsets.push(offset);
        const result: Awaited<ReturnType<typeof related>> = await related({
          shows,
          limit: 2,
          offset,
        });
        const page = result.structured;
        expect(readRelated(blocksOf(result))).toEqual(page);
        expect(lists(page).map((list) => list?.total)).toEqual([5, 5, 2, 0]);
        found.push(lists(page).map(idsOf));
        offset = page.next_offset;
      }
      expect(offsets).toEqual([0, 2, 4]);
      expect(found.map((page) => page.map((ids) => ids?.length))).toEqual([
        [2, 2, 2, 0],
        [2, 2, 0, 0],
        [1, 1, 0, 0],
      ]);
      expect(lists(all).map((_, i) => found.flatMap((page) => page[i] ?? []))).toEqual(
        lists(all).map(idsOf),
      );
    });

    it('that ends with the last row has no next one', async () => {
      const { structured } = await related({ shows: ['501'], limit: 5 });
      expect(structured.also_recommended.shows).toHaveLength(5);
      expect(structured).not.toHaveProperty('next_offset');
      const shorter = await related({ shows: ['501'], limit: 4 });
      expect(shorter.structured.next_offset).toBe(4);
    });

    it('has a next one while any list has more, whichever it is', async () => {
      for (const [show, limit, list] of [
        ['371', 1, 'recommending_shows'],
        ['504', 3, 'recommended_shows'],
        ['511', 1, 'other_feeds'],
      ] as const) {
        const { structured } = await related({ shows: [show], limit });
        const [input] = structured.inputs;
        expect(input?.[list]?.total, list).toBeGreaterThan(limit);
        expect(structured.next_offset, list).toBe(limit);
      }
      const { structured } = await related({ shows: ['511'], limit: 2 });
      expect(structured).not.toHaveProperty('next_offset');
    });

    it('past the end of every list names the last one', async () => {
      for (const [offset, limit, last] of [
        [5, 2, 4],
        [900, 3, 3],
        [5, 5, 0],
      ] as const) {
        const { structured } = await related({ shows: ['501'], limit, offset });
        expect(structured.also_recommended).toEqual({ total: 5, shows: [] });
        expect(structured).not.toHaveProperty('next_offset');
        expect(structured.notice).toMatch(
          new RegExp(`Offset ${offset} is past\\b.*\\boffset ${last}\\.$`),
        );
      }
    });
  });

  it('gives what to search by when nobody recommends any of the shows', async () => {
    const one = await related({ shows: ['101'] });
    expect(one.structured.also_recommended).toEqual({ total: 0, shows: [] });
    expect(one.structured.inputs[0]).toMatchObject({
      recommending_shows: { total: 0, shows: [] },
      recommended_shows: { total: 0, shows: [] },
      other_feeds: { total: 0, shows: [] },
    });
    expect(one.structured).not.toHaveProperty('next_offset');
    expect(one.structured.notice).toMatch(/\bthis show\b.*\bpodcast_search_shows\b/);
    expect(one.structured.notice).toContain(
      'feed 101 (categories ["Arts","Food"], languages ["fr-fr"])',
    );
    expect(readRelated(blocksOf(one))).toEqual(one.structured);

    // Neither the blank show nor the one after it gives a language.
    const several = await related({ shows: ['341', '344', '102'], offset: 40 });
    expect(several.structured.notice).toMatch(/\bthese shows\b/);
    expect(several.structured.notice).toContain(
      'feed 341 (categories []), feed 344 (categories ["Society","Culture"]), feed 102 (categories ["Society","Culture"], languages ["hi"])',
    );
    expect(several.structured.notice).not.toContain('Offset');

    // One link among them is enough to leave this out.
    const linked = await related({ shows: ['101', '508'] });
    expect(linked.structured).not.toHaveProperty('notice');
  });

  it('answers a miss with guidance and no lists, and the others as usual', async () => {
    const result = await related({ shows: ['8999999', '508', '`Hive` | <b>Hour</b>'] });
    const { inputs, notice } = result.structured;
    expect(inputs[0]).toEqual({ input: '8999999', found: false, guidance: expect.any(String) });
    expect(inputs[0]?.guidance).toMatch(/\b8999999\b.*\b2026-12-19\b.*\bpodcast_search_shows\b/);
    expect(inputs[1]).toMatchObject({ input: '508', recommending_shows: { total: 1 } });
    expect(inputs[2]).toMatchObject({ input: '`Hive` | <b>Hour</b>', found: false });
    expect(notice).toMatch(/^2 of 3 references matched no show\b.*\bthose inputs\b/);
    expect(readRelated(blocksOf(result))).toEqual(result.structured);

    const none = await related({ shows: ['8999999'] });
    expect(none.structured.notice).toMatch(/^1 of 1 reference matched no show\b.*\bthat input\.$/);
    expect(none.structured.also_recommended).toEqual({ total: 0, shows: [] });
  });

  it('uses 25 shows, and gives the rest back to be sent next', async () => {
    const shows = SOURCE_SHOWS.slice(0, 27).map(({ id }) => String(id));
    const result = await related({ shows: ['', ...shows, shows[0] ?? ''], limit: 1 });
    const { deferred, inputs, notice } = result.structured;
    expect(inputs.map(({ input }) => input)).toEqual(shows.slice(0, 25));
    expect(deferred).toEqual(shows.slice(25));
    expect(notice).toMatch(/\bfirst 25\b.*\b2 in deferred\b/);
    expect(readRelated(blocksOf(result))).toEqual(result.structured);

    const rest = await related({ shows: deferred });
    expect(rest.structured.inputs.map(({ input }) => input)).toEqual(shows.slice(25));
    expect(rest.structured.deferred).toEqual([]);
  });

  describe('a failure', () => {
    it('has one of the reasons tested here', () => {
      expect(reasonsOf(podcastGetRelatedShows)).toEqual([
        'catalog_not_ready',
        'invalid_show_reference',
        'search_timed_out',
      ]);
    });

    it.each([
      ['words only', ['Hive Hour', '```']],
      ['blanks only', ['', ' ']],
    ])('for %s says what a reference looks like', async (_name, shows) => {
      const { code, data } = await failTool(podcastGetRelatedShows, { shows });
      expect(code).toBe(JsonRpcErrorCode.ValidationError);
      expect(data.reason).toBe('invalid_show_reference');
      expect(data).not.toHaveProperty('retryable');
      expect(data.recovery.hint).toMatch(/\bfeed ID, podcast GUID\b.*\bpodcast_search_shows\b/);
    });

    it('after ten seconds is worth another try', async () => {
      const deadlines = fakeDeadlines();
      catalogWorkers.hold('request');
      const failing = failTool(podcastGetRelatedShows, { shows: ['501'] });
      await catalogWorkers.held();
      expect(deadlines.map(({ ms }) => ms)).toEqual([10_000]);
      deadlines[0]?.pass();
      const { code, data } = await failing;
      expect(code).toBe(JsonRpcErrorCode.Timeout);
      expect(data).toMatchObject({ reason: 'search_timed_out', retryable: true });
      expect(data.recovery.hint).toMatch(/\bbusy\b.*\bagain\b/);
    });
  });

  it('tells nobody who owns a feed, in a result, a failure or the log', async () => {
    const shows = ['501', '502', '504', '511', '512', '513', '514', '515', '517', '519', '8999999'];
    const results = [
      await related({ shows, limit: 250 }),
      await related({ shows: ['101'] }),
      await failTool(podcastGetRelatedShows, { shows: ['Hive Hour'] }),
    ];
    expect(results[0]?.logged.length).toBeGreaterThan(0);
    const said = JSON.stringify(results);
    expect(said).not.toContain(OWNER_MARK);
    expect(said).not.toContain(OWNER_DOMAIN_MARK);
  });
});
