/**
 * @fileoverview `podcast_search_shows` through its real handler and the catalog's worker threads:
 * what both surfaces say, how a zero is explained, how pages follow each other, and every failure
 * it declares. What a query matches is in `catalog-queries.test.ts`.
 * @module tests/integration/podcast-search-shows.int.test
 */

import { writeFileSync } from 'node:fs';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { podcastSearchShows } from '@/mcp-server/tools/definitions/podcast-search-shows.tool.js';
import { acquireBuildLock, writeBuildState } from '@/services/catalog/store-files.js';
import { CatalogModel, NEW_YEAR } from '../helpers/catalog-model.js';
import { readSearch } from '../helpers/catalog-text.js';
import { catalogWorkers } from '../helpers/catalog-workers.js';
import { fakeDeadlines } from '../helpers/deadlines.js';
import { HOSTILE_SHOWS, namesRead } from '../helpers/hostile-shows.js';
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

const shows = [...HOSTILE_SHOWS, ...SOURCE_SHOWS];
const model = new CatalogModel({ shows });
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  catalogWorkers.reset();
});

type Input = Parameters<typeof runTool<typeof podcastSearchShows>>[1];
const search = (input: Input) => runTool(podcastSearchShows, input);
const idsOf = (found: { feed_id: number }[]) => found.map((show) => show.feed_id);

it('identifies spelling and spacing changes on both surfaces and preserves the caller’s symbols', async () => {
  fakeDeadlines();
  await serveCatalog({
    shows: ['C++', 'C#', 'ecommerce', 'Spider-Man', 'أحمد', 'Radiolab', 'Radio Lab'].map(
      (title, i) => sourceShow({ id: i + 1, title }),
    ),
  });
  for (const [query, ids, notice] of [
    ['C++', [1], undefined],
    ['C#', [2], undefined],
    ['e-commerce', [3], 'ecommerce'],
    ['spiderman', [4], 'joined spellings'],
    ['احمد', [5], 'keyboard'],
    ['radio lab', [7, 6], 'Radiolab (6)'],
    ['"radio lab"', [7], undefined],
    ['"احمد"', [], 'احمد'],
  ] as const) {
    const result = await search({ query });
    expect(idsOf(result.structured.shows), query).toEqual(ids);
    if (notice) expect(result.structured.notice).toContain(notice);
    expect(readSearch(blocksOf(result))).toEqual(result.structured);
  }
  const miss = await search({ query: 'C++ -C++' });
  expect(miss.structured.no_match?.without_filter).toContainEqual({ filter: '-C++', matches: 1 });
  expect(readSearch(blocksOf(miss))).toEqual(miss.structured);
  const mixed = await search({ query: 'Ｃ＃ -C♯' });
  expect(mixed.structured.no_match).toEqual({
    words: [{ word: 'Ｃ＃', matches: 1 }],
    without_filter: [{ filter: '-C♯', matches: 1 }],
  });
  expect(readSearch(blocksOf(mixed))).toEqual(mixed.structured);
  const excluded = await search({ query: 'spider -spiderman' });
  expect(excluded.structured.total).toBe(0);
  expect(excluded.structured.notice).toContain('joined spellings');
  expect(readSearch(blocksOf(excluded))).toEqual(excluded.structured);
  expect((await search({ query: 'spider -"spiderman"' })).structured.total).toBe(1);
});

it('widens the whole query with filters retained', async () => {
  await serveCatalog({
    shows: [
      sourceShow({ id: 11, title: 'Doctorow', itunesAuthor: 'Cory Doctorow' }),
      sourceShow({ id: 12, title: 'Doctorow' }),
      sourceShow({ id: 13, title: 'Doctorow', language: 'fr' }),
      sourceShow({ id: 14, title: 'Doctorow live' }),
      sourceShow({ id: 15, title: 'Cory Doctorow' }),
    ],
  });
  const input = { query: 'Doctorow -Cory', languages: ['en'] };
  // The real worker reads its own clock. Keep the optional explanation enabled at cold start.
  vi.useFakeTimers({ now: Date.UTC(2099, 0, 1), toFake: ['Date'] });
  fakeDeadlines();
  const result = await search({ ...input, search_in: 'author' });
  const wider = await search({ ...input, search_in: 'all' });
  expect(wider.structured.total).toBe(2);
  expect(result.structured.no_match).toEqual({
    words: [{ word: 'doctorow', matches: 1 }],
    without_filter: expect.arrayContaining([
      { filter: 'search_in', matches: 2 },
      { filter: '-cory', matches: 1 },
    ]),
  });
  expect(result.structured.notice).toContain('2 shows match in any field');
  expect(readSearch(blocksOf(result))).toEqual(result.structured);
});

it('finds the Catalan spellings on both surfaces without splitting unrelated words', async () => {
  fakeDeadlines();
  await serveCatalog({
    shows: [
      sourceShow({ id: 1, title: 'Intel·ligència' }),
      sourceShow({ id: 2, title: 'Que el la Sinapsis' }),
      sourceShow({ id: 3, title: 'Dammi il la' }),
      sourceShow({ id: 4, title: 'Col.legi' }),
    ],
  });
  for (const query of ['ella', 'illa', 'col.legi', 'intel·ligència']) {
    const found = await search({ query });
    expect(idsOf(found.structured.shows)).toEqual(
      query === 'col.legi' ? [4] : query === 'intel·ligència' ? [1] : [],
    );
    expect(readSearch(blocksOf(found))).toEqual(found.structured);
  }
  const result = await search({ query: 'intelligencia OR collegi -ella' });
  expect(idsOf(result.structured.shows).sort()).toEqual([1, 4]);
  expect(readSearch(blocksOf(result))).toEqual(result.structured);
});

it('finds a description written in HTML by its words, and not by its tags', async () => {
  const description = '<p style="color:red">Honey <strong>bees</strong></p>';
  await serveCatalog({ shows: [SHOWS.hiveHour, sourceShow({ id: 7_001, description })] });

  for (const query of ['honey', 'bees', '"honey bees"']) {
    const result = await runTool(podcastSearchShows, { query });
    const { structured } = result;
    const blocks = blocksOf(result);
    expect(structured, query).toMatchObject({
      total: 1,
      shows: [{ feed_id: 7_001, description: 'Honey **bees**' }],
    });
    expect(blocks).toContainEqual({ kind: 'code', language: 'text', text: 'Honey **bees**' });
  }
  for (const query of ['style', 'strong', 'red', 'color', 'p']) {
    const { structured } = await runTool(podcastSearchShows, { query });
    expect(structured, query).toMatchObject({ total: 0, shows: [] });
  }
});

it('takes a language by its name or by either code, for shows that give it in any of them', async () => {
  await serveCatalog({
    shows: [
      SHOWS.languageWord,
      SHOWS.latin,
      sourceShow({ id: 1, language: 'eng' }),
      sourceShow({ id: 2, language: 'en' }),
    ],
  });
  for (const language of ['en', 'English', 'ENGLISH', 'eng']) {
    const { structured } = await runTool(podcastSearchShows, { languages: [language] });
    const found = structured.shows.map((show) => [show.feed_id, show.language]);
    expect(found.toSorted(), language).toEqual([
      [1, 'en'],
      [2, 'en'],
      [390, 'en'],
    ]);
  }
});

it('finds the same shows by any name of a language as by its code, and refuses a name it has no code for', async () => {
  // As feeds write them: the code, another English name, and one the source cut at eight characters.
  await serveCatalog({
    shows: [
      sourceShow({ id: 1, language: 'bn' }),
      sourceShow({ id: 2, language: 'Bengali' }),
      sourceShow({ id: 3, language: 'bn-IN' }),
      sourceShow({ id: 4, language: 'no' }),
      sourceShow({ id: 5, language: 'Norwegia' }),
      sourceShow({ id: 6, language: 'fil' }),
    ],
  });
  for (const [names, found] of [
    [
      ['bn', 'Bengali', 'Bangla', 'ben'],
      [
        [1, 'bn'],
        [2, 'bn'],
        [3, 'bn-in'],
      ],
    ],
    [
      ['no', 'Norwegian', 'norsk'],
      [
        [4, 'no'],
        [5, 'no'],
      ],
    ],
  ] as const) {
    for (const language of names) {
      const result = await search({ languages: [language] });
      const { shows, total } = result.structured;
      expect(total, language).toBe(found.length);
      expect(shows.map((show) => [show.feed_id, show.language]).toSorted()).toEqual(found);
      expect(result.structured).not.toHaveProperty('notice');
      expect(readSearch(blocksOf(result))).toEqual(result.structured);
    }
  }
  const { data } = await failTool(podcastSearchShows, { languages: ['Filipino'] });
  expect(data).toMatchObject({ reason: 'unknown_filter_value', value: 'Filipino' });
});

it('finds a title typed without its apostrophe, and gives it as published', async () => {
  await serveCatalog({
    shows: [
      sourceShow({ id: 1, title: 'It’s Been a Minute', popularityScore: 5 }),
      sourceShow({ id: 2, title: 'Dana O\'Brell | "Needs" a Friend' }),
      sourceShow({ id: 3, title: 'Another Minute', description: 'Its been years.' }),
    ],
  });
  for (const search_in of ['title', 'all'] as const) {
    for (const [query, id, title] of [
      ['Its Been a Minute', 1, 'It’s Been a Minute'],
      ['"its been a minute"', 1, 'It’s Been a Minute'],
      ['Dana OBrell Needs a Friend', 2, 'Dana O\'Brell | "Needs" a Friend'],
    ] as const) {
      const result = await search({ query, search_in });
      const { shows, ...rest } = result.structured;
      expect(
        shows.map((show) => [show.feed_id, show.title]),
        query,
      ).toEqual([[id, title]]);
      expect(rest, query).toEqual({ total: 1, snapshot_date: '2026-12-19' });
      expect(readSearch(blocksOf(result))).toEqual(result.structured);
    }
  }
});

it('takes NOT as a word when a show title holds capital NOT, and says how it was read', async () => {
  const title = 'Do This, NOT That: Sales Tips';
  const marketing = 'Do This, NOT That: Marketing Tips with Jay Schwedelson';
  await serveCatalog({
    shows: [
      sourceShow({ id: 7_003, title }),
      sourceShow({ id: 7_004, title: marketing }),
      SHOWS.hiveHour,
    ],
  });

  const whole = await search({ query: title });
  expect(whole.structured).toMatchObject({ total: 1, shows: [{ feed_id: 7_003 }] });
  expect(whole.structured.notice).toBe(
    'A matching show title contains NOT, so NOT was searched for as a word. To leave a word out, put - before it.',
  );
  expect(readSearch(blocksOf(whole))).toEqual(whole.structured);

  const partial = await search({ query: 'Do This, NOT That Marketing Tips' });
  expect(partial.structured).toMatchObject({ total: 1, shows: [{ feed_id: 7_004 }] });
  expect(partial.structured.notice).toBe(
    'A matching show title contains NOT, so NOT was searched for as a word. To leave a word out, put - before it.',
  );

  // Genuine exclusion with no capital-NOT show title still excludes.
  const excluded = await search({ query: 'beekeeping NOT honey' });
  expect(excluded.structured.notice).toMatch(/^NOT was read as a minus on the term after it\. /);

  // All-caps query keeps NOT as a word and says why.
  const allCaps = await search({ query: 'NBA NOT WNBA' });
  expect(allCaps.structured.notice).toMatch(
    /^NOT was searched for as a word because the query is all capitals\. To leave a word out, put - before it\./,
  );
  expect(readSearch(blocksOf(allCaps))).toEqual(allCaps.structured);
});

it('handles Unicode dash exclusions, exact dashed show titles, and lowercase or notices', async () => {
  await serveCatalog({
    shows: [
      sourceShow({ id: 7_101, title: 'Beekeeping Weekly', description: 'Hives and bees.' }),
      sourceShow({ id: 7_102, title: 'Beekeeping Honey', description: 'Raw honey.' }),
      sourceShow({ id: 7_103, title: 'Foo –Bar', description: 'Dashed title.' }),
      sourceShow({ id: 7_104, title: 'Trick or Treat Radio', description: 'Halloween.' }),
      ...Array.from({ length: 26 }, (_, i) =>
        sourceShow({ id: 7_200 + i, title: 'Knitting or Crochet', description: 'Yarn.' }),
      ),
    ],
  });

  const excluded = await search({ query: 'beekeeping −honey' });
  expect(idsOf(excluded.structured.shows)).toEqual([7_101]);
  expect(excluded.structured.notice).toBe(
    'A dash before a term was read as - to exclude it. To search for the term instead, put a space after the dash or quote it.',
  );
  expect(readSearch(blocksOf(excluded))).toEqual(excluded.structured);

  const dashedTitle = await search({ query: 'Foo –Bar' });
  expect(idsOf(dashedTitle.structured.shows)).toEqual([7_103]);
  expect(dashedTitle.structured.notice).toBe(
    'A show has this title, so the dash was searched as punctuation instead of an exclusion. To leave a word out, put - before it.',
  );
  expect(readSearch(blocksOf(dashedTitle))).toEqual(dashedTitle.structured);

  // Lowercase or emits notice when no exact title matches.
  const looseOr = await search({ query: 'trick or treat' });
  expect(idsOf(looseOr.structured.shows)).toEqual([7_104]);
  expect(looseOr.structured.notice).toBe(
    'Lowercase "or" was searched for as a word; uppercase OR joins alternatives.',
  );

  // Exact show title suppresses ONLY the lowercase-or notice, regardless of sort or >25 generic cutoff.
  const exactOr = await search({ query: 'trick or treat radio', sort: 'newest_episode' });
  expect(idsOf(exactOr.structured.shows)).toEqual([7_104]);
  expect(exactOr.structured.notice).toBeUndefined();

  const genericOr = await search({ query: 'knitting or crochet' });
  expect(genericOr.structured.total).toBe(26);
  expect(genericOr.structured.notice).toBeUndefined();

  // Other rereadings stay when lowercase-or is suppressed.
  const exactOrWithStar = await search({ query: 'trick or treat radio*' });
  expect(exactOrWithStar.structured.notice).toBe(
    'A * is not a wildcard: join the forms of a word with OR, or give each its own minus.',
  );

  // search_in: 'author' does NOT suppress lowercase-or.
  const authorOr = await search({ query: 'trick or treat radio', search_in: 'author' });
  expect(authorOr.structured.notice).toMatch(/^Lowercase "or" was searched for as a word;/);

  // Offset past end on exact lowercase-or title still suppresses ONLY lowercase-or while keeping past-end notice.
  const pastEndOr = await search({ query: 'trick or treat radio', offset: 50 });
  expect(pastEndOr.structured.notice).toMatch(/^Offset 50 is past the last of 1 matching show\./);
  expect(pastEndOr.structured.notice).not.toContain('Lowercase "or"');
});

it('flags the later of two feeds as the copy, and not the one that was listed first', async () => {
  await serveCatalog({
    // Listed in the order of their IDs.
    shows: [1, 2, 3].map((id) => sourceShow({ id, title: `Garden Air ${id}` })),
    lookalikes: [
      { a: 3, b: 1, basis: 'first_stored', confidence: 0.75, label: 'copy' },
      { a: 1, b: 2, basis: 'first_stored', confidence: 0.75, label: 'copy' },
    ],
  });
  const result = await search({ query: 'garden air' });
  const copies = result.structured.shows.map((show) => [show.feed_id, show.copy_of?.feed_id]);
  expect(copies.toSorted()).toEqual([
    [1, undefined],
    [2, 1],
    [3, undefined],
  ]);
  expect(readSearch(blocksOf(result))).toEqual(result.structured);
});

describe('a date the source does not give', () => {
  it('leaves added out, and says so', async () => {
    const undated = {
      'no value': SHOWS.missing,
      'an empty string': SHOWS.textNumbers,
      'a zero': sourceShow({ id: 1, createdOn: 0 }),
      'a moment within a day of the epoch': sourceShow({ id: 2, createdOn: 86_400 }),
      milliseconds: sourceShow({ id: 3, createdOn: NEW_YEAR * 1_000 }),
      'a number no calendar holds': SHOWS.hugeNumbers,
    };
    await serveCatalog({ shows: [...Object.values(undated), SHOWS.hiveHour] });
    const result = await search({});
    const { structured } = result;
    expect(structured.total).toBe(7);
    // 2,000 days before 2026-01-01, and 201 seconds.
    expect(structured.shows[0]).toMatchObject({ feed_id: 201, added: '2020-07-11' });

    const lines = blocksOf(result).flatMap((b) => (b.kind === 'paragraph' ? b.lines : []));
    const addedOf = (id: number) =>
      lines
        .find(({ text }) => text.startsWith(`Feed ID ${id} |`))
        ?.text.split(' | ')
        .at(-1);
    expect(addedOf(201)).toBe('Added 2020-07-11');
    for (const [name, { id }] of Object.entries(undated)) {
      const show = structured.shows.find((one) => one.feed_id === id);
      expect(show, name).toBeDefined();
      expect(show, name).not.toHaveProperty('added');
      expect(addedOf(id), name).toBe('Added not given');
    }
  });

  it('is no six-digit year when an episode is dated in milliseconds', async () => {
    const milliseconds = NEW_YEAR * 1_000;
    await serveCatalog({
      shows: [
        sourceShow({ id: 1, newestItemPubdate: milliseconds, oldestItemPubdate: milliseconds }),
      ],
    });
    const { structured, text } = await search({});
    expect(structured.shows).toHaveLength(1);
    expect(structured.shows[0]).not.toHaveProperty('newest_episode');
    expect(structured.shows[0]).not.toHaveProperty('oldest_episode');
    expect(text).toContain('newest not given, oldest not given');
  });
});

describe('a start date past the snapshot', () => {
  /** The store's snapshot is of 2026-12-19. One show claims an episode from the year after. */
  const shows = [
    sourceShow({ id: 1 }),
    sourceShow({ id: 2, newestItemPubdate: NEW_YEAR + 400 * 86_400 }),
  ];
  const late = /later than the catalog snapshot of 2026-12-19.*podcast_list_episodes/;

  it('is said, so that the shows dated in the future do not pass for all there are', async () => {
    await serveCatalog({ shows });
    const { structured } = await search({ published_since: '2026-12-20' });
    expect(idsOf(structured.shows)).toEqual([2]);
    expect(structured.notice).toMatch(late);
    expect(structured.notice).toMatch(/^published_since is /);
    const both = await search({ added_since: '2027', published_since: '2026-12-20' });
    expect(both.structured.total).toBe(0);
    expect(both.structured.notice).toMatch(/^published_since and added_since are /);
  });

  it('is not one on the day of the snapshot', async () => {
    await serveCatalog({ shows });
    const { structured } = await search({ published_since: '2026-12-19' });
    expect(idsOf(structured.shows)).toEqual([2]);
    expect(structured.notice).not.toMatch(late);
    expect((await search({ added_since: '2026-12-19' })).structured.notice).not.toMatch(late);
  });
});

it('says as of when a show’s dates and count hold, or that nobody knows', async () => {
  const day = 86_400;
  await serveCatalog({
    shows: [
      sourceShow({
        id: 1,
        episodeCount: 311,
        newestItemPubdate: NEW_YEAR + 95 * day,
        oldestItemPubdate: NEW_YEAR - 843 * day,
        lastUpdate: NEW_YEAR + 105 * day,
      }),
      sourceShow({ id: 2, episodeCount: 311, lastUpdate: 0 }),
      // From before the show was listed, so not when its episodes were stored.
      sourceShow({ id: 3, episodeCount: 311, createdOn: NEW_YEAR, lastUpdate: NEW_YEAR - day }),
    ],
  });
  const result = await search({});
  const { shows } = result.structured;
  expect(shows.map((show) => [show.feed_id, show.episodes_as_of])).toEqual([
    [1, '2026-04-16'],
    [3, undefined],
    [2, undefined],
  ]);
  for (const show of shows.slice(1)) expect(show).not.toHaveProperty('episodes_as_of');
  const lines = result.text.split(' | ').filter((part) => part.startsWith('311 episodes'));
  expect(lines).toEqual([
    '311 episodes, newest 2026-04-06, oldest 2023-09-11, as of 2026-04-16',
    '311 episodes, newest 2026-01-01, oldest 2023-04-07, as of not given',
    '311 episodes, newest 2026-01-01, oldest 2023-04-07, as of not given',
  ]);
  expect(readSearch(blocksOf(result))).toEqual(result.structured);
});

describe('published_since, which compares dates that can be months old,', () => {
  const day = 86_400;
  const old = NEW_YEAR + 10 * day;
  const recent = NEW_YEAR + 200 * day;
  /** What a search that may leave out shows says of it, and what it says of those it did leave out. */
  const CAN_LEAVE_OUT =
    'published_since can leave out shows that still publish, as newest_episode can be months old. To check one, find it without published_since and send its feed_id to podcast_list_episodes with limit 1.';
  const CHECK_IT =
    'newest_episode can be months old, so podcast_list_episodes with limit 1 and the feed_id shows whether it still publishes.';
  const CHECK_THEM =
    'newest_episode can be months old, so podcast_list_episodes with limit 1 and their feed_id values shows which still publish.';

  serveTogether({
    shows: [
      sourceShow({ id: 1, title: 'Hive Weekly', newestItemPubdate: old }),
      sourceShow({ id: 2, title: 'Hive Hourly', newestItemPubdate: old, language: 'de' }),
      sourceShow({
        id: 3,
        title: 'Hive Yearly',
        description: 'Not weekly.',
        newestItemPubdate: recent,
      }),
      sourceShow({
        id: 4,
        title: 'Hive Daily',
        description: 'Not weekly.',
        newestItemPubdate: recent,
      }),
    ],
  });
  const since = '2026-06-01';
  const noticeOf = async (input: Input, total: number) => {
    const result = await search(input);
    expect(result.structured.total).toBe(total);
    expect(readSearch(blocksOf(result))).toEqual(result.structured);
    return result.structured.notice;
  };

  it('says that shows can be missing, on the first page alone', async () => {
    expect(await noticeOf({ published_since: since }, 2)).toBe(CAN_LEAVE_OUT);
    expect(await noticeOf({ published_since: since, limit: 1 }, 2)).toBe(CAN_LEAVE_OUT);
    expect(await noticeOf({ published_since: since, limit: 1, offset: 1 }, 2)).toBeUndefined();
    expect(await noticeOf({ published_since: since, offset: 2 }, 2)).toBe(
      'Offset 2 is past the last of 2 matching shows. The last page starts at offset 0.',
    );
  });

  it('says so beside added_since and after a query was reread', async () => {
    expect(await noticeOf({ published_since: since, added_since: '2020' }, 2)).toBe(CAN_LEAVE_OUT);
    const reread = await noticeOf({ query: '"hive daily', published_since: since }, 1);
    expect(reread).toMatch(/^.*unclosed quote.* published_since can leave out/i);
    expect(reread?.endsWith(CAN_LEAVE_OUT)).toBe(true);
  });

  it('says nothing where it was not sent, a search ordered by that date included', async () => {
    expect(await noticeOf({}, 4)).toBeUndefined();
    expect(await noticeOf({ sort: 'newest_episode' }, 4)).toBeUndefined();
    expect(await noticeOf({ added_since: '2020' }, 4)).toBeUndefined();
  });

  it('says how to check the shows it left out, when leaving it out finds the most', async () => {
    expect(await noticeOf({ query: '"hive weekly"', published_since: since }, 0)).toBe(
      `No show matches. 1 show matches without published_since: search again without it. ${CHECK_IT}`,
    );
    expect(await noticeOf({ query: 'hourly OR "hive weekly"', published_since: since }, 0)).toBe(
      `No show matches. 2 shows match without published_since: search again without it. ${CHECK_THEM}`,
    );
  });

  it('says that shows can be missing when another change finds the most', async () => {
    expect(await noticeOf({ languages: ['de'], published_since: since }, 0)).toBe(
      `No show matches. 2 shows match without languages: search again without it. ${CAN_LEAVE_OUT}`,
    );
    const inTitles: Input = { query: 'weekly', search_in: 'title', published_since: since };
    expect(await noticeOf(inTitles, 0)).toBe(
      `No show matches in its title alone. 2 shows match in any field: search again with search_in "all". ${CAN_LEAVE_OUT}`,
    );
  });

  it('is not blamed for a zero that is there without it too', async () => {
    for (const query of ['hive nosuchword', 'hourly yearly']) {
      const notice = await noticeOf({ query, published_since: since }, 0);
      expect(notice, query).toBe(await noticeOf({ query }, 0));
      expect(notice, query).not.toMatch(/months old/);
    }
    const empty: Input = { query: 'hourly', languages: ['en'], published_since: since };
    expect(await noticeOf(empty, 0)).toBe(
      'No show matches, and leaving out any one filter finds none either. Search again with fewer filters.',
    );
    // On a later page, the first one has said it.
    expect(await noticeOf({ query: '"hive weekly"', published_since: since, offset: 5 }, 0)).toBe(
      'No show matches. 1 show matches without published_since: search again without it.',
    );
  });

  it('says that shows can be missing when the counts took too long', async () => {
    vi.useFakeTimers({ now: 0, toFake: ['Date'] });
    const { structured } = await search({ query: '"hive weekly"', published_since: since });
    expect(structured).not.toHaveProperty('no_match');
    expect(structured.notice).toBe(
      `No show matches. Leave out a word or a filter and search again. ${CAN_LEAVE_OUT}`,
    );
    const { structured: other } = await search({ query: '"hive weekly"', languages: ['de'] });
    expect(other.notice).toBe('No show matches. Leave out a word or a filter and search again.');
  });

  it('adds nothing to the notice of a date past the snapshot', async () => {
    const late = (field: string) =>
      `${field} is later than the catalog snapshot of 2026-12-19, which holds nothing newer. Use a date up to then; for what shows have published since, call podcast_list_episodes, which reads their feeds live.`;
    expect(await noticeOf({ published_since: '2026-12-20' }, 0)).toBe(
      `${late('published_since')} No show matches. 4 shows match without published_since: search again without it.`,
    );
    expect(await noticeOf({ published_since: since, added_since: '2026-12-20' }, 0)).toBe(
      `${late('added_since')} No show matches. 2 shows match without added_since: search again without it.`,
    );
  });
});

it('without a catalog, says how to build one', async () => {
  serveDirectory(temporaryDirectory());
  const { code, data } = await failTool(podcastSearchShows, { query: 'hive' });
  expect(code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  expect(data.reason).toBe('catalog_not_ready');
  expect(data).not.toHaveProperty('retryable');
  expect(data.recovery.hint).toMatch(/\bmirror init\b.*podcast_list_reference\b.*\bcoverage\b/);
});

describe('without a catalog, when a build', () => {
  const state = { started_at: '2026-12-22T05:00:00.000Z', step: 'loading' } as const;

  it('is running, says to wait for it and not to start another', async () => {
    const dataDir = temporaryDirectory();
    const lock = acquireBuildLock(dataDir);
    try {
      writeBuildState(dataDir, state);
      serveDirectory(dataDir);
      const { data, message } = await failTool(podcastSearchShows, { query: 'hive' });
      expect(data).toMatchObject({ reason: 'catalog_not_ready', retryable: true });
      expect(data.recovery.hint).toMatch(/^Do not start another build\..*again in a few minutes/);
      expect(data.recovery.hint).not.toContain('mirror init');
      expect(message).toMatch(/still being built.*2026-12-22T05:00:00.000Z.*"loading"/);
    } finally {
      lock?.release();
    }
  });

  it('stopped before its end, says where and how to start it again', async () => {
    const dataDir = temporaryDirectory();
    acquireBuildLock(dataDir)?.release();
    writeBuildState(dataDir, { ...state, error: 'The disk is full.' });
    serveDirectory(dataDir);
    const { data, message } = await failTool(podcastSearchShows, { query: 'hive' });
    expect(data.reason).toBe('catalog_not_ready');
    expect(data).not.toHaveProperty('retryable');
    expect(data.recovery.hint).toContain('mirror init');
    expect(message).toMatch(/last build stopped at the step "loading"/);
  });
});

it('with a damaged catalog, says how to check it', async () => {
  const dataDir = temporaryDirectory();
  const { path } = await installStore(dataDir);
  writeFileSync(path, 'x'.repeat(10_000));
  serveDirectory(dataDir);
  const { code, data, message } = await failTool(podcastSearchShows, { query: 'hive' });
  expect(code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  expect(data.reason).toBe('catalog_not_ready');
  expect(data.recovery.hint).toMatch(/\bmirror verify\b.*\bdocker exec\b/);
  expect(message).toMatch(/cannot be read/);
});

it('publishes whole numbers as plain integers, without the range of a double', () => {
  expect(numbersIn(podcastSearchShows.output)).toEqual({
    'no_match.without_filter.matches': { type: 'integer' },
    'no_match.words.matches': { type: 'integer' },
    'shows.apple_id': { type: 'integer' },
    'shows.copy_of.confidence': { type: 'number' },
    'shows.copy_of.feed_id': { type: 'integer' },
    'shows.episode_count': { type: 'integer' },
    'shows.newest_duration_s': { type: 'integer' },
    'shows.feed_id': { type: 'integer' },
    'shows.popularity': { type: 'integer' },
    'shows.recommended_by': { type: 'integer' },
    next_offset: { type: 'integer' },
    total: { type: 'integer' },
  });
});

describe('over the made-up shows', () => {
  serveTogether({ shows });

  describe('both surfaces', () => {
    it('carry every field of every show, whatever a publisher wrote in it', async () => {
      const result = await search({ limit: 750 });
      const { structured } = result;
      expect(structured.total).toBe(207);
      expect(structured.shows).toHaveLength(207);
      expect(readSearch(blocksOf(result))).toEqual(structured);

      const optional = ['title', 'author', 'description', 'website', 'image_url', 'podcast_guid'];
      optional.push('apple_id', 'apple_url', 'language', 'newest_episode', 'oldest_episode');
      optional.push('episodes_as_of');
      for (const field of [...optional, 'added', 'copy_of']) {
        const having = structured.shows.filter((show) => field in show).length;
        expect(having, field).toBeGreaterThan(0);
        expect(having, field).toBeLessThan(207);
      }
    });

    it('carry hostile text as it was published, and names with their references read', async () => {
      const result = await search({ limit: 750 });
      const { structured } = result;
      expect(readSearch(blocksOf(result))).toEqual(structured);
      for (const source of HOSTILE_SHOWS) {
        const show = structured.shows.find((one) => one.feed_id === source.id);
        expect(show, source.title ?? '').toMatchObject({
          ...namesRead(source),
          website: source.link,
          feed_url: source.url,
          image_url: source.imageUrl,
          podcast_guid: source.podcastGuid,
        });
      }
      expect(structured.shows.find((show) => show.feed_id === 7_004)?.description).toBe(
        '``````text\ninside\n``````\n`````````',
      );
    });

    it('carry the next offset, a zero with its counts, and a notice', async () => {
      for (const input of [
        { limit: 2, offset: 3 },
        { query: 'hive nosuchword -"meadow studio"', categories: ['arts'], search_in: 'title' },
        { categories: ['Food'], languages: ['hi'] },
        { query: 'hive OR', offset: 5_000 },
      ] as const) {
        const result = await search({ ...input } as Input);
        expect(readSearch(blocksOf(result)), JSON.stringify(input)).toEqual(result.structured);
      }
    });
  });

  describe('a search that finds nothing', () => {
    const zero = async (input: Input) => {
      const { structured } = await search(input);
      expect(structured).toMatchObject({ shows: [], total: 0, snapshot_date: '2026-12-19' });
      expect(structured).not.toHaveProperty('next_offset');
      return { ...structured, notice: structured.notice ?? '' };
    };

    it('names the wider search_in when that finds the most', async () => {
      const { no_match, notice } = await zero({ query: 'beekeeping', search_in: 'title' });
      expect(no_match).toEqual({
        words: [{ word: 'beekeeping', matches: 0 }],
        without_filter: [{ filter: 'search_in', matches: 1 }],
      });
      expect(notice).toMatch(/\btitle alone\b.*\b1 show matches\b.*search_in "all"/);
    });

    it('names the word that no show has', async () => {
      const { no_match, notice } = await zero({ query: 'hive nosuchword' });
      expect(no_match?.words).toEqual([
        { word: 'hive', matches: expect.any(Number) },
        { word: 'nosuchword', matches: 0 },
      ]);
      expect(notice).toMatch(
        /none has "nosuchword" in its title, author or description\b.*without it/,
      );
      expect(notice).not.toContain('"hive"');
    });

    it('names several such words, and the one field that was searched', async () => {
      const { notice } = await zero({ query: 'nosuchword "none such"', search_in: 'author' });
      expect(notice).toMatch(/none has "nosuchword" and "none such" in its author\b.*without them/);
    });

    it('does not blame a word whose alternative is there', async () => {
      const { notice } = await zero({ query: 'hive OR nosuchword thirdword' });
      expect(notice).toContain('"thirdword"');
      expect(notice).not.toContain('"nosuchword"');
    });

    it('names the filter whose removal brings back the most', async () => {
      const { no_match, notice } = await zero({
        query: 'beekeeping',
        languages: ['fr'],
        categories: ['Technology'],
      });
      // The one such show is in English, and filed under Science and Nature.
      expect(no_match?.without_filter.map(({ matches }) => matches)).toEqual([0, 0]);
      expect(notice).toMatch(/leaving out any one filter finds none/);

      // Shows 393 and 394 have a studio, and are filed under Food.
      const some = await zero({ query: 'studio -meadow', categories: ['food'], languages: ['hi'] });
      expect(some.no_match?.without_filter).toEqual([
        { filter: '-meadow', matches: 0 },
        { filter: 'categories', matches: 0 },
        { filter: 'languages', matches: 2 },
      ]);
      expect(some.notice).toMatch(/\b2 shows match without languages\b/);

      // A word that was excluded counts as a filter.
      const excluded = await zero({ query: 'beekeeping -interviews' });
      expect(excluded.notice).toMatch(/\b1 show matches without -interviews\b/);

      // One show in Hindi, and far more about food.
      const food = model.search({ keeps: ({ show }) => show.categories.includes('Food') }).length;
      expect(food).toBeGreaterThan(5);
      const more = await zero({ categories: ['food'], languages: ['hi'] });
      expect(more.no_match).toEqual({
        words: [],
        without_filter: [
          { filter: 'categories', matches: 1 },
          { filter: 'languages', matches: food },
        ],
      });
      expect(more.notice).toMatch(new RegExp(`\\b${food} shows match without languages\\b`));
    });

    it('says when every word is there, but in no one show', async () => {
      const { no_match, notice } = await zero({ query: 'beekeeping clover' });
      expect(no_match?.words.every(({ matches }) => matches > 0)).toBe(true);
      expect(notice).toMatch(/no show has all of them\b.*fewer words\b.*\bOR\b/);
    });

    it('still advises when the counts would have taken too long', async () => {
      vi.useFakeTimers({ now: 0, toFake: ['Date'] });
      const { no_match, notice } = await zero({ query: 'hive nosuchword', languages: ['hi'] });
      expect(no_match).toBeUndefined();
      expect(notice).toMatch(/^No show matches\. .*word or a filter/);
    });
  });

  describe('a page', () => {
    it('leads to the next until every show came once, in order', async () => {
      const expected = model.search({ sort: 'newest_episode' });
      const found: number[] = [];
      let offset: number | undefined = 0;
      let pages = 0;
      while (offset !== undefined) {
        const { structured }: Awaited<ReturnType<typeof search>> = await search({
          sort: 'newest_episode',
          limit: 60,
          offset,
        });
        expect(structured.total).toBe(207);
        expect(structured.notice).toBeUndefined();
        found.push(...idsOf(structured.shows));
        offset = structured.next_offset;
        if (offset !== undefined) expect(offset).toBe(found.length);
        pages++;
      }
      expect(pages).toBe(4);
      expect(found).toEqual(expected);
    });

    it('that ends with the last show has no next one', async () => {
      const { structured } = await search({ limit: 7, offset: 200 });
      expect(structured.shows).toHaveLength(7);
      expect(structured).not.toHaveProperty('next_offset');
      expect((await search({ limit: 6, offset: 200 })).structured.next_offset).toBe(206);
    });

    it.each([
      [207, 25, 200],
      [5_000, 100, 200],
      [207, 207, 0],
      [300, 69, 138],
    ])(
      'from offset %i, past the end, names the last of pages of %i',
      async (offset, limit, last) => {
        const { structured } = await search({ limit, offset });
        expect(structured).toMatchObject({ shows: [], total: 207 });
        expect(structured).not.toHaveProperty('next_offset');
        expect(structured).not.toHaveProperty('no_match');
        expect(structured.notice).toMatch(
          new RegExp(
            `Offset ${offset} is past\\b.*\\b207 matching shows\\b.*\\boffset ${last}\\.$`,
          ),
        );
      },
    );
  });

  describe('an input', () => {
    it('left blank counts as left out', async () => {
      const { structured } = await search({
        query: ' \t ',
        categories: ['', ' '],
        exclude_categories: [],
        languages: ['  '],
        published_since: '',
        added_since: ' ',
        limit: 750,
      });
      expect(structured.total).toBe(207);
      expect(structured).not.toHaveProperty('notice');
      expect(idsOf(structured.shows)).toEqual(model.search({}));
    });

    it('beside blank ones still counts', async () => {
      const { structured } = await search({ categories: ['', 'Nature'], languages: [''] });
      expect(idsOf(structured.shows).toSorted((a, b) => a - b)).toEqual([201, 393]);
    });

    it('that is a date takes a day, a month or a year as its first moment', async () => {
      for (const [published_since, start] of [
        ['2026', NEW_YEAR],
        ['2026-02', NEW_YEAR + 31 * 86_400],
        [' 2026-01-09 ', NEW_YEAR + 8 * 86_400],
      ] as const) {
        const { structured } = await search({ published_since, limit: 750 });
        const expected = model.search({ keeps: ({ newest }) => newest >= start });
        expect(expected.length).toBeGreaterThan(5);
        expect(idsOf(structured.shows), published_since).toEqual(expected);
      }
      // Feeds were listed 2,000 days before 2026 and their ID in seconds: 401 at 00:06:41.
      const since = await search({ added_since: '2020-07-11T00:06:41Z', limit: 750 });
      expect(idsOf(since.structured.shows)).toEqual(
        model.search({ keeps: ({ added }) => added >= NEW_YEAR - 2_000 * 86_400 + 401 }),
      );
    });

    it('that is a query read other than as written is explained', async () => {
      for (const [query, says] of [
        ['hive OR', /\bOR\b.*ignored/],
        ['hive AND hour', /\bAND\b.*space/],
        ['"hive hour', /unclosed quote/i],
        ['hive*', /^A \* is not a wildcard/],
      ] as const) {
        const { structured } = await search({ query });
        expect(structured.total, query).toBeGreaterThan(0);
        expect(structured.notice, query).toMatch(says);
      }
      expect((await search({ query: '"hive hour"' })).structured).not.toHaveProperty('notice');
    });
  });

  describe('a failure', () => {
    const fail = (input: Input) => failTool(podcastSearchShows, input);

    it('has one of the reasons tested here', () => {
      expect(reasonsOf(podcastSearchShows)).toEqual([
        'catalog_not_ready',
        'invalid_date',
        'invalid_length',
        'invalid_query',
        'search_timed_out',
        'unknown_filter_value',
      ]);
    });

    it('after ten seconds is worth another try', async () => {
      const deadlines = fakeDeadlines();
      catalogWorkers.hold('request');
      const failing = fail({ query: 'hive' });
      await catalogWorkers.held();
      expect(deadlines.map(({ ms }) => ms)).toEqual([10_000]);
      deadlines[0]?.pass();
      const { code, data } = await failing;
      expect(code).toBe(JsonRpcErrorCode.Timeout);
      expect(data).toMatchObject({ reason: 'search_timed_out', retryable: true });
      expect(data.recovery.hint).toMatch(/again\b.*less common words\b.*smaller offset/);
    });

    it.each([
      ['no letter or digit', '... "!"', /no letter or digit/],
      ['only an operator', 'OR', /only operators\b.*"OR"/],
      ['33 terms', Array.from({ length: 33 }, (_, i) => `w${i}`).join(' '), /\b33\b.*\b32\b/],
      ['1,001 characters', 'x'.repeat(1_001), /\b1,001\b.*\b1,000\b/],
    ])('for a query with %s says what is wrong with it', async (_name, query, says) => {
      const { code, data, message } = await fail({ query });
      expect(code).toBe(JsonRpcErrorCode.ValidationError);
      expect(data.reason).toBe('invalid_query');
      expect(data).not.toHaveProperty('retryable');
      expect(message).toMatch(says);
      expect(data.recovery.hint).toMatch(/\b32\b.*\bOR\b.*-word/);
    });

    it.each([
      ['published_since', '2026-02-30'],
      ['published_since', 'last *week*'],
      ['added_since', '01/02/2026'],
      ['added_since', '2026-13'],
    ] as const)('for %s "%s" names the input and the value', async (field, value) => {
      const { code, data, message } = await fail({ [field]: value });
      expect(code).toBe(JsonRpcErrorCode.ValidationError);
      expect(data).toMatchObject({ reason: 'invalid_date', field, value });
      expect(data).not.toHaveProperty('retryable');
      expect(message).toContain(field);
      expect(message).toContain(`"${value}"`);
      expect(data.recovery.hint).toMatch(/YYYY-MM-DD, YYYY-MM or YYYY/);
    });

    it.each([
      ['categories', 'Beekeeping'],
      ['exclude_categories', 'Nature & Hives'],
      ['languages', 'tlh'],
    ] as const)('for %s "%s" says where the values are', async (field, value) => {
      const { code, data, message } = await fail({ [field]: [value] });
      expect(code).toBe(JsonRpcErrorCode.ValidationError);
      expect(data).toMatchObject({ reason: 'unknown_filter_value', field, value });
      expect(data).not.toHaveProperty('retryable');
      expect(message).toContain(field);
      expect(message).toContain(`"${value}"`);
      expect(data.recovery.hint).toContain('podcast_list_reference');
    });
  });

  it('tells nobody who owns a feed, in a result, a failure or the log', async () => {
    const results = [
      await search({ limit: 750 }),
      await search({ query: 'hive nosuchword', categories: ['arts'] }),
      await failTool(podcastSearchShows, { languages: ['tlh'] }),
    ];
    expect(results[0]?.logged.length).toBeGreaterThan(0);
    const said = JSON.stringify(results);
    expect(said).not.toContain(OWNER_MARK);
    expect(said).not.toContain(OWNER_DOMAIN_MARK);
  });
});
