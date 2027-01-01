/**
 * @fileoverview The store a build writes from the made-up source: what every row, key, tag and
 * count becomes, in which order, and which source values never arrive.
 * @module tests/services/catalog/build/load.test
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadStore, readLookalikes, readRecommendations } from '@/services/catalog/build/load.js';
import { titleHash } from '@/services/catalog/schema.js';
import { openSqlite, type SqliteDatabase } from '@/services/catalog/sqlite.js';
import { foldKey } from '@/services/text/normalize.js';
import { parseQuery, toFts5 } from '@/services/text/query-parser.js';
import { buildStore } from '../../../helpers/small-store.js';
import {
  LOOKALIKES,
  lookalikesCsv,
  OWNER_DOMAIN_MARK,
  OWNER_MARK,
  SHOWS,
  SOURCE_SHOWS,
  type SourceShow,
  sourceShow,
  UNKNOWN_FEEDS,
  writeSourceDatabase,
} from '../../../helpers/source-catalog.js';
import { temporaryDirectory } from '../../../helpers/temporary-directory.js';

/** How many authors recommend each show that anyone recommends, counted by hand from the source. */
const RECOMMENDED_BY = new Map([
  [501, 4],
  [201, 2],
  [508, 1],
  [601, 1],
  [602, 1],
]);

interface StoredShow {
  added: number | null;
  apple_id: number | null;
  as_of: number | null;
  author: string | null;
  categories: string | null;
  description: string | null;
  episodes: number;
  explicit: number;
  feed_id: number;
  feed_url: string;
  guid: string | Uint8Array | null;
  image_url: string | null;
  language: string | null;
  newest: number | null;
  oldest: number | null;
  original_url: string | null;
  popularity: number;
  pos: number;
  recommended_by: number;
  title: string | null;
  title_hash: number | null;
  website: string | null;
}

const directory = temporaryDirectory(afterAll);
const storePath = join(directory, 'store.sqlite');
let built: Awaited<ReturnType<typeof buildStore>>;
let db: SqliteDatabase;
let byFeed: Map<number, StoredShow>;

beforeAll(async () => {
  built = await buildStore(storePath);
  db = openSqlite(storePath, { readonly: true });
  const shows = db
    .prepare('SELECT * FROM show JOIN facts USING (pos) ORDER BY pos')
    .all<StoredShow>();
  byFeed = new Map(shows.map((show) => [show.feed_id, show]));
});
afterAll(() => db.close());

function stored({ id }: SourceShow): StoredShow {
  const show = byFeed.get(id);
  if (!show) throw new Error(`Show ${id} is not in the store.`);
  return show;
}

/** A whole number a source column holds, else 0. */
function wholeNumber(value: unknown): number {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof number === 'number' && Number.isSafeInteger(number) && number > 0 ? number : 0;
}

/** The same for a date: moments of the first day of 1970, and past the year 9999, are none. */
function dateOf(value: unknown): number {
  const seconds = wholeNumber(value);
  return seconds > 86_400 && seconds < 253_402_300_800 ? seconds : 0;
}

/** Popularity as the order sees it, authors who recommend the show, and its newest episode. */
const rankOf = (show: SourceShow) =>
  [
    Math.min(wholeNumber(show.popularityScore), 9),
    RECOMMENDED_BY.get(show.id) ?? 0,
    dateOf(show.newestItemPubdate),
  ] as const;

function compareRank(left: SourceShow, right: SourceShow): number {
  const [a, b] = [rankOf(left), rankOf(right)];
  return b[0] - a[0] || b[1] - a[1] || b[2] - a[2] || left.id - right.id;
}

describe('the default order', () => {
  it('holds every source row once, by popularity, recommendations, newest episode and feed ID', () => {
    expect(built).toMatchObject({ shows: 200, sourceRows: 200 });
    expect([...byFeed.values()].map(({ pos }) => pos)).toEqual(
      Array.from({ length: 200 }, (_, i) => i + 1),
    );
    expect([...byFeed.keys()]).toEqual([...SOURCE_SHOWS].sort(compareRank).map(({ id }) => id));
  });

  it('counts popularity as 9 at most, so one show with 29 does not lead', () => {
    const names = [
      SHOWS.topNewest,
      SHOWS.mostPopular,
      SHOWS.topOlder,
      SHOWS.hiveHourWeekly,
      SHOWS.hiveHour,
    ];
    expect(names.map((show) => stored(show).pos)).toEqual([1, 2, 3, 4, 5]);
    expect(stored(SHOWS.mostPopular).popularity).toBe(29);
  });

  it('puts the lower feed ID first when all else is equal', () => {
    expect(stored(SHOWS.tiedLater).pos).toBe(stored(SHOWS.tiedEarlier).pos + 1);
  });
});

describe('a show', () => {
  it('keeps its text and links as the publisher wrote them', () => {
    expect(stored(SHOWS.latin)).toMatchObject({
      title: 'Café Crème & Croissants',
      author: 'Atelier Brûlée',
      description: 'Des recettes à goûter près de la ruche.',
      website: 'https://shows.example.com/101',
      feed_url: 'https://feeds.example.com/101/feed.xml',
      image_url: 'https://images.example.com/101.jpg',
      apple_id: 1_500_000_101,
      language: 'fr-fr',
      categories: 'Arts|Food',
      episodes: 21,
      popularity: 6,
      explicit: 0,
      newest: 1_767_231_660,
      oldest: 1_680_825_600,
      added: 1_594_425_701,
      as_of: 1_777_593_701,
    });
    for (const show of [
      SHOWS.hindi,
      SHOWS.cyrillic,
      SHOWS.greek,
      SHOWS.arabic,
      SHOWS.thai,
      SHOWS.japanese,
    ]) {
      expect(stored(show)).toMatchObject({
        title: show.title,
        author: show.itunesAuthor,
        description: show.description,
      });
    }
  });

  it('loses the space around its text', () => {
    expect(stored(SHOWS.padded)).toMatchObject({ title: 'Padded Hive', author: 'Padded Studio' });
  });

  it('has its title and author on one line, and no control character in an address', () => {
    expect(stored(SHOWS.hiveHourSpaced).title).toBe('hive hour');
    expect(stored(SHOWS.brokenLines)).toMatchObject({
      title: 'Three Lines Of Hive',
      author: 'Tab Studio',
      description: 'First line.\n\nSecond line.',
      website: 'https://shows.example.com/346',
      image_url: 'https://images.example.com/346.jpg',
    });
  });

  it.each(['blank', 'whitespace', 'missing'] as const)(
    'has NULL where the source is %s',
    (name) => {
      const show = stored(SHOWS[name]);
      expect(show).toMatchObject({
        title: null,
        author: null,
        description: null,
        website: null,
        original_url: null,
        image_url: null,
        guid: null,
        language: null,
        title_hash: null,
      });
      expect(show.feed_url).toBe(SHOWS[name].url);
    },
  );

  it('names the original address only when it is another one', () => {
    expect(stored(SHOWS.latin).original_url).toBeNull();
    expect(stored(SHOWS.urlMoved).original_url).toBe('http://old.example.com/moved.xml');
  });

  it('has a title hash its spellings share, and none when nothing in the title can match', () => {
    const { hiveHour, hiveHourAccented, hiveHourLoud, hiveHourSpaced, hiveHourWeekly } = SHOWS;
    for (const show of [hiveHour, hiveHourLoud, hiveHourAccented, hiveHourSpaced]) {
      expect(stored(show).title_hash).toBe(936_100_489_872);
    }
    expect(stored(hiveHourWeekly).title_hash).not.toBe(936_100_489_872);
    expect(stored(SHOWS.punctuation)).toMatchObject({ title: '!!! ???', title_hash: null });
  });

  it('is kept when its feed is dead, with no newest episode', () => {
    expect(stored(SHOWS.deadFirst)).toMatchObject({ newest: null, episodes: 0 });
    expect(stored(SHOWS.deadPopular).popularity).toBe(6);
  });

  it('stores a UUID as bytes in any spelling, and other GUIDs as text', () => {
    const bytes = [15, 30, 45, 60, 75, 90, 89, 120, 134, 149, 0, 0, 0, 171, 205, 239];
    for (const show of [SHOWS.guidUpperCase, SHOWS.guidUrn, SHOWS.guidBare]) {
      expect([...(stored(show).guid as Uint8Array)]).toEqual(bytes);
    }
    expect(stored(SHOWS.guidText).guid).toBe('hive-text-guid');
    expect(stored(SHOWS.guidUrl).guid).toBe('https://feeds.example.com/325');
    expect(stored(SHOWS.guidBlank).guid).toBeNull();
  });
});

describe('a number the source does not hold as one', () => {
  const unknown = {
    added: null,
    apple_id: null,
    as_of: null,
    episodes: 0,
    explicit: 0,
    newest: null,
    oldest: null,
    popularity: 0,
  };

  it.each(['textNumbers', 'negativeNumbers', 'missing'] as const)('is unknown: %s', (name) => {
    expect(stored(SHOWS[name])).toMatchObject(unknown);
  });

  it('is unknown when JavaScript could not hold it exactly', () => {
    expect(stored(SHOWS.hugeNumbers)).toMatchObject({
      episodes: 0,
      newest: null,
      oldest: null,
      added: null,
      as_of: null,
    });
  });

  it('is unknown when it is a fraction', () => {
    expect(stored(SHOWS.fractions)).toMatchObject({ episodes: 0, newest: null, as_of: null });
  });

  it('is no date within a day of the epoch', () => {
    expect(stored(SHOWS.epochDates)).toMatchObject({ newest: null, oldest: null, as_of: null });
    expect(stored(SHOWS.epochNextDay)).toMatchObject({ newest: 86_401, oldest: 86_401 });
    expect(stored(SHOWS.blank)).toMatchObject({ newest: null, oldest: null, as_of: null });
  });

  it('is no moment the episodes were stored when Podcast Index had yet to list the show', async () => {
    const listed = 1_596_752_679;
    const path = join(directory, 'imported.sqlite');
    const shows = [
      { createdOn: listed, lastUpdate: 1_442_206_800, as_of: null },
      { createdOn: listed, lastUpdate: 1_490_115, as_of: null },
      { createdOn: listed, lastUpdate: listed - 1, as_of: null },
      { createdOn: listed, lastUpdate: listed, as_of: listed },
      { createdOn: listed, lastUpdate: listed + 1, as_of: listed + 1 },
      { createdOn: 0, lastUpdate: 1_442_206_800, as_of: 1_442_206_800 },
      { createdOn: 0, lastUpdate: 86_401, as_of: 86_401 },
      { createdOn: 0, lastUpdate: 86_400, as_of: null },
      { createdOn: 0, lastUpdate: 0, as_of: null },
    ];
    await buildStore(path, {
      shows: shows.map(({ createdOn, lastUpdate }, i) =>
        sourceShow({ id: i + 1, createdOn, lastUpdate }),
      ),
    });
    const store = openSqlite(path, { readonly: true });
    const rows = store
      .prepare('SELECT as_of FROM show JOIN facts USING (pos) ORDER BY feed_id')
      .all<{ as_of: number | null }>();
    store.close();
    expect(rows.map(({ as_of }) => as_of)).toEqual(shows.map(({ as_of }) => as_of));
  });

  it('is no date in milliseconds, nor past the year 9999, and does not lead its group', async () => {
    const path = join(directory, 'dates.sqlite');
    const shows = [
      sourceShow({
        id: 1,
        newestItemPubdate: 1_767_225_600_000,
        createdOn: 1_767_225_600_000,
        lastUpdate: 1_767_225_600_000,
      }),
      sourceShow({ id: 2, newestItemPubdate: 253_402_300_800, lastUpdate: 253_402_300_800 }),
      sourceShow({ id: 3, newestItemPubdate: 253_402_300_799, lastUpdate: 253_402_300_799 }),
      sourceShow({ id: 4, newestItemPubdate: 1_767_225_600, createdOn: 1_767_225_600 }),
    ];
    await buildStore(path, { shows });
    const store = openSqlite(path, { readonly: true });
    const rows = store
      .prepare('SELECT feed_id, newest, added, as_of FROM show JOIN facts USING (pos) ORDER BY pos')
      .all();
    store.close();
    expect(rows).toMatchObject([
      { feed_id: 3, newest: 253_402_300_799, as_of: 253_402_300_799 },
      { feed_id: 4, newest: 1_767_225_600, added: 1_767_225_600, as_of: 1_777_593_604 },
      { feed_id: 1, newest: null, added: null, as_of: null },
      { feed_id: 2, newest: null, as_of: null },
    ]);
  });

  it('is read when SQLite turned digits into a number', () => {
    expect(stored(SHOWS.digits)).toMatchObject({ episodes: 42, apple_id: 1_500_000_355 });
  });

  it('marks a show explicit for anything above zero', () => {
    expect(stored(SHOWS.explicitFirst).explicit).toBe(1);
    expect(stored(SHOWS.explicitTwo).explicit).toBe(1);
  });
});

describe('languages and categories', () => {
  it.each([
    ['languageRegion', 'en-us'],
    ['languageUnderscore', 'en-us'],
    ['languageList', 'en-us, e'],
    ['languageJson', '["en-us"'],
    ['languageSymbol', '#'],
    ['languageIndonesian', 'id'],
    ['languageYiddish', 'yi'],
    ['languagePadded', 'sv'],
    ['languageWord', 'en'],
    ['hebrew', 'he-il'],
  ] as const)('stores the language of %s as %j', (name, language) => {
    expect(stored(SHOWS[name]).language).toBe(language);
  });

  it('keeps each category once, in the source’s order', () => {
    expect(stored(SHOWS.categoriesTen).categories).toBe(
      'Society|Culture|Science|Social Sciences|Technology|Tech News|Self-Improvement|Arts|Food|Nature',
    );
    expect(stored(SHOWS.categoriesRepeated).categories).toBe('Arts|Food');
    expect(stored(SHOWS.categoriesGaps).categories).toBe('Technology|Tech News');
    expect(stored(SHOWS.categoriesNone).categories).toBeNull();
  });

  it('counts the shows of each value', () => {
    const counts = (kind: string) =>
      Object.fromEntries(
        db
          .prepare('SELECT value, shows FROM facet WHERE kind = ?')
          .all<{ shows: number; value: string }>(kind)
          .map(({ shows, value }) => [value, shows]),
      );
    const categories: Record<string, number> = {};
    for (const show of SOURCE_SHOWS) {
      for (const category of new Set(show.categories.filter(Boolean))) {
        categories[category] = (categories[category] ?? 0) + 1;
      }
    }
    expect(counts('category')).toEqual(categories);

    const languages = counts('language');
    expect(languages).toMatchObject({
      '#': 1,
      '["en-us"': 1,
      'en-us, e': 1,
      'fr-fr': 1,
      'he-il': 1,
      id: 1,
      sv: 1,
      yi: 1,
      'zh-hant': 1,
    });
    const regional = SOURCE_SHOWS.filter(({ language }) => /^en[-_]us$/i.test(language ?? ''));
    expect(languages['en-us']).toBe(regional.length);
    expect(Object.values(languages).reduce((sum, shows) => sum + shows, 0)).toBe(
      SOURCE_SHOWS.filter(({ language }) => language?.trim()).length,
    );
  });
});

describe('the address keys', () => {
  const feedsAt = (hash: number) =>
    db
      .prepare('SELECT feed_id FROM url_key JOIN show USING (pos) WHERE hash = ? ORDER BY feed_id')
      .all<{ feed_id: number }>(hash)
      .map(({ feed_id }) => feed_id);

  it('find a feed under any address it is or was listed at', () => {
    // Computed by a separate implementation from `feeds.example.com/shared/feed.xml` and the query address.
    expect(feedsAt(158_107_060_126_578)).toEqual([331, 332]);
    expect(feedsAt(129_770_489_377_882)).toEqual([335]);
    const moved = db
      .prepare('SELECT hash FROM url_key WHERE pos = ?')
      .all<{ hash: number }>(stored(SHOWS.urlMoved).pos)
      .map(({ hash }) => feedsAt(hash));
    expect(moved).toHaveLength(2);
    expect(moved).toContainEqual([333]);
    expect(moved).toContainEqual([333, 334]);
  });

  it('are one for each show, and one more for each that moved', () => {
    expect(db.prepare('SELECT count(*) AS n FROM url_key').get<{ n: number }>()?.n).toBe(201);
  });
});

describe('recommendations', () => {
  it('leave out unknown feeds, the show itself, and its author’s other shows', () => {
    const rows = db
      .prepare('SELECT target, source FROM recommendation ORDER BY target, source')
      .all<{ source: number; target: number }>()
      .map(({ source, target }) => [target, source]);
    expect(rows).toEqual([
      [201, 504],
      [201, 505],
      [501, 502],
      [501, 503],
      [501, 504],
      [501, 505],
      [501, 506],
      [508, 502],
      [601, 504],
      [602, 504],
    ]);
  });

  it('count an author once however the name is spelled, and each feed without one', () => {
    for (const [id, shows] of RECOMMENDED_BY) {
      expect(byFeed.get(id)?.recommended_by).toBe(shows);
    }
    const others = [...byFeed.values()].filter(({ feed_id }) => !RECOMMENDED_BY.has(feed_id));
    expect(others.every(({ recommended_by }) => recommended_by === 0)).toBe(true);
  });
});

describe('lookalike pairs', () => {
  it('are kept as they came when the source holds both feeds', () => {
    const rows = db.prepare('SELECT a, b, label, confidence FROM lookalike ORDER BY a, b').all();
    expect(rows.map((row) => ({ ...(row as object) }))).toEqual(
      [...LOOKALIKES].sort((left, right) => left.a - right.a || left.b - right.b),
    );
  });

  it('lose their original when it was named for being listed first and the dates say it was not', async () => {
    const added = { early: 1_600_000_000, late: 1_600_000_001 };
    const pairs = [
      { basis: 'first_stored', a: added.late, b: added.early, original: 0 },
      { basis: 'first_stored', a: added.early, b: added.late, original: 1 },
      { basis: 'first_stored', a: added.early, b: added.early, original: 1 },
      // A date within a day of the epoch is how the source writes "none".
      { basis: 'first_stored', a: 0, b: added.early, original: 1 },
      { basis: 'first_stored', a: added.late, b: 86_400, original: 1 },
      // Named for its Apple ID, or for a reason this version has not heard of.
      { basis: 'itunes_id', a: added.late, b: added.early, original: 1 },
      { basis: 'brand_new_basis', a: added.late, b: added.early, original: 1 },
      { basis: '', a: added.late, b: added.early, original: 1 },
    ];
    const path = join(directory, 'pairs.sqlite');
    const ids = (i: number) => ({ a: 2 * i + 1, b: 2 * i + 2 });
    await buildStore(path, {
      shows: pairs.flatMap(({ a, b }, i) => [
        sourceShow({ id: ids(i).a, createdOn: a }),
        sourceShow({ id: ids(i).b, createdOn: b }),
      ]),
      lookalikes: pairs.map(({ basis }, i) => ({
        ...ids(i),
        basis,
        confidence: 0.75,
        label: 'copy',
      })),
    });
    const store = openSqlite(path, { readonly: true });
    const rows = store
      .prepare('SELECT a, b, label, confidence, a_is_original FROM lookalike ORDER BY a')
      .all<object>();
    store.close();
    expect(rows.map((row) => ({ ...row }))).toEqual(
      pairs.map(({ original }, i) => ({
        ...ids(i),
        label: 'copy',
        confidence: 0.75,
        a_is_original: original,
      })),
    );
  });

  it('are reported when the file holds rows a build cannot use', () => {
    expect(built.lines).toEqual([
      'Left out 4 rows of lookalike_feeds_all.csv this version cannot read.',
      'Sorting 200 shows. This prints nothing for several minutes.',
      'Merging the text index.',
      'Building the lookup indexes.',
    ]);
  });
});

it('a line break inside a GUID is a space, and a line feed in a description, which keeps no other control character but the tab', async () => {
  const path = join(directory, 'lines.sqlite');
  const show = sourceShow({
    id: 1,
    description: 'One\u{1b}[31m.\r\nTwo.\u{7}\rThree\t\u{9d}.',
    podcastGuid: 'hive\nguid',
  });
  await buildStore(path, { shows: [show] });
  const store = openSqlite(path, { readonly: true });
  const row = store.prepare('SELECT description, guid FROM show').get();
  store.close();
  expect(row).toEqual({ description: 'One[31m.\nTwo.\nThree\t.', guid: 'hive guid' });
});

describe('a title or author with an HTML entity left in it', () => {
  const names: [written: string, stored: string][] = [
    ['Pick &amp; Roll', 'Pick & Roll'],
    ['Radio &quot;LA PALOMA&quot;', 'Radio "LA PALOMA"'],
    ['Dave&#039;s Lounge', "Dave's Lounge"],
    ['Diccionario de Sue&ntilde;os', 'Diccionario de Sueños'],
    ['&#19981;&#21073;', '不剑'],
    ['One&nbsp;&#10; line', 'One line'],
    // Written twice over, it is an entity still, as an episode's title would be.
    ['Bo &amp;amp; Ana', 'Bo &amp; Ana'],
    // These only look like one.
    ['AT&T; live', 'AT&T; live'],
    ['R&B', 'R&B'],
    ['Salt & Smoke', 'Salt & Smoke'],
    ['Tips &amp Tricks', 'Tips &amp Tricks'],
    ['Fish &chips; more', 'Fish &chips; more'],
  ];
  const storePath = join(directory, 'entities.sqlite');
  let entities: SqliteDatabase;

  beforeAll(async () => {
    await buildStore(storePath, {
      shows: names.flatMap(([written], index) => [
        sourceShow({ id: index + 1, title: written, itunesAuthor: 'Studio' }),
        sourceShow({ id: index + 101, title: 'Show', itunesAuthor: written }),
      ]),
    });
    entities = openSqlite(storePath, { readonly: true });
  });
  afterAll(() => entities.close());

  it('is stored and hashed as the text it stands for', () => {
    const rows = entities
      .prepare('SELECT feed_id, title, author, title_hash FROM show ORDER BY feed_id')
      .all<{ author: string; feed_id: number; title: string; title_hash: number }>();
    const titled = rows.filter(({ feed_id }) => feed_id < 100);
    expect(titled.map(({ title }) => title)).toEqual(names.map(([, stored]) => stored));
    expect(titled.map(({ title_hash }) => title_hash)).toEqual(
      names.map(([, stored]) => titleHash(stored)),
    );
    expect(rows.slice(titled.length).map(({ author }) => author)).toEqual(
      names.map(([, stored]) => stored),
    );
  });

  it.each([
    ['title : "pick and roll"', [1]],
    ['author : "pick and roll"', [101]],
    ['title : "amp"', [7, 11]],
    ['title : "quot"', []],
    ['title : "daves lounge"', [3]],
    ['title : "suenos"', [4]],
  ])('is found by its words and not by the name of the entity: %s', (expression, expected) => {
    const rows = entities
      .prepare(
        'SELECT feed_id FROM search JOIN show ON pos = search.rowid WHERE search MATCH ? ORDER BY feed_id',
      )
      .all<{ feed_id: number }>(expression);
    expect(rows.map(({ feed_id }) => feed_id)).toEqual(expected);
  });
});

it('counts an author once whose name one show holds with an entity and another without', async () => {
  const path = join(directory, 'entity-authors.sqlite');
  await buildStore(path, {
    shows: [
      sourceShow({ id: 1 }),
      sourceShow({ id: 2, itunesAuthor: 'Bo &amp; Ana' }),
      sourceShow({ id: 3, itunesAuthor: 'Bo & Ana' }),
    ],
    recommendations: [{ feedId: 1, sources: [{ feedId: 2 }, { feedId: 3 }] }],
  });
  const store = openSqlite(path, { readonly: true });
  const counted = store
    .prepare('SELECT recommended_by FROM facts JOIN show USING (pos) WHERE feed_id = 1')
    .get();
  store.close();
  expect(counted).toEqual({ recommended_by: 1 });
});

describe('a description that holds HTML', () => {
  const described = [
    '<p style="color:red">Honey <strong>bees</strong>.</p><p>See <a href="https://hive.example.com/a?b=1&amp;c=2" target="_blank">the hive</a></p>',
    'One <3 of honey & wax\n*two* lines > one',
    '<p>Cut short by the source</p><',
    '<p>Cut in an end tag</',
    '<p> </p><br>',
  ];
  const storePath = join(directory, 'html.sqlite');
  let html: SqliteDatabase;

  beforeAll(async () => {
    const shows = described.map((description, index) =>
      sourceShow({ id: 9_001 + index, title: `Show ${index}`, description }),
    );
    await buildStore(storePath, { shows });
    html = openSqlite(storePath, { readonly: true });
  });
  afterAll(() => html.close());

  it('is stored as Markdown, and one without a tag as published', () => {
    const rows = html
      .prepare('SELECT description FROM show ORDER BY feed_id')
      .all<{ description: string | null }>();
    expect(rows.map(({ description }) => description)).toEqual([
      'Honey **bees**.\n\nSee [the hive](<https://hive.example.com/a?b=1&c=2>)',
      'One <3 of honey & wax\n*two* lines > one',
      'Cut short by the source',
      'Cut in an end tag',
      null,
    ]);
  });

  it.each([
    ['honey', [9_001, 9_002]],
    ['bees', [9_001]],
    ['hive', [9_001]],
    ['strong', []],
    ['style', []],
    ['red', []],
    ['target', []],
    ['href', []],
  ])('is searched by its words and not by its tags: %s', (word, expected) => {
    const rows = html
      .prepare(
        'SELECT feed_id FROM search JOIN show ON pos = search.rowid WHERE search MATCH ? ORDER BY feed_id',
      )
      .all<{ feed_id: number }>(`description : "${word}"`);
    expect(rows.map(({ feed_id }) => feed_id)).toEqual(expected);
  });
});

describe('the text index', () => {
  const COLUMNS = 'title author description';
  const find = (expression: string) =>
    db
      .prepare(
        'SELECT feed_id FROM search JOIN show ON pos = search.rowid WHERE search MATCH ? ORDER BY feed_id',
      )
      .all<{ feed_id: number }>(expression)
      .map(({ feed_id }) => feed_id);
  const search = (query: string, columns = COLUMNS) => {
    const { require } = toFts5(parseQuery(query), columns);
    if (require === undefined) throw new Error(`Nothing is required by ${query}`);
    return find(require);
  };

  it.each([
    ['Latin without its accents', 'creme croissants', SHOWS.latin],
    ['Hindi', 'मधुमक्खी', SHOWS.hindi],
    ['Cyrillic in capitals', 'НОВОСТИ УЛЬЯ', SHOWS.cyrillic],
    ['Greek with a final sigma', 'της κυψέλης', SHOWS.greek],
    ['Arabic without vowel marks', 'حكايات النحل', SHOWS.arabic],
    ['Thai inside a phrase', 'รังผึ้ง', SHOWS.thai],
    ['Japanese inside a phrase', '時間', SHOWS.japanese],
    ['Korean', '꿀벌', SHOWS.korean],
    ['Hebrew', 'הכוורת', SHOWS.hebrew],
  ])('finds a title in %s', (_name, query, { id }) => {
    expect(search(query, 'title')).toEqual([id]);
  });

  it('covers authors and descriptions, each in its own column', () => {
    expect(search('見本スタジオ')).toEqual([107]);
    expect(search('beekeeping interviews', 'description')).toEqual([201]);
    expect(search('beekeeping', 'title author')).toEqual([]);
    expect(search('atelier', 'author')).toEqual([101]);
    expect(search('atelier', 'title description')).toEqual([]);
  });

  it('finds a word that a symbol touches by the bare word', () => {
    expect(find('title : "podcast"')).toEqual([347]);
    expect(find('title : "magnetic"')).toEqual([348]);
    expect(find('title : "magnetictm"')).toEqual([]);
    expect(find('author : "buzzwork"')).toEqual([348]);
  });

  it('holds the words of every title and author, folded as the in-memory matcher folds them', () => {
    const reader = openSqlite(storePath, { readonly: true });
    reader.exec("CREATE VIRTUAL TABLE temp.word USING fts5vocab('main', 'search', 'instance')");
    const words = new Map<string, string[]>();
    for (const { col, doc, term } of reader
      .prepare('SELECT doc, col, term FROM temp.word ORDER BY doc, col, offset')
      .all<{ col: string; doc: number; term: string }>()) {
      const key = `${doc} ${col}`;
      words.set(key, [...(words.get(key) ?? []), term]);
    }
    reader.close();
    /** Up to the second spelling of a name that has several, which have a test of their own. */
    const published = (key: string) => words.get(key)?.join(' ').split(' \ue000 ')[0] ?? '';
    for (const show of SOURCE_SHOWS) {
      const { pos } = stored(show);
      expect(published(`${pos} title`)).toBe(foldKey(show.title ?? ''));
      expect(published(`${pos} author`)).toBe(foldKey(show.itunesAuthor ?? ''));
    }
    expect(words.get(`${stored(SHOWS.latin).pos} title`)?.join(' ')).toBe(
      'cafe creme croissants \ue000 cafe creme and croissants \ue000 cafe creme et croissants',
    );
    expect(words.get(`${stored(SHOWS.latin).pos} author`)).toEqual(['atelier', 'brulee']);
  });

  it('holds a title and an author again without their apostrophes, apart from the first spelling', async () => {
    const path = join(directory, 'apostrophes.sqlite');
    await buildStore(path, {
      shows: [
        sourceShow({
          id: 1,
          title: 'It’s Café Time',
          itunesAuthor: "Dana O'Brell",
          description: "It's here.",
        }),
        sourceShow({ id: 2, title: "L'Heure d'une ruche", itunesAuthor: "Bees'" }),
      ],
    });
    const store = openSqlite(path, { readonly: true });
    store.exec("CREATE VIRTUAL TABLE temp.word USING fts5vocab('main', 'search', 'instance')");
    const wordsOf = (feedId: number, column: string) =>
      store
        .prepare(
          'SELECT term FROM temp.word JOIN show ON pos = doc WHERE feed_id = ? AND col = ? ORDER BY offset',
        )
        .all<{ term: string }>(feedId, column)
        .map(({ term }) => term);
    const words = {
      title: wordsOf(1, 'title'),
      author: wordsOf(1, 'author'),
      description: wordsOf(1, 'description'),
      elided: wordsOf(2, 'title'),
      trailing: wordsOf(2, 'author'),
    };
    const show = store
      .prepare('SELECT title, author, title_hash FROM show WHERE feed_id = 1')
      .get<object>();
    store.close();

    // Between the two spellings stands a token no query can hold.
    expect(words).toEqual({
      title: ['it', 's', 'cafe', 'time', '\ue000', 'its', 'cafe', 'time'],
      author: ['dana', 'o', 'brell', '\ue000', 'dana', 'obrell'],
      description: ['it', 's', 'here'],
      elided: ['l', 'heure', 'd', 'une', 'ruche'],
      trailing: ['bees'],
    });
    expect(foldKey('\ue000')).toBe('');
    // What is shown, and what makes an exact title, is the title as published.
    expect(show).toEqual({
      title: 'It’s Café Time',
      author: "Dana O'Brell",
      title_hash: titleHash('It s Cafe Time'),
    });
  });

  it('has the filter tags of every show', () => {
    const ids = (matches: (show: SourceShow) => boolean) =>
      SOURCE_SHOWS.filter(matches)
        .map(({ id }) => id)
        .sort((a, b) => a - b);
    expect(find('tags : "xall"')).toEqual(ids(() => true));
    expect(find('tags : "xexplicit"')).toEqual(
      ids(({ explicit }) => explicit === 1 || explicit === 2),
    );
    expect(find('tags : "xclean"')).toEqual(
      ids(({ explicit }) => explicit !== 1 && explicit !== 2),
    );
    expect(find('tags : "csocialsciences"')).toEqual(
      ids(({ categories }) => categories.includes('Social Sciences')),
    );
    expect(find('tags : "lsv"')).toEqual([388]);
    expect(find('tags : "f5b22656e2d757322"')).toEqual([384]);
  });
});

describe('the finished file', () => {
  it('says what it is', () => {
    const meta = db.prepare('SELECT key, value FROM meta ORDER BY key').all<object>();
    expect(meta.map((row) => ({ ...row }))).toEqual([
      { key: 'schema', value: '4' },
      { key: 'shows', value: '200' },
      { key: 'snapshot_date', value: '2026-12-19' },
    ]);
  });

  it('has every index, and statistics for the planner', () => {
    const indexes = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
      )
      .all<{ name: string }>();
    expect(indexes.map(({ name }) => name)).toEqual([
      'facts_added',
      'facts_newest',
      'facts_recommended_by',
      'lookalike_b',
      'recommendation_source',
      'show_apple_id',
      'show_feed_id',
      'show_guid',
      'show_title_hash',
    ]);
    const statistics = db.prepare('SELECT DISTINCT tbl FROM sqlite_stat1').all<{ tbl: string }>();
    expect(statistics.map(({ tbl }) => tbl)).toEqual(expect.arrayContaining(['facts', 'show']));
  });

  it('passes SQLite’s own check and leaves no journal beside it', () => {
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    expect(existsSync(`${storePath}-journal`)).toBe(false);
  });
});

describe('an owner’s name and email domain', () => {
  it('are in the source files, and nowhere in the store or the progress lines', () => {
    const sourcePath = join(directory, 'source.db');
    writeSourceDatabase(sourcePath);
    expect(readFileSync(sourcePath, 'latin1')).toContain(OWNER_MARK);
    expect(lookalikesCsv()).toContain(OWNER_DOMAIN_MARK);

    const bytes = readFileSync(storePath, 'latin1').toLowerCase();
    // What is there to be found, so the search itself is known to work.
    expect(bytes).toContain('studio 204');
    // The index stores a term as what it adds to the one before, so its own word list is asked too.
    const reader = openSqlite(storePath, { readonly: true });
    reader.exec("CREATE VIRTUAL TABLE temp.word USING fts5vocab('main', 'search', 'row')");
    const words = (start: string) =>
      reader.prepare("SELECT term FROM temp.word WHERE term LIKE ? || '%'").all(start);
    expect(words('studio')).not.toEqual([]);
    for (const mark of [OWNER_MARK, OWNER_DOMAIN_MARK]) {
      expect(bytes).not.toContain(mark);
      expect(words(mark)).toEqual([]);
      expect(built.lines.join('\n')).not.toContain(mark);
    }
    reader.close();
  });
});

describe('a source that is not what it should be', () => {
  const load = (sourcePath: string, target = join(temporaryDirectory(), 'store.sqlite')) =>
    loadStore({
      replacements: new Map(),
      lookalikes: [],
      recommendations: [],
      report: () => {},
      snapshotDate: '2026-12-19',
      sourcePath,
      storePath: target,
    });

  it('stops the load when it has no table of podcasts, or is no database', () => {
    const source = join(temporaryDirectory(), 'source.db');
    writeFileSync(source, 'no database at all, but long enough for a header.'.repeat(40));
    expect(() => load(source)).toThrow(/not a database/);
    const empty = join(temporaryDirectory(), 'source.db');
    openSqlite(empty, { readonly: false }).close();
    expect(() => load(empty)).toThrow(/no such table: podcasts/);
  });

  it('loads as an empty store when it has no rows', () => {
    const source = join(temporaryDirectory(), 'source.db');
    writeSourceDatabase(source, []);
    expect(load(source)).toEqual({ shows: 0, sourceRows: 0 });
  });

  it('loads when no show has a title, an author or a category', () => {
    const source = join(temporaryDirectory(), 'source.db');
    writeSourceDatabase(
      source,
      [3, 1, 2].map((id) =>
        sourceShow({ id, title: '', itunesAuthor: '', categories: [], newestItemPubdate: 0 }),
      ),
    );
    const target = join(temporaryDirectory(), 'store.sqlite');
    expect(load(source, target)).toEqual({ shows: 3, sourceRows: 3 });
    const store = openSqlite(target, { readonly: true });
    const order = store.prepare('SELECT feed_id FROM show ORDER BY pos').all<{ feed_id: number }>();
    expect(order.map(({ feed_id }) => feed_id)).toEqual([1, 2, 3]);
    store.close();
  });
});

describe('the daily files', () => {
  function file(content: string): string {
    const path = join(temporaryDirectory(), 'daily');
    writeFileSync(path, content);
    return path;
  }
  async function failureOf(promise: Promise<unknown>): Promise<McpError> {
    const error = await promise.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    if (error instanceof McpError) return error;
    throw new Error(`Expected an McpError, not ${String(error)}`);
  }

  it('recommendations are read one pair at a time', async () => {
    const path = file(
      '[{"feedId":1,"title":"x","sources":[{"feedId":2,"url":"y"},{"feedId":3}]},{"feedId":4,"sources":[]}]',
    );
    await expect(readRecommendations(path)).resolves.toEqual([
      { target: 1, source: 2 },
      { target: 1, source: 3 },
    ]);
  });

  it.each([
    ['is an error page', '<html>zqmail owner@example.com</html>'],
    ['is cut short', '[{"feedId":1,"sources":[{"feedId":2}'],
    ['is empty', ''],
    ['holds nothing', '[]'],
    ['has another shape', '{"feeds":[]}'],
    ['has text for an ID', '[{"feedId":"1","sources":[]}]'],
  ])('recommendations stop the build when the file %s', async (_name, content) => {
    const error = await failureOf(readRecommendations(file(content)));
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data?.reason).toBe('bad_daily_file');
    expect(error.message).toBe(
      'recommendations.json from Podcast Index is not in the form this version reads. Try again tomorrow, after its next daily update.',
    );
  });

  it('lookalikes are read by column name, whatever else the file holds and in whatever order', async () => {
    const path = file(
      'extra,feed_b_id,confidence,original_basis,feed_a_id,label\n"a, ""b""\nc",2,0.5,first_stored,1,copy\n\nx,4,1,brand new,3,unclear\n',
    );
    const lines: string[] = [];
    await expect(readLookalikes(path, (line) => lines.push(line))).resolves.toEqual([
      { a: 1, b: 2, basis: 'first_stored', confidence: 0.5, label: 'copy' },
      { a: 3, b: 4, basis: 'brand new', confidence: 1, label: 'unclear' },
    ]);
    expect(lines).toEqual([]);
  });

  it('a pair without a confidence is left out and counted, not stored as 0', async () => {
    const path = file(
      'feed_a_id,feed_b_id,label,confidence,original_basis\n1,2,copy,,itunes_id\n3,4,copy, ,itunes_id\n5,6,copy,0.9,itunes_id\n',
    );
    const lines: string[] = [];
    await expect(readLookalikes(path, (line) => lines.push(line))).resolves.toEqual([
      { a: 5, b: 6, basis: 'itunes_id', confidence: 0.9, label: 'copy' },
    ]);
    expect(lines).toEqual(['Left out 2 rows of lookalike_feeds_all.csv this version cannot read.']);
  });

  it.each([
    ['is an error page', '<html>\n<body>Down for maintenance</body>\n</html>'],
    ['is empty', ''],
    ['holds only its header', 'feed_a_id,feed_b_id,label,confidence,original_basis\n'],
    ['lacks the confidence', 'feed_a_id,feed_b_id,label,original_basis\n1,2,copy,itunes_id\n'],
    [
      'lacks the reason for its choice of original',
      'feed_a_id,feed_b_id,label,confidence\n1,2,copy,1\n',
    ],
    [
      'has only labels this version does not know',
      'feed_a_id,feed_b_id,label,confidence,original_basis\n1,2,twin,1,itunes_id\n',
    ],
  ])('lookalikes stop the build when the file %s', async (_name, content) => {
    const error = await failureOf(readLookalikes(file(content), () => {}));
    expect(error.data?.reason).toBe('bad_daily_file');
    expect(error.message).toMatch(
      /^lookalike_feeds_all\.csv from Podcast Index is not in the form/,
    );
  });

  it('that cannot be opened fail as what they are', async () => {
    const missing = join(temporaryDirectory(), 'missing');
    await expect(readRecommendations(missing)).rejects.toThrow(/ENOENT/);
    await expect(readLookalikes(missing, () => {})).rejects.toThrow(/ENOENT/);
  });
});

it('the made-up source is what these tests take it for', () => {
  expect(SOURCE_SHOWS).toHaveLength(200);
  expect(new Set(SOURCE_SHOWS.map(({ id }) => id)).size).toBe(200);
  expect(SOURCE_SHOWS.some(({ id }) => (UNKNOWN_FEEDS as readonly number[]).includes(id))).toBe(
    false,
  );
});
