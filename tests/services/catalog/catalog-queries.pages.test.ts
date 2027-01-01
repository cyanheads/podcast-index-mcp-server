/**
 * @fileoverview Every page of a search against the same slice of the whole order, which the
 * model works out in plain JavaScript: each sort, field and filter, alone and combined, and
 * offsets before, inside and after the pinned titles.
 * @module tests/services/catalog/catalog-queries.pages.test
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SearchField, SearchSort } from '@/services/catalog/show-search.js';
import { type ModelSearch, NEW_YEAR } from '../../helpers/catalog-model.js';
import { type OpenCatalog, openCatalog, type SearchOptions } from '../../helpers/open-catalog.js';
import {
  combine,
  FILTERS,
  type FilterCase,
  type FilterName,
  QUERIES,
} from '../../helpers/search-cases.js';
import { SOURCE_SHOWS, sourceShow } from '../../helpers/source-catalog.js';

const DAY = 86_400;
const SORTS: readonly SearchSort[] = [
  'best',
  'newest_episode',
  'recently_added',
  'most_recommended',
];
const FIELDS: readonly SearchField[] = ['all', 'title', 'author'];

/** Each filter alone, and sets that still leave shows of the plain search. */
const FILTER_CASES: readonly FilterCase[] = [
  combine([]),
  ...(Object.keys(FILTERS) as FilterName[]).map((name) => combine([name])),
  combine(['excludedCategories', 'language']),
  combine(['publishedSince', 'excludeExplicit', 'minEpisodes']),
  combine(['categories', 'language', 'publishedSince', 'addedSince', 'excludeExplicit']),
  combine([
    'categories',
    'excludedCategories',
    'language',
    'publishedSince',
    'addedSince',
    'minEpisodes',
    'excludeExplicit',
  ]),
];

/** Compares one page with the model's slice, and the total with the length of the whole. */
function expectPage(
  catalog: OpenCatalog,
  options: SearchOptions & { limit: number; offset: number },
  expected: readonly number[],
  name = '',
): void {
  const { limit, offset } = options;
  const { shows, total } = catalog.search(options);
  const where = `${name}, limit ${limit}, offset ${offset}`;
  expect(total, `total: ${where}`).toBe(expected.length);
  expect(
    shows.map((show) => show.feed_id),
    where,
  ).toEqual(expected.slice(offset, offset + limit));
}

it('pages through literal titles before Catalan variants, with one order for explicit sorts', async () => {
  const db = await openCatalog(afterAll, {
    shows: [
      sourceShow({ id: 1, title: 'Collegi radio', popularityScore: 9 }),
      sourceShow({ id: 2, title: 'Collegi' }),
      sourceShow({ id: 3, title: 'Col·legi radio', popularityScore: 9 }),
      sourceShow({ id: 4, title: 'Col.legi' }),
      sourceShow({ id: 5, title: 'Col legi' }),
      sourceShow({ id: 6, title: 'Audio', description: 'Col·legi' }),
      sourceShow({ id: 7, title: 'Audio', itunesAuthor: 'Col·legi' }),
    ],
  });
  for (const offset of [0, 1, 2, 3, 4, 5, 6, 7]) {
    expectPage(db, { query: 'collegi', limit: 2, offset }, [2, 1, 4, 3, 6, 7]);
    expectPage(
      db,
      { query: 'collegi', sort: 'newest_episode', limit: 2, offset },
      [7, 6, 4, 3, 2, 1],
    );
  }
  expect(db.searchIds({ query: '-collegi' })).toEqual([5]);
  expect(db.searchIds({ query: '"collegi radio"', searchIn: 'title' })).toEqual([1, 3]);
  expect(db.searchIds({ query: 'col.legi', searchIn: 'title' })).not.toContain(2);
  expect(db.searchIds({ query: 'col·legi', searchIn: 'title' }).slice(-2)).toEqual([2, 1]);
  expect(db.searchIds({ query: 'col·legi' })).toEqual([4, 3, 6, 7, 2, 1]);
  expect(db.searchIds({ query: '-col·legi' })).toEqual([5]);
  expect(db.searchIds({ query: '"col legi" -col·legi' })).toEqual([5]);
  expect(db.searchIds({ query: 'col·legi OR "col legi"' })).toContain(5);
  expect(db.searchIds({ query: 'col·legi', sort: 'newest_episode' })).toEqual([7, 6, 4, 3, 2, 1]);
  expect(db.search({ query: 'collegi absent' }).no_match?.words).toEqual([
    { word: 'collegi', matches: 6 },
    { word: 'absent', matches: 0 },
  ]);
});

it('pages through exact pins, differently spaced titles and ordinary matches once', async () => {
  const db = await openCatalog(afterAll, {
    shows: [
      sourceShow({ id: 1, title: 'Radio Lab' }),
      sourceShow({ id: 2, title: 'More Radio Lab', popularityScore: 9 }),
      ...[3, 4, 5, 6].map((id) =>
        sourceShow({
          id,
          title: 'Radiolab',
          description: id === 6 ? 'radio lab' : '',
          language: id === 5 ? 'fr' : 'en',
        }),
      ),
      sourceShow({ id: 7, title: 'Radio Lab After Dark' }),
      sourceShow({ id: 8, title: "d'une" }),
      sourceShow({ id: 9, title: 'SmartLess' }),
      sourceShow({ id: 10, title: 'The NoSleep Podcast' }),
      sourceShow({ id: 11, title: 'Stuff You Should Know' }),
      sourceShow({ id: 12, title: 'Darknet Diaries' }),
    ],
  });
  const query = 'radio lab';
  const terms = { all: [['radio'], ['lab']], title: query, spacing: query };
  expect(db.model.search({ terms })).toEqual([1, 6, 5, 4, 2, 7]);
  for (const sort of SORTS) {
    const expected = db.model.search({ terms, sort });
    for (let offset = 0; offset <= expected.length; offset++)
      expectPage(db, { query, sort, offset, limit: 1 }, expected);
  }
  for (let offset = 0; offset < 9; offset++) {
    expectPage(db, { query, offset, limit: 2 }, [1, 6, 5, 4, 2, 7]);
    expectPage(db, { query, offset, limit: 2, sort: 'newest_episode' }, [7, 6, 5, 4, 2, 1]);
  }
  expect(db.searchIds({ query, languages: ['en'] })).toEqual([1, 6, 4, 3, 2, 7]);
  expect(db.searchIds({ query: '"radio lab"' })).toEqual([1, 2, 6, 7]);
  expect(db.searchIds({ query: 'smart less' })).toEqual([9]);
  expect(db.searchIds({ query: 'the no sleep podcast' })).toEqual([10]);
  expect(db.searchIds({ query: 'stuffyoushouldknow' })).toEqual([11]);
  expect(db.searchIds({ query: 'dark net diaries' })).toEqual([12]);
  expect(db.searchIds({ query: 'dune' })).toEqual([]);
  for (const q of ['smart OR less', 'smart less -radio', 'smart AND less', '"smart less"']) {
    expect(db.searchIds({ query: q })).not.toContain(9);
  }
  expect(
    db.search({ query: 'smart less', searchIn: 'author' }).no_match?.without_filter,
  ).toContainEqual({ filter: 'search_in', matches: 1 });
  expect(
    db.search({ query: 'smart less', languages: ['fr'] }).no_match?.without_filter,
  ).toContainEqual({ filter: 'languages', matches: 1 });
});

it('does not let 26 spacing variants displace an exact pin', async () => {
  const db = await openCatalog(afterAll, {
    shows: [
      sourceShow({ id: 1, title: 'History' }),
      sourceShow({ id: 2, title: 'World History', popularityScore: 9 }),
      ...Array.from({ length: 26 }, (_, i) => sourceShow({ id: i + 3, title: 'Hi Story' })),
    ],
  });
  expect(db.searchIds({ query: 'history' })).toEqual([1, 2]);
});

it('orders literals before added spellings even across a page boundary', async () => {
  const db = await openCatalog(afterAll, {
    shows: [
      sourceShow({ id: 1, title: 'E-commerce' }),
      sourceShow({ id: 2, title: 'Today in E Commerce' }),
      sourceShow({ id: 3, title: 'Ecommerce', popularityScore: 9 }),
      sourceShow({ id: 4, title: 'Stories', description: 'Ecommerce' }),
      sourceShow({ id: 5, title: 'القرآن', popularityScore: 9 }),
      sourceShow({ id: 6, title: 'قصص القران' }),
    ],
  });
  expect(
    db.model.search({
      terms: { all: [['e commerce']], variants: [['ecommerce']], title: 'e commerce' },
    }),
  ).toEqual([1, 2, 3, 4]);
  for (let offset = 0; offset <= 5; offset++)
    expectPage(db, { query: 'e-commerce', offset, limit: 2 }, [1, 2, 3, 4]);
  expect(db.searchIds({ query: 'ecommerce' })).toEqual([3, 4, 1]);
  expect(db.searchIds({ query: '"ecommerce"' })).toEqual([3, 4]);
  expect(db.searchIds({ query: 'e-commerce -"e-commerce"' })).toEqual([3, 4]);
  expect(db.searchIds({ query: 'القران' })).toEqual([6, 5]);
  expect(db.searchIds({ query: '"القران"' })).toEqual([6]);
  expect(db.searchIds({ query: '-e-commerce' })).toEqual([5, 6]);
});

describe('the made-up catalog', () => {
  let catalog: OpenCatalog;
  beforeAll(async () => {
    catalog = await openCatalog(afterAll);
  });

  it('has shows on both sides of every filter and query, or a comparison would mean little', () => {
    const sizes = [
      ...FILTER_CASES.slice(1).map(({ keeps }) => ({ keeps })),
      ...QUERIES.slice(1).map(({ terms }) => ({ terms })),
    ].map((search) => catalog.model.search(search).length);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(3);
    expect(Math.max(...sizes)).toBeLessThan(SOURCE_SHOWS.length);
  });

  describe.each(SORTS)('sorted by %s', (sort) => {
    describe.each(FIELDS)('searching %s', (searchIn) => {
      it.each(QUERIES.map((query) => ({ name: query.query ?? 'nothing', ...query })))(
        'pages through $name with every filter',
        ({ query, terms }) => {
          for (const { keeps, name, options } of FILTER_CASES) {
            const search: ModelSearch = { keeps, searchIn, sort, terms };
            const expected = catalog.model.search(search);
            const asked = { ...options, query, searchIn, sort };
            expectPage(catalog, { ...asked, limit: 750, offset: 0 }, expected, name);
            // Every page, the first one past the end, and one further out.
            for (let offset = 0; offset < expected.length + 14; offset += 7) {
              expectPage(catalog, { ...asked, limit: 7, offset }, expected, name);
            }
            expectPage(catalog, { ...asked, limit: 1, offset: expected.length }, expected, name);
          }
        },
      );
    });
  });

  it('returns each show as the source has it', () => {
    const { shows } = catalog.search();
    expect(shows).toHaveLength(SOURCE_SHOWS.length);
    expect(shows).toEqual(catalog.model.rows.map(({ show }) => show));
  });
});

/**
 * Three shows titled `Hive` in the middle of a catalog where every rank group mixes shows that
 * match by title, by author, by description and not at all.
 */
describe('pinned titles', () => {
  const shows = [
    ...Array.from({ length: 45 }, (_, i) =>
      sourceShow({
        id: 1_001 + i,
        title: i % 3 === 0 ? `Hive ${i}` : `Meadow ${i}`,
        itunesAuthor: i % 5 === 0 ? `Hive Studio ${i}` : `Studio ${i}`,
        description: i % 7 === 6 ? 'About nothing.' : 'About one hive.',
        explicit: i % 4 === 0 ? 1 : 0,
        newestItemPubdate: NEW_YEAR + (i % 6) * DAY,
        popularityScore: i % 2,
      }),
    ),
    // Its author matches too, so a search of authors would show whether titles are pinned there.
    sourceShow({ id: 1_101, title: 'Hive', itunesAuthor: 'Hive Works' }),
    sourceShow({ id: 1_102, title: 'HIVE!', newestItemPubdate: NEW_YEAR - DAY }),
    sourceShow({ id: 1_103, title: ' hivé ', explicit: 1, popularityScore: 1 }),
  ];
  /** Every ninth show has one recommender more than the rest. */
  const recommendations = shows
    .filter((_, i) => i % 9 === 1)
    .map(({ id }) => ({ feedId: id, sources: [{ feedId: 1_045 }] }));
  let catalog: OpenCatalog;
  beforeAll(async () => {
    catalog = await openCatalog(afterAll, { shows, recommendations });
  });

  const asked: SearchOptions = { query: 'hive' };
  const terms = { all: [['hive']], title: 'hive' };

  it('lead in rank order, ahead of more popular shows', () => {
    const expected = catalog.model.search({ terms });
    // The popular one, the one somebody recommends, and the one that is only newer.
    expect(expected.slice(0, 3)).toEqual([1_103, 1_102, 1_101]);
    expect(expected.length).toBeGreaterThan(40);
    expect(catalog.searchIds(asked)).toEqual(expected);
  });

  describe.each([
    { filter: combine([]), pinned: 3 },
    { filter: combine(['excludeExplicit']), pinned: 2 },
    { filter: combine(['publishedSince', 'excludeExplicit']), pinned: 0 },
    {
      filter: {
        name: 'published in the new year',
        options: { publishedSince: NEW_YEAR },
        keeps: ({ newest }) => newest >= NEW_YEAR,
      } satisfies FilterCase,
      pinned: 2,
    },
  ])('with $filter.name', ({ filter: { keeps, options }, pinned }) => {
    it.each([1, 2, 3, 4, 5, 11, 60])('are paged through at every offset, %i at a time', (limit) => {
      const expected = catalog.model.search({ keeps, terms });
      const titled = [1_101, 1_102, 1_103];
      expect(expected.slice(0, 3).filter((id) => titled.includes(id))).toHaveLength(pinned);
      for (let offset = 0; offset <= expected.length + 1; offset++) {
        expectPage(catalog, { ...asked, ...options, limit, offset }, expected);
      }
    });
  });

  it('are pinned when only titles are searched, and not when only authors are', () => {
    for (const searchIn of ['title', 'author'] as const) {
      const expected = catalog.model.search({ searchIn, terms });
      expect(expected.length).toBeGreaterThan(5);
      for (let offset = 0; offset <= expected.length; offset++) {
        expectPage(catalog, { ...asked, limit: 4, offset, searchIn }, expected, searchIn);
      }
    }
  });
});

describe('the default order', () => {
  const recommender = { popularityScore: 0, title: 'Critic', description: 'Reviews.' };
  const famous = { popularityScore: 9, description: 'Crime, science and beekeeping.' };
  const shows = [
    // Named for the subject.
    sourceShow({ id: 3_001, title: 'Beekeeping Today', popularityScore: 9 }),
    sourceShow({ id: 3_002, title: 'Beekeeping at Home', popularityScore: 5 }),
    sourceShow({ id: 3_003, title: 'Studio Talk', itunesAuthor: 'Beekeeping Guild' }),
    // Famous, and only described with it.
    sourceShow({ ...famous, id: 3_101, title: 'Morning Quiz' }),
    sourceShow({ ...famous, id: 3_102, title: 'Evening Quiz' }),
    sourceShow({ ...famous, id: 3_103, title: 'Late Quiz', popularityScore: 8 }),
    sourceShow({ ...famous, id: 3_104, title: 'Old Quiz', popularityScore: 7 }),
    sourceShow({ ...recommender, id: 3_201, itunesAuthor: 'Ada Quill' }),
    sourceShow({ ...recommender, id: 3_202, itunesAuthor: 'Cy Marrow' }),
  ];
  const recommendations = [
    { feedId: 3_101, sources: [{ feedId: 3_201 }, { feedId: 3_202 }] },
    { feedId: 3_102, sources: [{ feedId: 3_201 }] },
  ];
  let catalog: OpenCatalog;
  beforeAll(async () => {
    catalog = await openCatalog(afterAll, { shows, recommendations });
  });

  it('lets shows named for the query and shows that only mention it take turns', () => {
    expect(catalog.searchIds({ query: 'beekeeping' })).toEqual([
      3_001, 3_101, 3_002, 3_102, 3_003, 3_103, 3_104,
    ]);
  });

  it('goes on with one list when the other is used up', () => {
    expect(catalog.searchIds({ query: 'beekeeping', limit: 3, offset: 4 })).toEqual([
      3_003, 3_103, 3_104,
    ]);
    // Only one of the famous shows was left in, so the named ones run on.
    const query = 'beekeeping -evening -late -old';
    expect(catalog.searchIds({ query })).toEqual([3_001, 3_101, 3_002, 3_003]);
  });

  it('is one list when only titles are searched', () => {
    expect(catalog.searchIds({ query: 'quiz', searchIn: 'title' })).toEqual([
      3_101, 3_102, 3_103, 3_104,
    ]);
  });
});

describe('a title that many shows share', () => {
  const titled = (count: number, first: number, title: string) =>
    Array.from({ length: count }, (_, i) =>
      sourceShow({ id: first + i, title, explicit: i === 0 ? 1 : 0 }),
    );
  const shows = [
    ...titled(25, 2_001, 'Radio Hour'),
    ...titled(26, 2_101, 'Podcast'),
    sourceShow({ id: 2_201, description: 'The best radio hour podcast.', popularityScore: 9 }),
    sourceShow({ id: 2_202, title: 'The Radio Hour Experience', popularityScore: 9 }),
  ];
  let catalog: OpenCatalog;
  beforeAll(async () => {
    catalog = await openCatalog(afterAll, { shows, recommendations: [{ feedId: 1, sources: [] }] });
  });

  it('pins at most the top 3 exact titles for 25 shared shows, letting top subject shows rise to place 4', () => {
    const expected = catalog.model.search({
      terms: { all: [['radio'], ['hour']], title: 'radio hour' },
    });
    const found = catalog.searchIds({ query: 'radio hour' });
    expect(found).toHaveLength(27);
    expect(found).toEqual(expected);
    // Top 3 exact titles lead in pos order, then top subject show (title match) at place 4,
    // alternating with top description match at place 5, with remaining 22 exact titles unpinned.
    expect(found.slice(0, 5)).toEqual([2_025, 2_024, 2_023, 2_202, 2_201]);
    expect(new Set(found).size).toBe(27);
    // Duplicate-free paging across offsets and limits.
    for (const limit of [1, 2, 3, 4, 7, 10]) {
      const seen: number[] = [];
      for (let offset = 0; offset <= found.length + 1; offset += limit) {
        expectPage(catalog, { query: 'radio hour', limit, offset }, expected);
        seen.push(...catalog.searchIds({ query: 'radio hour', limit, offset }));
      }
      expect(seen).toEqual(expected);
    }
  });

  it('still pins up to 3 filtered exact titles when filters remove higher-ranked ones', () => {
    const expected = catalog.model.search({
      keeps: ({ show }) => !show.explicit,
      terms: { all: [['radio'], ['hour']], title: 'radio hour' },
    });
    expectPage(
      catalog,
      { query: 'radio hour', excludeExplicit: true, limit: 50, offset: 0 },
      expected,
    );
    expect(expected.slice(0, 4)).toEqual([2_025, 2_024, 2_023, 2_202]);
  });

  it('is generic for 26, so a show that only mentions it has the second place', () => {
    const found = catalog.searchIds({ query: 'podcast' });
    expect(found).toHaveLength(27);
    expect(found.slice(0, 2)).toEqual([2_126, 2_201]);
  });

  it('stays generic when a filter leaves 25 of them', () => {
    const found = catalog.searchIds({ query: 'podcast', excludeExplicit: true });
    expect(found).toHaveLength(26);
    expect(found[1]).toBe(2_201);
  });
});
