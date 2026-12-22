/**
 * @fileoverview The catalog's queries over a small store of made-up shows: what a search
 * matches, how a zero is explained, where a cancelled query stops, and what lookups,
 * connections and value lists return. Paging is in `catalog-queries.pages.test.ts`.
 * @module tests/services/catalog/catalog-queries.test
 */

import { join } from 'node:path';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import {
  CatalogQueries,
  type SearchControls,
  type SearchSort,
  type ShowConnections,
  type ShowLookup,
} from '@/services/catalog/catalog-queries.js';
import { LOOKALIKE_LABELS, titleHash, urlHash } from '@/services/catalog/schema.js';
import type { ShowReference } from '@/services/catalog/show-reference.js';
import { openSqlite, type SqliteDatabase } from '@/services/catalog/sqlite.js';
import { NEW_YEAR } from '../../helpers/catalog-model.js';
import {
  type OpenCatalog,
  openCatalog,
  PATIENT,
  type SearchOptions,
  searchRequest,
} from '../../helpers/open-catalog.js';
import { combine } from '../../helpers/search-cases.js';
import { buildStore } from '../../helpers/small-store.js';
import {
  OWNER_DOMAIN_MARK,
  OWNER_MARK,
  SHARED_GUID_SHOWS,
  SHOWS,
  sourceShow,
} from '../../helpers/source-catalog.js';
import { temporaryDirectory } from '../../helpers/temporary-directory.js';

let catalog: OpenCatalog;
beforeAll(async () => {
  catalog = await openCatalog(afterAll);
});

const idsOf = (shows: readonly { feed_id: number }[]) => shows.map((show) => show.feed_id);

/** What `run` throws. */
function errorOf(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('Nothing was thrown.');
}

describe('a query', () => {
  it.each([
    ['accents and case on Latin letters', 'CAFE creme', [101]],
    ['Hindi, whole words with their vowel signs', 'मधुमक्खी', [102]],
    ['Hindi, but not a part of a word', 'मधुमक', []],
    ['Russian', 'НОВОСТИ улья', [103]],
    ['Greek, with either sigma', 'ΚΥΨΈΛΗΣ', [104]],
    ['Arabic without its vowel marks', 'حكايات النحل', [105]],
    ['Thai inside a run of text', 'รังผึ้ง', [106]],
    ['Japanese inside a run of text', '蜂蜜', [107]],
    ['Korean without its particle', '꿀벌', [108]],
    ['Hebrew', 'הכוורת', [109]],
    ['a word with an emoji on its end', 'podcast', [347]],
    ['a word with a trademark sign on its end', 'magnetic', [348]],
    ['a word between two emoji', 'buzzwork', [348]],
    ['words from different fields', 'interviews example hive', [201]],
    ['a phrase inside one field', '"beekeeping news"', [201]],
    ['no phrase that runs from the title into the author', '"hour example"', []],
    ['no phrase in another order', '"news beekeeping"', []],
    ['either side of an OR', 'magnetic OR beekeeping', [201, 348]],
  ])('matches %s', (_name, query, expected) => {
    expect(catalog.searchIds({ query })).toEqual(expected);
  });

  it('leaves out a show that has an excluded word in any field searched', () => {
    // With an exclusion the query is no title, so nothing is pinned and popularity leads.
    const query = 'hive hour -interviews';
    expect(catalog.searchIds({ query })).toEqual([205, 203, 202, 204]);
    // Only the description says it, so a search of titles keeps the show.
    expect(catalog.searchIds({ query, searchIn: 'title' })).toEqual([205, 201, 203, 202, 204]);
  });

  it('looks only where it is told to', () => {
    expect(catalog.searchIds({ query: 'padded', searchIn: 'title' })).toEqual([345]);
    expect(catalog.searchIds({ query: 'beekeeping', searchIn: 'title' })).toEqual([]);
    expect(catalog.searchIds({ query: 'example audio', searchIn: 'author' })).toEqual([201]);
    expect(catalog.searchIds({ query: 'hive', searchIn: 'author' })).toEqual([]);
  });

  it.each(['xall', 'xclean', 'xexplicit', 'cscience', 'len', '66656e'])(
    'never matches the tag %s that the filters use',
    (query) => {
      expect(catalog.search({ query }).total).toBe(0);
    },
  );

  it.each([
    ['hiv*', []],
    ['title:magnetic', []],
    ['magnetic) OR (hive', [205, 201, 203, 202, 348, 204]],
    ['NEAR(magnetic', []],
    ["magnetic'; DROP TABLE show; --", []],
  ])('is text and never syntax: %s', (query, expected) => {
    const found = catalog.searchIds({ query, searchIn: 'title' });
    expect(found.filter((id) => id < 300 || id === 348)).toEqual(expected);
    expect(catalog.search().total).toBe(200);
  });

  it('finds no name or address of an owner, since the catalog holds none', () => {
    for (const query of [`${OWNER_MARK}201`, `${OWNER_DOMAIN_MARK}0`]) {
      expect(catalog.search({ query }).total).toBe(0);
    }
    const everything = JSON.stringify([
      catalog.search().shows,
      catalog.queries.facets('category', { limit: 100, offset: 0 }),
      catalog.queries.facets('language', { limit: 100, offset: 0 }),
      catalog.queries.related(
        [501, 511, 512].map((feedId) => ({ feedId, kind: 'feed_id' })),
        { limit: 100, offset: 0 },
        () => {},
      ),
    ]);
    expect(everything).toContain('Mirror Hive');
    expect(everything).not.toContain(OWNER_MARK);
    expect(everything).not.toContain(OWNER_DOMAIN_MARK);
  });
});

describe('a title or author with an apostrophe', () => {
  const plain = { itunesAuthor: 'Studio', description: 'Notes.' };
  let names: OpenCatalog;
  beforeAll(async () => {
    names = await openCatalog(afterAll, {
      shows: [
        sourceShow({ ...plain, id: 1, title: "It's Been a Minute", popularityScore: 9 }),
        sourceShow({ ...plain, id: 2, title: 'Its Been a Day', popularityScore: 8 }),
        sourceShow({ ...plain, id: 3, title: 'Talk', description: 'Its been a minute.' }),
        sourceShow({ ...plain, id: 4, title: 'Chat', description: "It's been a minute." }),
        sourceShow({ ...plain, id: 5, title: 'Dana O’Brell Needs a Friend' }),
        sourceShow({ ...plain, id: 6, title: 'Interviews', itunesAuthor: "Dana O'Brell" }),
        sourceShow({ ...plain, id: 7, title: "The 90's Hour" }),
        sourceShow({ ...plain, id: 8, title: "Histoire d'une ruche" }),
        sourceShow({ ...plain, id: 9, title: 'Dune Walks' }),
        sourceShow({ ...plain, id: 10, title: "Geek's", popularityScore: 7 }),
        sourceShow({ ...plain, id: 11, title: 'Geeks' }),
      ],
    });
  });

  it.each<[name: string, options: SearchOptions, expected: number[]]>([
    ['its title without it', { query: 'its been a minute' }, [1, 3]],
    ['the same in titles', { query: 'Its Been a Minute', searchIn: 'title' }, [1]],
    ['the same as a phrase', { query: '"its been a minute"', searchIn: 'title' }, [1]],
    // Only names are held in both spellings, so the description of show 3 says something else.
    ['its title with it', { query: "it's been a minute" }, [1, 4]],
    ['its title with a space for it', { query: 'it s been a minute', searchIn: 'title' }, [1]],
    ['a name', { query: 'dana obrell needs a friend' }, [5]],
    ['a name, among authors', { query: 'obrell', searchIn: 'author' }, [6]],
    ['a name, anywhere', { query: 'obrell' }, [6, 5]],
    ['a decade', { query: '90s' }, [7]],
    ['the word an elision would make', { query: 'dune' }, [9]],
    ['an elision with a space for it', { query: 'd une' }, [8]],
    ['a phrase of the end of a title and its start', { query: '"minute its"' }, []],
    ['a phrase of the two spellings', { query: '"geek s geeks"' }, []],
  ])('is found, or not, by %s', (_name, options, expected) => {
    expect(names.searchIds(options)).toEqual(expected);
    expect(names.search(options).total).toBe(expected.length);
  });

  it('comes after a show whose whole title is the query, however popular it is', () => {
    expect(names.searchIds({ query: 'geeks' })).toEqual([11, 10]);
    expect(names.searchIds({ query: "geek's" })).toEqual([10]);
  });

  it('is found by every sort, on every page, and left out by its excluded word', () => {
    for (const sort of ['best', 'newest_episode', 'recently_added', 'most_recommended'] as const) {
      const pages = [0, 1, 2].map((offset) =>
        names.search({ query: 'its', sort, limit: 1, offset }),
      );
      expect(
        pages.map(({ total }) => total),
        sort,
      ).toEqual([3, 3, 3]);
      const found = pages.flatMap(({ shows }) => idsOf(shows));
      expect(found.toSorted(), sort).toEqual([1, 2, 3]);
    }
    expect(names.searchIds({ query: 'been -its' })).toEqual([4]);
  });

  it('counts for the word that is typed without it when nothing matches', () => {
    expect(names.search({ query: 'its obrell' }).no_match?.words).toEqual([
      { word: 'its', matches: 3 },
      { word: 'obrell', matches: 2 },
    ]);
  });
});

describe('a filter', () => {
  const found = (options: SearchOptions) => catalog.searchIds(options).toSorted((a, b) => a - b);

  it.each([
    ['published_since', { query: 'fresh at nine' }, 'publishedSince', NEW_YEAR + 602 * 60],
    ['added_since', { query: 'fresh at nine' }, 'addedSince', NEW_YEAR - 2_000 * 86_400 + 602],
    ['min_episodes', { query: 'fresh at nine' }, 'minEpisodes', 10 + (602 % 90)],
  ] as const)('of %s takes in the value itself', (_name, options, field, value) => {
    expect(found({ ...options, [field]: value })).toEqual([602]);
    expect(found({ ...options, [field]: value + 1 })).toEqual([]);
  });

  it('of published_since leaves out shows without a date, however early it is', () => {
    const undated = catalog.model.rows.filter(({ newest }) => newest === 0);
    expect(undated.length).toBeGreaterThan(5);
    expect(catalog.search({ publishedSince: 0 }).total).toBe(200 - undated.length);
  });

  it('of min_episodes at one leaves out shows without any', () => {
    expect(found({ minEpisodes: 1 })).not.toContain(SHOWS.blank.id);
    expect(found({ minEpisodes: 1 })).toContain(SHOWS.digits.id);
  });

  it.each([
    ['Self-Improvement', 'self improvement'],
    ['Self-Improvement', 'SELFIMPROVEMENT'],
    ['Social Sciences', 'social sciences'],
    ['Tech News', 'tech-news'],
  ])('of a category reads %s written as "%s"', (category, written) => {
    const expected = catalog.model.rows
      .filter(({ show }) => show.categories.includes(category))
      .map(({ source }) => source.id)
      .toSorted((a, b) => a - b);
    expect(expected.length).toBeGreaterThan(0);
    expect(found({ categories: [written] })).toEqual(expected);
  });

  it.each([
    ['Arts & Food', ['Arts', 'Food']],
    ['Food and Arts', ['Arts', 'Food']],
    ['Food for Society', ['Food', 'Society']],
    // Apple's words for what the catalog calls `Science` and `Technology`.
    ['Nature Sciences', ['Nature', 'Science']],
    ['Tech Arts', ['Technology', 'Arts']],
  ])('of a category the catalog does not hold whole needs every word of "%s"', (name, words) => {
    const expected = catalog.model.rows
      .filter(({ show }) => words.every((word) => show.categories.includes(word)))
      .map(({ source }) => source.id)
      .toSorted((a, b) => a - b);
    expect(expected.length).toBeGreaterThan(0);
    expect(found({ categories: [name] })).toEqual(expected);
    expect(found({ excludeCategories: [name] })).toHaveLength(200 - expected.length);
  });

  it.each([
    ['en-US', [381, 382]],
    ['EN_us', [381, 382]],
    ['id', [386]],
    ['in', [386]],
    ['he', [109]],
    ['IW-il', [109]],
    ['yi', [387]],
    ['ji', [387]],
    ['zh', [389]],
    ['zh-hant', [389]],
    [' sv ', [388]],
    // Whatever publishers wrote is a value of its own.
    ['en-us, e', [383]],
    ['["en-us"', [384]],
    ['#', [385]],
  ])('of the language "%s" finds its shows', (language, expected) => {
    expect(found({ languages: [language] }).filter((id) => id < 800)).toEqual(expected);
  });

  it.each([
    [{ categories: ['Arts', 'Gardening'] }, { field: 'categories', value: 'Gardening' }],
    [
      { excludeCategories: ['Arts & Gardening'] },
      { field: 'exclude_categories', value: 'Arts & Gardening' },
      // The word that is missing, not only the pair it came in.
      '"gardening"',
    ],
    [{ categories: ['&'] }, { field: 'categories', value: '&' }],
    [{ languages: ['en', 'fr-CA'] }, { field: 'languages', value: 'fr-CA' }],
    [{ languages: ['tlh'] }, { field: 'languages', value: 'tlh' }],
  ])('rejects %o, naming the value', (options, data, missing = '') => {
    const error = errorOf(() => catalog.search(options));
    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'unknown_filter_value', ...data },
    });
    for (const part of [data.field, `"${data.value}"`, missing]) {
      expect((error as McpError).message).toContain(part);
    }
  });
});

describe('a search that finds nothing', () => {
  /** The model's number of matches. */
  const count = (...search: Parameters<OpenCatalog['model']['search']>) =>
    catalog.model.search(...search).length;

  it('says how many shows each word finds alone, and how many each filter kept away', () => {
    const { no_match, shows, total } = catalog.search({
      query: '"field notes" beekeeping OR interviews -"meadow studio" -hour',
      categories: ['Arts'],
      excludeCategories: ['Nature'],
      languages: ['en'],
      publishedSince: NEW_YEAR,
      addedSince: NEW_YEAR - 2_000 * 86_400,
      minEpisodes: 1_000,
      excludeExplicit: true,
    });
    expect({ shows, total }).toEqual({ shows: [], total: 0 });
    expect(no_match).toEqual({
      words: [
        { word: 'field notes', matches: count({ terms: { all: [['field notes']] } }) },
        { word: 'beekeeping', matches: 1 },
        { word: 'interviews', matches: 1 },
      ],
      without_filter: [
        '-"meadow studio"',
        '-hour',
        'categories',
        'exclude_categories',
        'languages',
        'exclude_explicit',
        'published_since',
        'added_since',
        'min_episodes',
      ].map((filter) => ({ filter, matches: 0 })),
    });
    expect(no_match?.words[0]?.matches).toBeGreaterThan(50);
  });

  it('counts what comes back without each filter, the others still in place', () => {
    const { keeps } = combine(['language', 'minEpisodes']);
    const search = { query: 'beekeeping', languages: ['fr'], minEpisodes: 1_000 };
    expect(catalog.search({ ...search, languages: ['en'] }).no_match).toEqual({
      words: [{ word: 'beekeeping', matches: 1 }],
      without_filter: [
        { filter: 'languages', matches: 0 },
        { filter: 'min_episodes', matches: 1 },
      ],
    });
    expect(catalog.search({ ...search, minEpisodes: 1 }).no_match?.without_filter).toEqual([
      { filter: 'languages', matches: 1 },
      { filter: 'min_episodes', matches: 0 },
    ]);
    // An excluded word is a filter too: without it, the shows that are left are the ones with the word.
    const excluding = catalog.search({
      query: 'hive -hive',
      languages: ['en'],
      minEpisodes: 30,
    }).no_match;
    expect(excluding?.without_filter[0]).toEqual({
      filter: '-hive',
      matches: count({ keeps, terms: { all: [['hive']] } }),
    });
    expect(excluding?.without_filter[0]?.matches).toBeGreaterThan(20);
  });

  it('counts the same words in every field when only one was searched', () => {
    const { no_match } = catalog.search({ query: 'beekeeping -sheep', searchIn: 'title' });
    expect(no_match).toEqual({
      words: [{ word: 'beekeeping', matches: 0 }],
      without_filter: [
        { filter: '-sheep', matches: 0 },
        { filter: 'search_in', matches: 1 },
      ],
    });
  });

  it('writes words as a person would, each one once', () => {
    const { no_match } = catalog.search({ query: 'ÉCOLE 蜂蜜酒 OR école "Nö such"' });
    expect(no_match).toEqual({
      words: [
        { word: 'ecole', matches: 0 },
        { word: '蜂蜜酒', matches: 0 },
        { word: 'no such', matches: 0 },
      ],
      without_filter: [],
    });
  });

  it('reports on filters alone when there was no query', () => {
    const { no_match } = catalog.search({ languages: ['fr'], minEpisodes: 1_000 });
    expect(no_match).toEqual({
      words: [],
      without_filter: [
        { filter: 'languages', matches: 0 },
        { filter: 'min_episodes', matches: 1 },
      ],
    });
  });

  it('leaves the whole report out as soon as there is no time for it', () => {
    const request = searchRequest({ query: 'hive honey -clover', languages: ['fr'] });
    const askedIn = (limit: number) => {
      let asked = 0;
      const hasTimeToExplain = () => ++asked <= limit;
      const result = catalog.queries.search(request, { ...PATIENT, hasTimeToExplain });
      return { asked, result };
    };
    const { asked, result } = askedIn(Number.POSITIVE_INFINITY);
    expect(result.no_match?.words).toHaveLength(2);
    // Before each of the four counts, and once more before it is handed over.
    expect(asked).toBeGreaterThan(4);
    for (let limit = 0; limit < asked; limit++) {
      expect(askedIn(limit).result).toEqual({ shows: [], total: 0 });
    }
  });

  it('is not explained when shows match but the page starts after the last of them', () => {
    expect(catalog.search({ query: 'hive hour', offset: 5 })).toEqual({ shows: [], total: 5 });
    expect(catalog.search({ query: 'hive hour', offset: 5_000_000_000 })).toEqual({
      shows: [],
      total: 5,
    });
  });
});

describe('a query nobody waits for any more', () => {
  /** The same store, with a record of each statement run and each checkpoint passed. */
  function watch() {
    const events: ('checkpoint' | 'statement')[] = [];
    const record =
      <Args extends unknown[], Result>(run: (...args: Args) => Result) =>
      (...args: Args) => {
        events.push('statement');
        return run(...args);
      };
    const db: SqliteDatabase = {
      ...catalog.db,
      prepare: (sql) => {
        const statement = catalog.db.prepare(sql);
        return {
          ...statement,
          all: record(statement.all) as typeof statement.all,
          get: record(statement.get) as typeof statement.get,
        };
      },
    };
    return { events, queries: new CatalogQueries(db) };
  }

  const gone = new Error('The caller has gone.');
  const references: ShowReference[] = [501, 511, 201].map((feedId) => ({
    feedId,
    kind: 'feed_id',
  }));
  const operations: [
    name: string,
    run: (queries: CatalogQueries, controls: SearchControls) => unknown,
    checkpoints: number,
  ][] = [
    ...(['best', 'newest_episode', 'recently_added', 'most_recommended'] as SearchSort[]).map(
      (sort): (typeof operations)[number] => [
        `search sorted by ${sort}`,
        (queries, controls) => queries.search(searchRequest({ query: 'hive', sort }), controls),
        // The default order reads one rank group at a time.
        sort === 'best' ? 10 : 2,
      ],
    ),
    [
      'search that finds nothing',
      (queries, controls) =>
        queries.search(searchRequest({ query: 'hive honey -a -b', languages: ['fr'] }), controls),
      5,
    ],
    [
      'read of connected shows',
      (queries, { checkpoint }) =>
        queries.related(references, { limit: 10, offset: 0 }, checkpoint),
      3,
    ],
  ];

  it.each(operations)('a %s stops at whichever checkpoint it comes to', (_name, run, least) => {
    const whole = watch();
    let checkpoints = 0;
    run(whole.queries, { ...PATIENT, checkpoint: () => checkpoints++ });
    expect(checkpoints).toBeGreaterThanOrEqual(least);

    for (let last = 1; last <= checkpoints; last++) {
      const { events, queries } = watch();
      let passed = 0;
      const checkpoint = () => {
        events.push('checkpoint');
        if (++passed === last) throw gone;
      };
      expect(errorOf(() => run(queries, { ...PATIENT, checkpoint }))).toBe(gone);
      expect(events.at(-1), `after checkpoint ${last}`).toBe('checkpoint');
    }
  });

  it('has a checkpoint before every count that explains a zero', () => {
    const { events, queries } = watch();
    const checkpoint = () => {
      events.push('checkpoint');
    };
    const request = searchRequest({ query: 'hive honey -a -b', languages: ['fr'] });
    const { no_match } = queries.search(request, { ...PATIENT, checkpoint });
    const counts = (no_match?.words.length ?? 0) + (no_match?.without_filter.length ?? 0);
    expect(counts).toBe(5);
    expect(events.slice(-2 * counts)).toEqual(
      Array.from({ length: counts }, () => ['checkpoint', 'statement']).flat(),
    );
  });
});

describe('the default order', () => {
  it('is read from the indexes, without a sort that would grow with the catalog', () => {
    const plans = new Map<string, string>();
    const queries = new CatalogQueries({
      ...catalog.db,
      prepare: (sql) => {
        const statement = catalog.db.prepare(sql);
        const explain = catalog.db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
        const withPlan =
          <Row>(run: (...params: never[]) => Row) =>
          (...params: unknown[]) => {
            const steps = explain.all<{ detail: string }>(...(params as never[]));
            plans.set(sql, steps.map(({ detail }) => detail).join('; '));
            return run(...(params as never[]));
          };
        return {
          ...statement,
          all: withPlan(statement.all) as typeof statement.all,
          get: withPlan(statement.get) as typeof statement.get,
        };
      },
    });
    const { options } = combine(['categories', 'excludedCategories', 'language', 'minEpisodes']);
    for (const query of [undefined, 'hive', 'hive hour', '-hive']) {
      for (const filters of [{}, options]) {
        queries.search(searchRequest({ query, ...filters, limit: 5, offset: 3 }), PATIENT);
      }
    }
    // The page itself is fetched in the order of its positions, which is as long as the page.
    const reads = [...plans].filter(([sql]) => !sql.includes('ORDER BY j.key'));
    expect(reads.some(([sql]) => sql.includes('ORDER BY search.rowid'))).toBe(true);
    for (const [sql, plan] of reads.filter(([sql]) => sql.includes('ORDER BY'))) {
      if (sql.includes('lookalike')) continue;
      expect(plan, sql).not.toContain('TEMP B-TREE');
    }
  });
});

describe('a lookup', () => {
  const lookup = (...references: ShowReference[]) => catalog.queries.lookup(references);
  const feed = (feedId: number): ShowReference => ({ feedId, kind: 'feed_id' });
  const byUrl = (url: string): ShowReference => ({ kind: 'feed_url', url });

  /** The best match and the further ones, by feed ID. */
  const matchesOf = (found: ShowLookup | undefined) =>
    found?.found ? [found.show.feed_id, ...idsOf(found.other_matches ?? [])] : [];

  it('returns the whole record by feed ID', () => {
    expect(lookup(feed(101))).toEqual([
      {
        found: true,
        matched_by: 'feed_id',
        show: {
          feed_id: 101,
          title: 'Café Crème & Croissants',
          author: 'Atelier Brûlée',
          description: 'Des recettes à goûter près de la ruche.',
          website: 'https://shows.example.com/101',
          feed_url: 'https://feeds.example.com/101/feed.xml',
          image_url: 'https://images.example.com/101.jpg',
          podcast_guid: '0f1e2d3c-4b5a-5978-8695-000000000065',
          apple_id: 1_500_000_101,
          apple_url: 'https://podcasts.apple.com/podcast/id1500000101',
          podcast_index_url: 'https://podcastindex.org/podcast/101',
          language: 'fr-fr',
          categories: ['Arts', 'Food'],
          explicit: false,
          episode_count: 21,
          newest_episode: '2026-01-01',
          oldest_episode: '2023-04-07',
          added: '2020-07-11',
          popularity: 6,
          recommended_by: 0,
        },
      },
    ]);
  });

  it('leaves out what the source left blank, and never calls it 1970', () => {
    for (const { id } of [SHOWS.blank, SHOWS.missing]) {
      expect(lookup(feed(id))[0]).toMatchObject({
        show: {
          feed_id: id,
          feed_url: `https://feeds.example.com/${id}/feed.xml`,
          podcast_index_url: `https://podcastindex.org/podcast/${id}`,
          explicit: false,
          episode_count: 0,
          popularity: 0,
          recommended_by: 0,
        },
      });
    }
    const [blank] = lookup(feed(SHOWS.blank.id));
    expect(blank?.found && Object.keys(blank.show).toSorted()).toEqual([
      'added',
      'categories',
      'episode_count',
      'explicit',
      'feed_id',
      'feed_url',
      'podcast_index_url',
      'popularity',
      'recommended_by',
    ]);
    // One day after the epoch is still how software writes "none", and a second later is a date.
    const [none, first] = lookup(feed(356), feed(357));
    expect(none?.found && none.show).not.toHaveProperty('newest_episode');
    expect(none?.found && none.show).not.toHaveProperty('oldest_episode');
    expect(first).toMatchObject({
      show: { newest_episode: '1970-01-02', oldest_episode: '1970-01-02' },
    });
  });

  it('passes a popularity above nine through as it is', () => {
    expect(lookup(feed(601))[0]).toMatchObject({ show: { popularity: 29 } });
  });

  it('answers every reference in order, the unknown and the repeated ones too', () => {
    const found = lookup(
      feed(202),
      feed(7_999_999),
      { kind: 'unrecognized' },
      feed(202),
      { kind: 'apple_id', appleId: 1_500_000_201 },
      byUrl('https://nobody.example.com/feed'),
      { kind: 'podcast_guid', guid: '00000000-0000-5000-8000-000000000000' },
    );
    expect(found.map(matchesOf)).toEqual([[202], [], [], [202], [201], [], []]);
    expect(found.filter((one) => !one.found)).toEqual(Array(4).fill({ found: false }));
    expect(lookup()).toEqual([]);
  });

  it('takes the number of the kind it was asked for', () => {
    expect(lookup(feed(304)).map(matchesOf)).toEqual([[304]]);
    expect(lookup({ kind: 'apple_id', appleId: 304 }).map(matchesOf)).toEqual([[305]]);
  });

  it('puts the best-ranked first when feeds share an Apple ID, and lists the others', () => {
    expect(lookup({ kind: 'apple_id', appleId: 1_600_000_301 })).toEqual([
      {
        found: true,
        matched_by: 'apple_id',
        show: catalog.model.row(301).show,
        other_match_count: 2,
        other_matches: [
          { feed_id: 302, title: 'Show 302', author: 'Studio 302', newest_episode: '2026-01-01' },
          { feed_id: 303, title: 'Show 303', author: 'Studio 303', newest_episode: '2026-01-01' },
        ],
      },
    ]);
  });

  it('lists 25 further feeds of a GUID and counts them all', () => {
    const guid = SHARED_GUID_SHOWS[0]?.podcastGuid ?? '';
    const [found] = lookup({ guid, kind: 'podcast_guid' });
    const ranked = catalog.model.rows
      .map(({ source }) => source)
      .filter(({ podcastGuid }) => podcastGuid === guid)
      .map(({ id }) => id);
    expect(ranked).toHaveLength(30);
    expect(found).toMatchObject({ found: true, other_match_count: 29 });
    expect(matchesOf(found)).toEqual(ranked.slice(0, 26));
  });

  it('finds one GUID however the feed spelled it', () => {
    const [found] = lookup({ kind: 'podcast_guid', guid: '0f1e2d3c-4b5a-5978-8695-000000abcdef' });
    expect(matchesOf(found).toSorted()).toEqual([321, 322, 323]);
    expect(found?.found && found.show.podcast_guid).toBe('0f1e2d3c-4b5a-5978-8695-000000abcdef');
    expect(lookup(feed(324))[0]).toMatchObject({ show: { podcast_guid: 'hive-text-guid' } });
  });

  it.each([
    ['as it is', 'https://feeds.example.com/201/feed.xml', [201]],
    ['with another scheme', 'http://feeds.example.com/201/feed.xml', [201]],
    ['without a scheme', 'feeds.example.com/201/feed.xml', [201]],
    ['in another case of the host', 'https://Feeds.EXAMPLE.com/201/feed.xml', [201]],
    ['with a slash and a fragment', 'https://feeds.example.com/201/feed.xml/#top', [201]],
    ['with a query string of its own', 'https://feeds.example.com/201/feed.xml?from=app', [201]],
    ['with the query string it needs', 'https://feeds.example.com/rss?id=335&format=full', [335]],
    ['with a query string that names another', 'https://feeds.example.com/rss?id=336', []],
    ['in another case of the path', 'https://feeds.example.com/201/FEED.xml', []],
    ['listed twice', 'https://feeds.example.com/shared/feed.xml', [332, 331]],
    ['one feed has and another had', 'https://old.example.com/moved.xml', [334, 333]],
  ])('finds an address %s', (_name, url, expected) => {
    const [found] = lookup(byUrl(url));
    expect(matchesOf(found)).toEqual(expected);
    expect(found).toMatchObject(
      expected.length > 0 ? { matched_by: 'feed_url' } : { found: false },
    );
  });

  it('puts the feed that is at an address now before a better-ranked one that has left it', async () => {
    const url = 'https://feeds.example.com/address.xml';
    const { queries } = await openCatalog(onTestFinished, {
      shows: [
        sourceShow({ id: 1, originalUrl: url, popularityScore: 9 }),
        sourceShow({ id: 2, url }),
        sourceShow({ id: 3, originalUrl: `${url}/`, popularityScore: 1 }),
      ],
    });
    expect(queries.lookup([byUrl(url)]).map(matchesOf)).toEqual([[2, 1, 3]]);
  });

  it('confirms a hash by comparing what was hashed', async () => {
    const path = join(temporaryDirectory(), 'store.sqlite');
    await buildStore(path, { shows: [SHOWS.hiveHour, SHOWS.hiveHourWeekly, SHOWS.latin] });
    const db = openSqlite(path, { readonly: false });
    onTestFinished(() => db.close());
    const pos = db.prepare('SELECT pos FROM show WHERE feed_id = 205').get<{ pos: number }>()?.pos;
    // `Hive Hour Weekly` is more popular, matches the query, and now collides in both hashes.
    db.prepare('INSERT INTO url_key VALUES (?, ?)').run(urlHash(SHOWS.hiveHour.url), pos ?? 0);
    db.prepare('UPDATE show SET title_hash = ? WHERE pos = ?').run(
      titleHash('Hive Hour'),
      pos ?? 0,
    );
    const queries = new CatalogQueries(db);
    expect(queries.lookup([byUrl(SHOWS.hiveHour.url)]).map(matchesOf)).toEqual([[201]]);
    const { shows, total } = queries.search(searchRequest({ query: 'hive hour' }), PATIENT);
    expect({ ids: idsOf(shows), total }).toEqual({ ids: [201, 205], total: 2 });
  });

  it('names the original of a copy, and of nothing else', () => {
    const [copy, original, moved, mirror] = lookup(feed(512), feed(511), feed(513), feed(516));
    expect(copy).toMatchObject({
      show: { copy_of: { feed_id: 511, title: 'Mirror Hive', confidence: 0.98 } },
    });
    for (const other of [original, moved, mirror]) {
      expect(other?.found && other.show).not.toHaveProperty('copy_of');
    }
  });

  it('names the most confident original, and the better-ranked of two alike', async () => {
    const { queries } = await openCatalog(onTestFinished, {
      shows: [
        sourceShow({ id: 1, popularityScore: 1 }),
        sourceShow({ id: 2, title: '', popularityScore: 3 }),
        sourceShow({ id: 3, popularityScore: 2 }),
        sourceShow({ id: 4 }),
        sourceShow({ id: 5 }),
      ],
      lookalikes: [
        { a: 1, b: 4, label: 'copy', confidence: 0.9 },
        { a: 2, b: 4, label: 'copy', confidence: 0.6 },
        { a: 3, b: 4, label: 'unclear', confidence: 1 },
        { a: 1, b: 5, label: 'copy', confidence: 0.7 },
        { a: 2, b: 5, label: 'copy', confidence: 0.7 },
        { a: 3, b: 5, label: 'copy', confidence: 0.7 },
      ],
    });
    const originals = queries
      .lookup([feed(4), feed(5)])
      .map((one) => (one.found ? one.show.copy_of : undefined));
    expect(originals).toEqual([
      { feed_id: 1, title: 'Show 1', confidence: 0.9 },
      { feed_id: 2, confidence: 0.7 },
    ]);
  });

  it('names no original that the dates rule out, and else the next most confident one', async () => {
    const { queries } = await openCatalog(onTestFinished, {
      // Listed in the order of their IDs.
      shows: [1, 2, 3, 4].map((id) => sourceShow({ id })),
      lookalikes: [
        { a: 4, b: 2, label: 'copy', confidence: 0.75, basis: 'first_stored' },
        { a: 4, b: 3, label: 'copy', confidence: 0.75, basis: 'first_stored' },
        { a: 1, b: 3, label: 'copy', confidence: 0.6, basis: 'first_stored' },
        { a: 3, b: 1, label: 'copy', confidence: 0.5, basis: 'itunes_id' },
      ],
    });
    const originals = queries
      .lookup([feed(2), feed(4), feed(3), feed(1)])
      .map((one) => (one.found ? (one.show.copy_of ?? 'none') : 'not found'));
    expect(originals).toEqual([
      'none',
      'none',
      { feed_id: 1, title: 'Show 1', confidence: 0.6 },
      { feed_id: 3, title: 'Show 3', confidence: 0.5 },
    ]);
  });
});

describe('connected shows', () => {
  const feed = (feedId: number): ShowReference => ({ feedId, kind: 'feed_id' });
  const related = (feedIds: number[], page = { limit: 100, offset: 0 }) =>
    catalog.queries.related(feedIds.map(feed), page, () => {});
  /** The lists of an input that was found. */
  function connectionsOf(input: ShowConnections | undefined) {
    if (!input?.found) throw new Error('The show was not found.');
    return input;
  }

  it('are the shows whose podcasters recommend it, and the ones it recommends', () => {
    const [recommended, recommender] = related([501, 504]).inputs.map(connectionsOf);
    // Five feeds of four authors. The show itself and its author's other show are left out.
    expect(recommended).toMatchObject({
      feed_id: 501,
      title: 'Well Regarded',
      categories: ['Society', 'Culture'],
      language: 'en',
      recommending_shows: { total: 5 },
      recommended_shows: { total: 0, shows: [] },
    });
    expect(idsOf(recommended?.recommending_shows.shows ?? [])).toEqual([506, 505, 504, 503, 502]);
    expect(recommended?.recommending_shows.shows[1]).toEqual({
      feed_id: 505,
      title: 'Show 505',
      categories: ['Society', 'Culture'],
      language: 'en',
      episode_count: 65,
      newest_episode: '2026-01-01',
      popularity: 0,
      recommended_by: 0,
    });
    expect(recommender?.recommending_shows).toEqual({ shows: [], total: 0 });
    expect(idsOf(recommender?.recommended_shows.shows ?? [])).toEqual([602, 601, 201, 501]);
  });

  it('are what the same podcasters also recommend, most shared first', () => {
    const { also_recommended: also } = related([501]);
    expect(also.total).toBe(4);
    expect(
      also.shows.map(({ feed_id, recommenders, shared_recommenders, shared_with }) => ({
        feed_id,
        recommenders,
        shared_recommenders,
        shared_with,
      })),
    ).toEqual([
      {
        feed_id: 201,
        recommenders: [
          { feed_id: 505, title: 'Show 505' },
          { feed_id: 504, title: 'Show 504' },
        ],
        shared_recommenders: 2,
        shared_with: [501],
      },
      ...[
        { feed_id: 602, by: 504 },
        { feed_id: 601, by: 504 },
        { feed_id: 508, by: 502 },
      ].map(({ by, feed_id }) => ({
        feed_id,
        recommenders: [{ feed_id: by, title: `Show ${by}` }],
        shared_recommenders: 1,
        shared_with: [501],
      })),
    ]);
  });

  it('count two feeds of one author once, and name both', async () => {
    const { queries } = await openCatalog(onTestFinished, {
      shows: [
        ...[1, 2, 3].map((id) => sourceShow({ id })),
        sourceShow({ id: 11, itunesAuthor: 'Café Studio', title: '' }),
        sourceShow({ id: 12, itunesAuthor: 'CAFE studio' }),
        sourceShow({ id: 13 }),
      ],
      recommendations: [
        { feedId: 1, sources: [{ feedId: 11 }, { feedId: 12 }] },
        { feedId: 2, sources: [{ feedId: 11 }, { feedId: 12 }] },
        { feedId: 3, sources: [{ feedId: 11 }, { feedId: 13 }] },
      ],
    });
    const { also_recommended: also } = queries.related(
      [feed(1)],
      { limit: 10, offset: 0 },
      () => {},
    );
    expect(also.shows).toMatchObject([
      {
        feed_id: 3,
        recommended_by: 2,
        shared_recommenders: 1,
        recommenders: [{ feed_id: 11 }],
      },
      {
        feed_id: 2,
        recommended_by: 1,
        shared_recommenders: 1,
        recommenders: [{ feed_id: 12, title: 'Show 12' }, { feed_id: 11 }],
      },
    ]);
    expect(also.shows[1]?.recommenders[1]).toEqual({ feed_id: 11 });
  });

  it('are the other feeds of the same show, each with the likely original', () => {
    const [original, copy, moved] = related([511, 512, 513]).inputs.map(connectionsOf);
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
    expect(moved?.other_feeds).toMatchObject({
      total: 1,
      shows: [{ feed_id: 514, label: 'host_migration', likely_original: 'other_feed' }],
    });
  });

  it('are other feeds without a likely original where the dates rule out the source’s choice', async () => {
    const { queries } = await openCatalog(onTestFinished, {
      shows: [
        sourceShow({ id: 1, createdOn: NEW_YEAR }),
        // A day apart, and the first of them one second after the show it is paired with.
        ...LOOKALIKE_LABELS.map((_, i) =>
          sourceShow({ id: 11 + i, createdOn: NEW_YEAR + 1 + i * 86_400 }),
        ),
        sourceShow({ id: 21, createdOn: 0 }),
      ],
      lookalikes: [
        ...LOOKALIKE_LABELS.map((label, i) => ({
          a: 11 + i,
          b: 1,
          basis: 'first_stored',
          confidence: (9 - i) / 10,
          label,
        })),
        { a: 21, b: 1, basis: 'first_stored', confidence: 0.1, label: 'copy' },
      ],
    });
    const seen = queries
      .related([1, 11, 12, 13, 14, 15, 21].map(feed), { limit: 100, offset: 0 }, () => {})
      .inputs.map(connectionsOf)
      .map(({ added, other_feeds: { shows, total } }) => ({
        added,
        total,
        pairs: shows.map((other) => [
          other.feed_id,
          other.added,
          other.label,
          other.confidence,
          'likely_original' in other ? other.likely_original : 'left out',
        ]),
      }));
    expect(seen).toEqual([
      {
        added: '2026-01-01',
        total: 6,
        pairs: [
          [11, '2026-01-01', 'copy', 0.9, 'left out'],
          [12, '2026-01-02', 'host_migration', 0.8, 'left out'],
          [13, '2026-01-03', 'same_owner_mirror', 0.7, 'left out'],
          [14, '2026-01-04', 'duplicate_listing', 0.6, 'left out'],
          [15, '2026-01-05', 'unclear', 0.5, 'left out'],
          // Nothing is known of when this one was listed, so nothing speaks against it.
          [21, undefined, 'copy', 0.1, 'other_feed'],
        ],
      },
      ...(
        [
          ['2026-01-01', 'copy', 0.9, 'left out'],
          ['2026-01-02', 'host_migration', 0.8, 'left out'],
          ['2026-01-03', 'same_owner_mirror', 0.7, 'left out'],
          ['2026-01-04', 'duplicate_listing', 0.6, 'left out'],
          ['2026-01-05', 'unclear', 0.5, 'left out'],
          [undefined, 'copy', 0.1, 'this_show'],
        ] as const
      ).map(([added, ...pair]) => ({ added, total: 1, pairs: [[1, '2026-01-01', ...pair]] })),
    ]);
  });

  it('are answered for each reference in order, the unknown and the repeated ones too', () => {
    const { also_recommended: also, inputs } = related([508, 7_999_999, 508]);
    expect(inputs[1]).toEqual({ found: false });
    expect(inputs[0]).toEqual(inputs[2]);
    expect(connectionsOf(inputs[0]).recommending_shows.total).toBe(1);
    expect(also.shows[0]).toMatchObject({ feed_id: 501, shared_with: [508] });
    expect(related([7_999_999])).toEqual({
      also_recommended: { shows: [], total: 0 },
      inputs: [{ found: false }],
    });
  });

  /** Forty shows by eleven authors who recommend each other a lot, and as many labelled pairs. */
  describe('in a dense catalog', () => {
    const shows = Array.from({ length: 40 }, (_, i) =>
      sourceShow({
        id: 1 + i,
        itunesAuthor: i % 11 === 0 ? '' : `Studio ${i % 11}`,
        popularityScore: i % 3,
      }),
    );
    const others = (id: number, step: number, count: number) =>
      Array.from({ length: count }, (_, i) => ((id + step * (i + 1)) % 40) + 1);
    const recommendations = shows.map(({ id }) => ({
      feedId: id,
      sources: others(id, 7, (id * 5) % 13).map((feedId) => ({ feedId })),
    }));
    const labels = ['copy', 'unclear', 'host_migration'] as const;
    const lookalikes = shows.flatMap(({ id }) =>
      others(id, 3, id % 4).map((other, i) => ({
        a: id,
        b: other,
        // Dates rise with the ID, so they speak against a pair that points back.
        basis: id % 2 ? 'first_stored' : 'itunes_id',
        confidence: ((id + i) % 5) / 4,
        label: labels[i % 3] ?? 'copy',
      })),
    );
    let dense: OpenCatalog;
    beforeAll(async () => {
      dense = await openCatalog(afterAll, { lookalikes, recommendations, shows });
    });

    it.each([
      { limit: 100, offset: 0 },
      { limit: 3, offset: 0 },
      { limit: 3, offset: 2 },
      { limit: 5, offset: 9 },
      { limit: 4, offset: 22 },
      { limit: 1, offset: 100 },
    ])('are pages of the whole lists: $limit from $offset', ({ limit, offset }) => {
      const { model } = dense;
      const page = <Row>(rows: readonly Row[]) => ({
        total: rows.length,
        shows: rows.slice(offset, offset + limit),
      });
      for (const feedIds of [[1], [12, 5], [40, 23, 9, 31]]) {
        const found = dense.queries.related(feedIds.map(feed), { limit, offset }, () => {});
        expect(found.also_recommended).toEqual(page(model.alsoRecommended(feedIds).shows));
        expect(found.inputs).toEqual(
          feedIds.map((id) => ({
            found: true,
            feed_id: id,
            title: `Show ${id}`,
            added: '2020-07-11',
            categories: ['Society', 'Culture'],
            language: 'en',
            recommending_shows: page(model.recommendedBy(id)),
            recommended_shows: page(model.recommends(id)),
            other_feeds: page(model.otherFeeds(id)),
          })),
        );
      }
      expect(model.alsoRecommended([40, 23, 9, 31]).total).toBe(25);
    });
  });
});

describe('the values of a filter', () => {
  it.each(['category', 'language'] as const)('of a %s are paged, most shows first', (kind) => {
    const expected = catalog.model.facets(kind);
    expect(expected.length).toBeGreaterThan(8);
    for (let offset = 0; offset < expected.length + 4; offset += 3) {
      expect(catalog.queries.facets(kind, { limit: 3, offset })).toEqual({
        total: expected.length,
        rows: expected.slice(offset, offset + 3),
      });
    }
  });

  it('are the values the source holds, normalized the way a filter reads them', () => {
    const { rows } = catalog.queries.facets('language', { limit: 100, offset: 0 });
    const values = rows.map(({ value }) => value);
    expect(values[0]).toBe('en');
    expect(values).toEqual(expect.arrayContaining(['he-il', 'id', 'yi', 'en-us, e', '["en-us"']));
    expect(values).not.toContain('iw-il');
    for (const value of values) {
      expect(catalog.search({ languages: [value], limit: 1 }).total, value).toBeGreaterThan(0);
    }
  });
});
