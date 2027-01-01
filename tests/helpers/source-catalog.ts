/**
 * @fileoverview A made-up Podcast Index: 200 shows, their recommendations and lookalike pairs,
 * and writers for the three files the catalog is built from. Every show, studio and address
 * here is invented. {@link SHOWS} names the ones a test may want to point at.
 * @module tests/helpers/source-catalog
 */

import { createGzip } from 'node:zlib';
import tar from 'tar-stream';
import { openSqlite, type SqliteValue } from '@/services/catalog/sqlite.js';

/**
 * A row of the source's `podcasts` table under the source's own column names. A number column
 * may hold anything, as SQLite lets it. A `bigint` is written as an integer.
 */
export interface SourceShow {
  /** `category1` to `category10`. */
  categories: readonly string[];
  createdOn: SqliteValue | bigint;
  dead: number;
  description: string | null;
  episodeCount: SqliteValue | bigint;
  explicit: SqliteValue;
  id: number;
  imageUrl: string | null;
  itunesAuthor: string | null;
  itunesId: SqliteValue;
  /** A person's name in the real catalog, which must not reach the store. See {@link OWNER_MARK}. */
  itunesOwnerName: string;
  language: string | null;
  /** When Podcast Index last stored the feed's episodes. */
  lastUpdate: SqliteValue | bigint;
  link: string | null;
  newestEnclosureDuration?: SqliteValue | bigint;
  newestItemPubdate: SqliteValue | bigint;
  oldestItemPubdate: SqliteValue | bigint;
  originalUrl: string | null;
  podcastGuid: string | null;
  popularityScore: SqliteValue;
  title: string | null;
  url: string;
}

/** Starts every owner name in the source. One FTS5 token with the show's ID, so an index can be searched for it. */
export const OWNER_MARK = 'zqowner';

/** Part of every owner email domain in the lookalike file. */
export const OWNER_DOMAIN_MARK = 'zqmail';

/** IDs no show in the source has. */
export const UNKNOWN_FEEDS = [99_999_998, 99_999_999] as const;

/** 2026-01-01T00:00:00Z. */
const NEW_YEAR = 1_767_225_600;
const DAY = 86_400;

/** A UUID that ends in the number. */
const uuid = (n: number) => `0f1e2d3c-4b5a-5978-8695-${n.toString(16).padStart(12, '0')}`;

/** An ordinary show: everything is filled in and nothing is shared with another. */
export function sourceShow(show: Partial<SourceShow> & { id: number }): SourceShow {
  const { id } = show;
  const url = show.url ?? `https://feeds.example.com/${id}/feed.xml`;
  return {
    categories: ['Society', 'Culture'],
    createdOn: NEW_YEAR - 2_000 * DAY + id,
    dead: 0,
    description: `Notes from hive number ${id}.`,
    episodeCount: 10 + (id % 90),
    explicit: 0,
    imageUrl: `https://images.example.com/${id}.jpg`,
    itunesAuthor: `Studio ${id}`,
    itunesId: 1_500_000_000 + id,
    itunesOwnerName: `${OWNER_MARK}${id}`,
    language: 'en',
    lastUpdate: NEW_YEAR + 120 * DAY + id,
    link: `https://shows.example.com/${id}`,
    newestItemPubdate: NEW_YEAR + id * 60,
    oldestItemPubdate: NEW_YEAR - 1_000 * DAY,
    originalUrl: url,
    podcastGuid: uuid(id),
    popularityScore: 0,
    title: `Show ${id}`,
    url,
    ...show,
  };
}

const SHARED_GUID = uuid(0xfeed);
const SPELLED_GUID = uuid(0xabcdef);
const SHARED_APPLE_ID = 1_600_000_301;

/** The shows made for a purpose. */
export const SHOWS = {
  // Scripts. The Arabic title carries vowel marks, and Hebrew the withdrawn code for its language.
  latin: sourceShow({
    id: 101,
    title: 'Café Crème & Croissants',
    itunesAuthor: 'Atelier Brûlée',
    description: 'Des recettes à goûter près de la ruche.',
    language: 'fr-FR',
    categories: ['Arts', 'Food'],
    popularityScore: 6,
  }),
  hindi: sourceShow({
    id: 102,
    title: 'मधुमक्खी की कहानियाँ',
    itunesAuthor: 'नमूना स्टूडियो',
    description: 'छत्ते से आने वाली छोटी कहानियाँ।',
    language: 'hi',
    popularityScore: 5,
  }),
  cyrillic: sourceShow({
    id: 103,
    title: 'Вечерние новости улья',
    itunesAuthor: 'Студия «Пример»',
    description: 'Короткие новости о пчёлах и мёде.',
    language: 'ru',
    popularityScore: 5,
  }),
  greek: sourceShow({
    id: 104,
    title: 'Ιστορίες της Κυψέλης',
    itunesAuthor: 'Στούντιο Παράδειγμα',
    description: 'Μικρές ιστορίες για μέλισσες και ανθρώπους.',
    language: 'el',
    popularityScore: 4,
  }),
  arabic: sourceShow({
    id: 105,
    title: 'حِكايات النَّحل',
    itunesAuthor: 'استوديو المثال',
    description: 'قصص قصيرة عن النحل والعسل.',
    language: 'ar',
    popularityScore: 4,
  }),
  thai: sourceShow({
    id: 106,
    title: 'เรื่องเล่าจากรังผึ้ง',
    itunesAuthor: 'สตูดิโอตัวอย่าง',
    description: 'เรื่องสั้นเกี่ยวกับผึ้งและน้ำผึ้ง',
    language: 'th',
    popularityScore: 3,
  }),
  japanese: sourceShow({
    id: 107,
    title: 'ミツバチの時間',
    itunesAuthor: '見本スタジオ',
    description: '蜂と蜂蜜についての短い話。',
    language: 'ja',
    popularityScore: 3,
  }),
  korean: sourceShow({
    id: 108,
    title: '꿀벌 이야기',
    itunesAuthor: '예시 스튜디오',
    description: '벌과 꿀에 관한 짧은 이야기.',
    language: 'ko',
    popularityScore: 2,
  }),
  hebrew: sourceShow({
    id: 109,
    title: 'סיפורי הכוורת',
    itunesAuthor: 'אולפן לדוגמה',
    description: 'סיפורים קצרים על דבורים ודבש.',
    language: 'iw_IL',
    popularityScore: 2,
  }),

  // Four titles that fold alike, and one that only starts the same way.
  hiveHour: sourceShow({
    id: 201,
    title: 'Hive Hour',
    itunesAuthor: 'Example Audio',
    description: 'A weekly hour of beekeeping news and interviews.',
    categories: ['Science', 'Nature'],
    popularityScore: 7,
  }),
  hiveHourLoud: sourceShow({ id: 202, title: 'HIVE HOUR!', popularityScore: 3 }),
  hiveHourAccented: sourceShow({ id: 203, title: 'Hivé Hour', popularityScore: 3 }),
  hiveHourSpaced: sourceShow({ id: 204, title: '  hive   hour ' }),
  hiveHourWeekly: sourceShow({ id: 205, title: 'Hive Hour Weekly', popularityScore: 8 }),

  // Apple IDs: one shared by three feeds, and one that is another show's feed ID.
  appleSharedFirst: sourceShow({ id: 301, itunesId: SHARED_APPLE_ID, popularityScore: 2 }),
  appleSharedSecond: sourceShow({ id: 302, itunesId: SHARED_APPLE_ID, popularityScore: 1 }),
  appleSharedThird: sourceShow({ id: 303, itunesId: SHARED_APPLE_ID, lastUpdate: 0 }),
  feedIdTwin: sourceShow({ id: 304 }),
  appleIdTwin: sourceShow({ id: 305, itunesId: 304 }),

  // GUIDs: one UUID in three spellings, two that are no UUID, and none.
  guidUpperCase: sourceShow({ id: 321, podcastGuid: SPELLED_GUID.toUpperCase() }),
  guidUrn: sourceShow({ id: 322, podcastGuid: `urn:uuid:${SPELLED_GUID}` }),
  guidBare: sourceShow({ id: 323, podcastGuid: SPELLED_GUID.replaceAll('-', '') }),
  guidText: sourceShow({ id: 324, podcastGuid: ' hive-text-guid ' }),
  guidUrl: sourceShow({ id: 325, podcastGuid: 'https://feeds.example.com/325' }),
  guidBlank: sourceShow({ id: 326, podcastGuid: '' }),

  // Addresses: one feed listed twice, one that moved to where another is listed, and queries.
  urlSharedFirst: sourceShow({ id: 331, url: 'https://feeds.example.com/shared/feed.xml' }),
  urlSharedSecond: sourceShow({ id: 332, url: 'http://FEEDS.example.com/shared/feed.xml/' }),
  urlMoved: sourceShow({ id: 333, originalUrl: 'http://old.example.com/moved.xml' }),
  urlMovedOriginal: sourceShow({ id: 334, url: 'https://old.example.com/moved.xml' }),
  urlQuery: sourceShow({ id: 335, url: 'https://feeds.example.com/rss?id=335&format=full' }),
  urlVideoChannel: sourceShow({
    id: 336,
    url: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC_example_336',
  }),

  // Text that says nothing.
  blank: sourceShow({
    id: 341,
    title: '',
    itunesAuthor: '',
    description: '',
    link: '',
    originalUrl: '',
    imageUrl: '',
    podcastGuid: '',
    language: '',
    itunesId: '',
    categories: [],
    newestItemPubdate: 0,
    oldestItemPubdate: 0,
    lastUpdate: 0,
    episodeCount: 0,
  }),
  whitespace: sourceShow({
    id: 342,
    title: '   ',
    itunesAuthor: '\t',
    description: '\n',
    link: ' ',
    imageUrl: ' ',
    podcastGuid: ' ',
    language: ' ',
  }),
  punctuation: sourceShow({ id: 343, title: '!!! ???', itunesAuthor: '—' }),
  missing: sourceShow({
    id: 344,
    title: null,
    itunesAuthor: null,
    description: null,
    link: null,
    originalUrl: null,
    imageUrl: null,
    podcastGuid: null,
    language: null,
    itunesId: null,
    explicit: null,
    newestItemPubdate: null,
    oldestItemPubdate: null,
    lastUpdate: null,
    episodeCount: null,
    popularityScore: null,
    createdOn: null,
  }),
  padded: sourceShow({ id: 345, title: '  Padded Hive  ', itunesAuthor: ' Padded Studio ' }),
  /** Line breaks and control characters where a single line or an address belongs. */
  brokenLines: sourceShow({
    id: 346,
    title: '\tThree\r\nLines\u2028Of\u0007\u0085 Hive\n',
    itunesAuthor: 'Tab\t\tStudio\u2029',
    description: 'First line.\n\nSecond line.',
    link: 'https://shows.example.com/\n346',
    imageUrl: '\thttps://images.example.com/346\r\n.jpg',
  }),

  // A symbol straight after a word, which must not become part of it.
  symbolEmoji: sourceShow({ id: 347, title: 'Podcast\u{1f399}\ufe0f' }),
  symbolTrademark: sourceShow({ id: 348, title: 'Magnetic™', itunesAuthor: '🐝Buzzwork🐝' }),

  // One word with and without an apostrophe, in titles and in an author.
  apostropheTitle: sourceShow({ id: 311, title: "Keeper's Table", popularityScore: 2 }),
  apostropheCurly: sourceShow({ id: 312, title: 'The Keeper’s Kitchen', explicit: 1 }),
  apostropheAuthor: sourceShow({
    id: 313,
    title: 'Open Table',
    itunesAuthor: "The Keeper's Guild",
  }),
  apostropheNone: sourceShow({ id: 314, title: 'Keepers' }),
  apostropheElided: sourceShow({ id: 315, title: "Table d'une Keeper" }),

  // Number columns that do not hold a usable number.
  textNumbers: sourceShow({
    id: 351,
    itunesId: '',
    explicit: 'yes',
    episodeCount: 'many',
    newestItemPubdate: 'soon',
    oldestItemPubdate: 'long ago',
    lastUpdate: 'just now',
    popularityScore: 'high',
    createdOn: '',
  }),
  negativeNumbers: sourceShow({
    id: 352,
    itunesId: -1,
    explicit: -1,
    episodeCount: -1,
    newestItemPubdate: -1,
    oldestItemPubdate: -1,
    lastUpdate: -1,
    popularityScore: -1,
    createdOn: -1,
  }),
  hugeNumbers: sourceShow({
    id: 353,
    episodeCount: 9_007_199_254_740_993n,
    newestItemPubdate: 9_223_372_036_854_775_807n,
    oldestItemPubdate: 9_007_199_254_740_992n,
    lastUpdate: 9_223_372_036_854_775_807n,
    createdOn: 9_007_199_254_740_991n,
  }),
  fractions: sourceShow({
    id: 354,
    episodeCount: 12.5,
    newestItemPubdate: 1.5,
    lastUpdate: 1_767_225_600.5,
  }),
  /** SQLite turns digits written to a number column into a number. */
  digits: sourceShow({ id: 355, episodeCount: '42', itunesId: '1500000355' }),

  /** "No date", as software writes it, and the first second that is a date. */
  epochDates: sourceShow({
    id: 356,
    newestItemPubdate: 86_400,
    oldestItemPubdate: 1,
    lastUpdate: 86_400,
  }),
  epochNextDay: sourceShow({ id: 357, newestItemPubdate: 86_401, oldestItemPubdate: 86_401 }),

  // Feeds that no longer answer.
  deadFirst: sourceShow({ id: 361, dead: 1, newestItemPubdate: 0, episodeCount: 0 }),
  deadSecond: sourceShow({ id: 362, dead: 1, newestItemPubdate: 0, episodeCount: 0 }),
  deadPopular: sourceShow({ id: 363, dead: 1, popularityScore: 6 }),

  explicitFirst: sourceShow({ id: 371, explicit: 1, popularityScore: 4 }),
  explicitSecond: sourceShow({ id: 372, explicit: 1 }),
  explicitTwo: sourceShow({ id: 373, explicit: 2 }),

  // Languages as publishers write them.
  languageRegion: sourceShow({ id: 381, language: 'en-US' }),
  languageUnderscore: sourceShow({ id: 382, language: 'EN_us' }),
  languageList: sourceShow({ id: 383, language: 'en-us, e' }),
  languageJson: sourceShow({ id: 384, language: '["en-us"' }),
  languageSymbol: sourceShow({ id: 385, language: '#' }),
  languageIndonesian: sourceShow({ id: 386, language: 'in' }),
  languageYiddish: sourceShow({ id: 387, language: 'ji' }),
  languagePadded: sourceShow({ id: 388, language: ' sv ' }),
  languageScript: sourceShow({ id: 389, language: 'zh-Hant' }),
  languageWord: sourceShow({ id: 390, language: 'English' }),

  categoriesTen: sourceShow({
    id: 393,
    categories: [
      'Society',
      'Culture',
      'Science',
      'Social Sciences',
      'Technology',
      'Tech News',
      'Self-Improvement',
      'Arts',
      'Food',
      'Nature',
    ],
  }),
  categoriesRepeated: sourceShow({ id: 394, categories: ['Arts', 'Food', 'Arts', 'Arts'] }),
  categoriesGaps: sourceShow({ id: 395, categories: ['', 'Technology', '', '', 'Tech News'] }),
  categoriesNone: sourceShow({ id: 396, categories: [] }),

  // Who recommends whom is in `RECOMMENDATIONS`. For 504, 512 and 601 nobody knows as of when.
  recommended: sourceShow({ id: 501, title: 'Well Regarded', itunesAuthor: 'Host House' }),
  recommenderCafe: sourceShow({ id: 502, itunesAuthor: 'Café Studio' }),
  recommenderCafeAgain: sourceShow({ id: 503, itunesAuthor: 'CAFE STUDIO.' }),
  recommenderOther: sourceShow({ id: 504, itunesAuthor: 'Other Studio', lastUpdate: 0 }),
  recommenderBlankFirst: sourceShow({ id: 505, itunesAuthor: '' }),
  recommenderBlankSecond: sourceShow({ id: 506, itunesAuthor: '' }),
  recommendedSibling: sourceShow({ id: 507, itunesAuthor: 'host house' }),
  recommendedOnce: sourceShow({ id: 508 }),

  // Labelled pairs, in `LOOKALIKES`.
  copyA: sourceShow({ id: 511, title: 'Mirror Hive', popularityScore: 5 }),
  copyB: sourceShow({ id: 512, title: 'Mirror Hive', lastUpdate: 0 }),
  migratedA: sourceShow({ id: 513, title: 'Moving Hive' }),
  migratedB: sourceShow({ id: 514, title: 'Moving Hive' }),
  mirrorA: sourceShow({ id: 515, title: 'Two Doors' }),
  mirrorB: sourceShow({ id: 516, title: 'Two Doors' }),
  duplicateA: sourceShow({ id: 517, title: 'Listed Twice' }),
  duplicateB: sourceShow({ id: 518, title: 'Listed Twice' }),
  unclearA: sourceShow({ id: 519, title: 'Perhaps Alike' }),
  unclearB: sourceShow({ id: 520, title: 'Perhaps Alike, Perhaps Not' }),

  // The top of the default order: popularity counts as 9 at most, so the newest of these leads.
  mostPopular: sourceShow({
    id: 601,
    title: 'Off the Scale',
    popularityScore: 29,
    lastUpdate: 0,
  }),
  topNewest: sourceShow({ id: 602, title: 'Fresh at Nine', popularityScore: 9 }),
  topOlder: sourceShow({
    id: 603,
    title: 'Older at Ten',
    popularityScore: 10,
    newestItemPubdate: NEW_YEAR,
  }),

  // Alike in everything the default order looks at, so the lower feed ID comes first.
  tiedLater: sourceShow({ id: 612, newestItemPubdate: NEW_YEAR + 7 * DAY, popularityScore: 1 }),
  tiedEarlier: sourceShow({ id: 611, newestItemPubdate: NEW_YEAR + 7 * DAY, popularityScore: 1 }),
} satisfies Record<string, SourceShow>;

/** Thirty feeds that carry one GUID: more than the 25 a lookup lists. */
export const SHARED_GUID_SHOWS: readonly SourceShow[] = Array.from({ length: 30 }, (_, i) =>
  sourceShow({
    id: 401 + i,
    title: `Relay Station ${i + 1}`,
    podcastGuid: SHARED_GUID,
    popularityScore: (i * 7) % 5,
  }),
);

const named = [...Object.values(SHOWS), ...SHARED_GUID_SHOWS];

const FILLER_LANGUAGES = ['en', 'en-US', 'en-GB', 'es', 'de-DE', 'pt-BR'];
const FILLER_CATEGORIES = [
  ['Technology', 'Tech News'],
  ['Science'],
  ['Social Sciences', 'Science'],
  ['Arts', 'Food'],
  ['Society', 'Culture', 'Self-Improvement'],
];

/** Plain shows, for pages to turn: three episodes a week apart from the next, five popularity levels. */
const filler = Array.from({ length: 200 - named.length }, (_, i) =>
  sourceShow({
    id: 801 + i,
    title: `Field Notes ${i + 1}`,
    itunesAuthor: `Meadow Studio ${(i % 9) + 1}`,
    description: `Field recordings from meadow ${i + 1}, with a word about ${i % 2 ? 'honey' : 'clover'}.`,
    language: FILLER_LANGUAGES[i % FILLER_LANGUAGES.length] as string,
    categories: FILLER_CATEGORIES[i % FILLER_CATEGORIES.length] as string[],
    explicit: i % 8 === 0 ? 1 : 0,
    popularityScore: i % 5,
    newestItemPubdate: NEW_YEAR + ((i * 37) % 100) * DAY,
  }),
);

/** Every show, in an order that is neither by ID nor by rank. */
export const SOURCE_SHOWS: readonly SourceShow[] = [...filler, ...named].toReversed();

/** One entry of `recommendations.json`: the shows whose feeds recommend `feedId`. */
export interface SourceRecommendation {
  feedId: number;
  sources: readonly { feedId: number }[];
}

const recommends = (feedId: number, ...sources: number[]): SourceRecommendation => ({
  feedId,
  sources: sources.map((source) => ({ feedId: source })),
});

export const RECOMMENDATIONS: readonly SourceRecommendation[] = [
  // Four distinct authors: one twice in two spellings, another, and two feeds with none.
  // The show itself and its author's other show do not count.
  recommends(501, 502, 503, 504, 505, 506, 501, 507, 502, UNKNOWN_FEEDS[0]),
  recommends(508, 502),
  recommends(201, 504, 505),
  recommends(602, 504),
  recommends(601, 504),
  recommends(UNKNOWN_FEEDS[1], 502, 504),
];

/** A row of `lookalike_feeds_all.csv`. */
export interface SourceLookalike {
  a: number | string;
  b: number | string;
  /** Why the source takes `a` for the original. `itunes_id` unless given. */
  basis?: string;
  confidence: number | string;
  label: string;
}

/** Pairs between shows the source holds, which are the ones a store keeps. */
export const LOOKALIKES = [
  { a: 511, b: 512, label: 'copy', confidence: 0.98 },
  { a: 514, b: 513, label: 'host_migration', confidence: 0.91 },
  { a: 515, b: 516, label: 'same_owner_mirror', confidence: 1 },
  { a: 517, b: 518, label: 'duplicate_listing', confidence: 0.75 },
  { a: 519, b: 520, label: 'unclear', confidence: 0 },
  { a: 511, b: 201, label: 'unclear', confidence: 0.5 },
] as const satisfies readonly SourceLookalike[];

/** Readable pairs that name a feed the source lacks. */
export const UNKNOWN_LOOKALIKES: readonly SourceLookalike[] = [
  { a: 511, b: UNKNOWN_FEEDS[0], label: 'copy', confidence: 0.9 },
  { a: UNKNOWN_FEEDS[1], b: 512, label: 'copy', confidence: 0.9 },
];

/** Rows that say nothing a build can use. */
export const UNUSABLE_LOOKALIKES: readonly SourceLookalike[] = [
  { a: 101, b: 102, label: 'brand_new_label', confidence: 0.9 },
  { a: 101, b: 103, label: 'copy', confidence: 1.5 },
  { a: 0, b: 104, label: 'copy', confidence: 0.9 },
  { a: 'x', b: 105, label: 'copy', confidence: 0.9 },
];

/** The real table's columns. A test may store what the source's `NOT NULL` constraints would refuse. */
const CREATE_PODCASTS = `CREATE TABLE podcasts(id INTEGER PRIMARY KEY, url TEXT NOT NULL UNIQUE, title TEXT,
  lastUpdate INTEGER, link TEXT, lastHttpStatus INTEGER, dead INTEGER, contentType TEXT, itunesId INTEGER,
  originalUrl TEXT, itunesAuthor TEXT, itunesOwnerName TEXT, explicit INTEGER, imageUrl TEXT, itunesType TEXT,
  generator TEXT, newestItemPubdate INTEGER, language TEXT, oldestItemPubdate INTEGER, episodeCount INTEGER,
  popularityScore INTEGER, priority INTEGER, createdOn INTEGER, updateFrequency INTEGER, chash TEXT, host TEXT,
  newestEnclosureUrl TEXT, podcastGuid TEXT, description TEXT, category1 TEXT, category2 TEXT, category3 TEXT,
  category4 TEXT, category5 TEXT, category6 TEXT, category7 TEXT, category8 TEXT, category9 TEXT,
  category10 TEXT, newestEnclosureDuration INTEGER)`;

/** Writes the database the archive holds. */
export function writeSourceDatabase(
  path: string,
  shows: readonly SourceShow[] = SOURCE_SHOWS,
): void {
  const db = openSqlite(path, { readonly: false });
  try {
    db.exec('PRAGMA synchronous = OFF');
    db.exec(CREATE_PODCASTS);
    db.exec('BEGIN');
    for (const { categories, ...show } of shows) {
      const row = Object.entries({
        ...show,
        lastHttpStatus: show.dead ? 404 : 200,
        ...Object.fromEntries(
          Array.from({ length: 10 }, (_, i) => [`category${i + 1}`, categories[i] ?? '']),
        ),
      });
      db.prepare(
        `INSERT INTO podcasts(${row.map(([column]) => column).join(', ')}) VALUES (${row.map(() => '?').join(', ')})`,
      ).run(...row.map(([, value]) => (typeof value === 'bigint' ? String(value) : value)));
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

/**
 * Writes a source whose `podcasts` has rows without end, so the first statement that counts
 * them blocks its thread until the process is killed.
 */
export function writeEndlessSource(path: string): void {
  const db = openSqlite(path, { readonly: false });
  db.exec(`CREATE VIEW podcasts AS
    WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n) SELECT id FROM n`);
  db.close();
}

/** The content of `recommendations.json`. */
export function recommendationsJson(
  recommendations: readonly SourceRecommendation[] = RECOMMENDATIONS,
): string {
  return JSON.stringify(recommendations);
}

const quoted = (value: number | string) => `"${String(value).replaceAll('"', '""')}"`;

/**
 * The content of `lookalike_feeds_all.csv`: titles with commas, quotes and line breaks in them,
 * and each owner's email domain beside the columns a build reads.
 */
export function lookalikesCsv(
  pairs: readonly SourceLookalike[] = [
    ...LOOKALIKES,
    ...UNKNOWN_LOOKALIKES,
    ...UNUSABLE_LOOKALIKES,
  ],
): string {
  const rows = pairs.map(({ a, b, basis = 'itunes_id', confidence, label }, i) => [
    label,
    confidence,
    basis,
    a,
    `Feed "${a}",\nsecond line`,
    `${OWNER_DOMAIN_MARK}${2 * i}.example.com`,
    b,
    `Feed ${b}`,
    `${OWNER_DOMAIN_MARK}${2 * i + 1}.example.com`,
  ]);
  const header = [
    'label',
    'confidence',
    'original_basis',
    'feed_a_id',
    'feed_a_title',
    'feed_a_owner_email_domain',
    'feed_b_id',
    'feed_b_title',
    'feed_b_owner_email_domain',
  ];
  return [header, ...rows].map((row) => `${row.map(quoted).join(',')}\n`).join('');
}

/** A gzipped tar of these files, by name. `linkTo` makes one a symbolic link. */
export async function packArchive(
  files: Readonly<Record<string, Uint8Array | string | { linkTo: string }>>,
): Promise<Buffer> {
  const pack = tar.pack();
  for (const [name, content] of Object.entries(files)) {
    if (typeof content === 'object' && 'linkTo' in content) {
      pack.entry({ name, type: 'symlink', linkname: content.linkTo });
    } else pack.entry({ name }, Buffer.from(content));
  }
  pack.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of pack.pipe(createGzip())) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}
