/**
 * @fileoverview Turns the unpacked source database and the daily files into a store:
 * one pass over the source in rank order, then the indexes.
 * @module services/catalog/build/load
 */

import { closeSync, createReadStream, fsyncSync, openSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import papaparse from 'papaparse';
import { isHtml, oneLine } from '@/services/text/html.js';
import { normalizeLanguage } from '@/services/text/language-names.js';
import { cleanLines, collapseWhitespace } from '@/services/text/normalize.js';
import { notesToMarkdown } from '@/services/text/notes-markdown.js';
import {
  authorIdentity,
  CREATE_INDEXES,
  CREATE_TABLES,
  encodeGuid,
  type FacetKind,
  joinCategories,
  LOOKALIKE_LABELS,
  type LookalikeLabel,
  MAX_RANKED_POPULARITY,
  SCHEMA_VERSION,
  searchableDescription,
  searchableName,
  showTags,
  spacingTag,
  splitCategories,
  titleHash,
  urlHash,
} from '../schema.js';
import { openSqlite, type SqliteDatabase } from '../sqlite.js';

const PROGRESS_EVERY = 500_000;

/** One show recommending another in its feed. */
export interface Recommendation {
  source: number;
  target: number;
}

const RecommendationsSchema = z
  .array(
    z.object({
      feedId: z.number().int(),
      sources: z.array(z.object({ feedId: z.number().int() })),
    }),
  )
  .min(1);

function unreadable(name: string, cause?: unknown) {
  return serviceUnavailable(
    `${name} from Podcast Index is not in the form this version reads. Try again tomorrow, after its next daily update.`,
    { reason: 'bad_daily_file' },
    { cause },
  );
}

/** Reads `recommendations.json`. */
export async function readRecommendations(path: string): Promise<Recommendation[]> {
  const text = await readFile(path, 'utf8');
  try {
    return RecommendationsSchema.parse(JSON.parse(text)).flatMap(({ feedId, sources }) =>
      sources.map((source) => ({ target: feedId, source: source.feedId })),
    );
  } catch (error) {
    throw unreadable('recommendations.json', error);
  }
}

/** Two feeds Podcast Index labels as carrying the same episodes, with the likely original as `a`. */
export interface Lookalike {
  a: number;
  b: number;
  /** Why `a` is taken for the original: `first_stored`, `itunes_id`, or a reason added since. */
  basis: string;
  confidence: number;
  label: LookalikeLabel;
}

/** The only columns read. The file also holds the owners' email domains, which never leave the parser. */
const LOOKALIKE_COLUMNS = [
  'feed_a_id',
  'feed_b_id',
  'original_basis',
  'label',
  'confidence',
] as const;

const LookalikeSchema = z.object({
  a: z.coerce.number().int().positive(),
  b: z.coerce.number().int().positive(),
  basis: z.string(),
  label: z.enum(LOOKALIKE_LABELS),
  /** A blank must fail here: `Number('')` and `z.coerce.number()` both read it as 0. */
  confidence: z.string().trim().min(1).transform(Number).pipe(z.number().min(0).max(1)),
});

/** Reads `lookalike_feeds_all.csv`, leaving out and counting rows it cannot use, such as one with a new label. */
export async function readLookalikes(
  path: string,
  report: (line: string) => void,
): Promise<Lookalike[]> {
  const pairs: Lookalike[] = [];
  let unusable = 0;
  let columns: number[] | undefined;
  await new Promise<void>((resolve, reject) => {
    papaparse.parse<string[]>(createReadStream(path, 'utf8'), {
      skipEmptyLines: true,
      step: ({ data }) => {
        if (!columns) {
          columns = LOOKALIKE_COLUMNS.map((name) => data.indexOf(name));
          return;
        }
        const [a, b, basis, label, confidence] = columns.map((index) => data[index]);
        const pair = LookalikeSchema.safeParse({ a, b, basis, label, confidence });
        if (pair.success) pairs.push(pair.data);
        else unusable++;
      },
      complete: () => resolve(),
      error: reject,
    });
  });
  if (pairs.length === 0) throw unreadable('lookalike_feeds_all.csv');
  if (unusable > 0) {
    report(`Left out ${unusable} rows of lookalike_feeds_all.csv this version cannot read.`);
  }
  return pairs;
}

/** A row of the source, with every type settled by the SQL that reads it. */
interface SourceShow {
  added: number;
  appleId: number;
  /** When Podcast Index last stored the feed's episodes. A later read that finds none newer leaves it. */
  asOf: number;
  author: string;
  categories: string;
  description: string;
  durationS: number;
  episodes: number;
  explicit: number;
  feedId: number;
  feedUrl: string;
  guid: string;
  imageUrl: string;
  language: string;
  newest: number;
  oldest: number;
  originalUrl: string;
  popularity: number;
  recommendedBy: number;
  title: string;
  website: string;
}

/** SQLite columns hold any type, and `itunesId` is an empty string on a third of the rows. */
const integer = (column: string) =>
  `iif(typeof(${column}) = 'integer' AND ${column} BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}, ${column}, 0)`;
const text = (column: string) => `CAST(coalesce(${column}, '') AS TEXT)`;

/** The last second of the year 9999. Later ones are milliseconds, or no date at all. */
const LAST_DATE = 253_402_300_799;

/** Seconds, with 0 for no date: a moment within a day of the epoch is how software writes "none". */
const date = (column: string) =>
  `iif(typeof(${column}) = 'integer' AND ${column} BETWEEN 86401 AND ${LAST_DATE}, ${column}, 0)`;

/**
 * When Podcast Index last stored the episodes. For one show in a thousand, all listed when the
 * catalog began in 2020, the column holds an older date that is no such moment.
 */
const STORED_AT = `iif(${date('lastUpdate')} < ${date('createdOn')}, 0, ${date('lastUpdate')})`;

const SOURCE_CATEGORIES = Array.from(
  { length: 10 },
  (_, index) => `nullif(${text(`category${index + 1}`)}, '')`,
).join(', ');

/**
 * Names every column it reads. `itunesOwnerName`, a person's name, is not one of them.
 * `NOT INDEXED` keeps the planner from walking the index on `url` and fetching every row from
 * a random place, which takes three times as long.
 */
const SELECT_SHOWS = `
  SELECT p.id AS feedId, ${text('title')} AS title, ${text('itunesAuthor')} AS author,
    ${text('description')} AS description, ${text('link')} AS website, ${text('url')} AS feedUrl,
    ${text('originalUrl')} AS originalUrl, ${text('imageUrl')} AS imageUrl, ${text('podcastGuid')} AS guid,
    ${integer('itunesId')} AS appleId, ${text('language')} AS language, ${integer('explicit')} AS explicit,
    ${integer('episodeCount')} AS episodes, ${date('newestItemPubdate')} AS newest,
    ${integer('newestEnclosureDuration')} AS durationS,
    ${date('oldestItemPubdate')} AS oldest, ${date('createdOn')} AS added, ${STORED_AT} AS asOf,
    ${integer('popularityScore')} AS popularity, coalesce(r.shows, 0) AS recommendedBy,
    concat_ws('|', ${SOURCE_CATEGORIES}) AS categories
  FROM podcasts p NOT INDEXED LEFT JOIN temp.recommended r ON r.id = p.id
  ORDER BY min(popularity, ${MAX_RANKED_POPULARITY}) DESC, recommendedBy DESC, newest DESC, feedId`;

function openSource(path: string): SqliteDatabase {
  const source = openSqlite(path, { readonly: true });
  source.exec('PRAGMA trusted_schema = OFF; PRAGMA cache_size = -131072;');
  return source;
}

function createStore(path: string): SqliteDatabase {
  const store = openSqlite(path, { readonly: false });
  /**
   * A store is only ever published whole, so nothing here needs to survive a crash. Bun
   * refuses to turn the journal off and keeps one on disk, which costs a few seconds.
   */
  store.exec(
    'PRAGMA page_size = 8192; PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA locking_mode = EXCLUSIVE; PRAGMA cache_size = -131072;',
  );
  store.exec(CREATE_TABLES);
  /** Segments are merged once, by `optimize`, instead of again and again as rows arrive. */
  store.exec(
    "INSERT INTO search(search, rank) VALUES ('hashsize', 67108864), ('automerge', 0), ('crisismerge', 1000);",
  );
  return store;
}

/**
 * Writes the recommendations between shows the source holds, leaving out a podcaster
 * recommending their own show, and gives the source connection a table of how many distinct
 * authors recommend each.
 */
function loadRecommendations(
  source: SqliteDatabase,
  store: SqliteDatabase,
  recommendations: readonly Recommendation[],
): void {
  const findAuthor = source.prepare(
    `SELECT ${text('itunesAuthor')} AS author FROM podcasts WHERE id = ?`,
  );
  /** `null` for a feed the source does not hold. */
  const authors = new Map<number, number | null>();
  const authorOf = (feedId: number) => {
    let author = authors.get(feedId);
    if (author === undefined) {
      const row = findAuthor.get<{ author: string }>(feedId);
      author = row ? authorIdentity(oneLine(row.author), feedId) : null;
      authors.set(feedId, author);
    }
    return author;
  };
  const insert = store.prepare('INSERT OR IGNORE INTO recommendation VALUES (?, ?, ?)');
  for (const { target, source: recommender } of recommendations) {
    const own = authorOf(target);
    const author = authorOf(recommender);
    if (own !== null && author !== null && own !== author) insert.run(target, recommender, author);
  }

  source.exec('CREATE TEMP TABLE recommended(id INTEGER PRIMARY KEY, shows INTEGER NOT NULL)');
  const count = source.prepare('INSERT INTO temp.recommended VALUES (?, ?)');
  const counts = store.prepare(
    'SELECT target, count(DISTINCT author) AS authors FROM recommendation GROUP BY target',
  );
  source.exec('BEGIN');
  for (const row of counts.iterate<{ authors: number; target: number }>()) {
    count.run(row.target, row.authors);
  }
  source.exec('COMMIT');
}

/**
 * Writes the lookalike pairs, those that name a feed the source lacks included: only the index
 * {@link finishStore} builds finds them quickly. For one pair in ten that the source orders by
 * which feed was listed first, the shows' own dates say that it was the other one.
 */
function loadLookalikes(
  source: SqliteDatabase,
  store: SqliteDatabase,
  lookalikes: readonly Lookalike[],
): void {
  const findAdded = source.prepare(
    `SELECT ${date('createdOn')} AS added FROM podcasts WHERE id = ?`,
  );
  /** Seconds, or 0 when the source does not say. */
  const addedOf = (feedId: number) => findAdded.get<{ added: number }>(feedId)?.added ?? 0;
  const isRefuted = ({ a, b, basis }: Lookalike) => {
    if (basis !== 'first_stored') return false;
    const other = addedOf(b);
    return other > 0 && addedOf(a) > other;
  };
  const insert = store.prepare('INSERT OR REPLACE INTO lookalike VALUES (?, ?, ?, ?, ?)');
  for (const pair of lookalikes) {
    insert.run(pair.a, pair.b, pair.label, pair.confidence, isRefuted(pair) ? 0 : 1);
  }
}

/** Hashes collected in rank order and written in key order, which fills the table without splitting pages. */
class UrlKeys {
  readonly #hashes: Float64Array;
  readonly #positions: Uint32Array;
  #count = 0;

  constructor(capacity: number) {
    this.#hashes = new Float64Array(capacity);
    this.#positions = new Uint32Array(capacity);
  }

  add(url: string, position: number): void {
    this.#hashes[this.#count] = urlHash(url);
    this.#positions[this.#count++] = position;
  }

  write(store: SqliteDatabase): void {
    const hashes = this.#hashes;
    const positions = this.#positions;
    const order = new Uint32Array(this.#count);
    for (let i = 0; i < order.length; i++) order[i] = i;
    order.sort(
      (left, right) =>
        (hashes[left] as number) - (hashes[right] as number) ||
        (positions[left] as number) - (positions[right] as number),
    );
    const insert = store.prepare('INSERT OR IGNORE INTO url_key VALUES (?, ?)');
    for (const i of order) insert.run(hashes[i] as number, positions[i] as number);
  }
}

/** The source writes an unknown text as `''` and an unknown number as 0. */
const textOrNull = (value: string) => value.trim() || null;
const lineOrNull = (value: string) => collapseWhitespace(value) || null;
const addressOrNull = (value: string) => textOrNull(value.replace(/\p{Cc}+/gu, ''));
const numberOrNull = (value: number) => value || null;

/**
 * A description with its HTML as Markdown, its line endings as LF and no control characters. Left
 * as it is, its tags would be found as words: `style` or `target` in every tenth show that has one.
 * The source cuts descriptions at 1,000 characters, which can leave the start of a tag at the end.
 */
function readDescription(text: string): string {
  return isHtml(text) ? notesToMarkdown(text.replace(/<\/?$/, '')) : cleanLines(text);
}

/** Writes every show in rank order. Blocks for minutes, most of it before the first row, while SQLite sorts. */
function loadShows(
  source: SqliteDatabase,
  store: SqliteDatabase,
  sourceRows: number,
  report: (line: string) => void,
): number {
  const insertShow = store.prepare(`INSERT INTO show VALUES (${Array(14).fill('?').join(', ')})`);
  const insertFacts = store.prepare('INSERT INTO facts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const insertText = store.prepare(
    'INSERT INTO search(rowid, title, author, description, tags) VALUES (?, ?, ?, ?, ?)',
  );
  const facets: Record<FacetKind, Map<string, number>> = {
    category: new Map(),
    language: new Map(),
  };
  const countFacet = (kind: FacetKind, value: string) =>
    facets[kind].set(value, (facets[kind].get(value) ?? 0) + 1);
  const urlKeys = new UrlKeys(sourceRows * 2);

  let pos = 0;
  for (const row of source.prepare(SELECT_SHOWS).iterate<SourceShow>()) {
    pos++;
    const categories = [...new Set(splitCategories(row.categories))];
    const language = normalizeLanguage(row.language) || null;
    const originalUrl = row.originalUrl === row.feedUrl ? null : textOrNull(row.originalUrl);
    const guid = lineOrNull(row.guid);
    /** What is shown, hashed and indexed alike: as an episode's title is read, entities decoded. */
    const [title, author] = [oneLine(row.title), oneLine(row.author)];
    const description = readDescription(row.description);
    insertShow.run(
      pos,
      row.feedId,
      title || null,
      author || null,
      textOrNull(description),
      addressOrNull(row.website),
      row.feedUrl,
      originalUrl,
      addressOrNull(row.imageUrl),
      guid === null ? null : encodeGuid(guid),
      numberOrNull(row.appleId),
      language,
      joinCategories(categories),
      titleHash(title),
    );
    insertFacts.run(
      pos,
      numberOrNull(row.newest),
      numberOrNull(row.oldest),
      numberOrNull(row.added),
      numberOrNull(row.asOf),
      row.episodes,
      row.popularity,
      row.recommendedBy,
      row.explicit ? 1 : 0,
      numberOrNull(row.durationS),
    );
    insertText.run(
      pos,
      searchableName(title, language),
      searchableName(author, language),
      searchableDescription(description),
      [
        showTags({ categories, language, explicit: row.explicit > 0 }),
        ...(title ? [spacingTag(title)] : []),
      ].join(' '),
    );
    urlKeys.add(row.feedUrl, pos);
    if (originalUrl !== null) urlKeys.add(originalUrl, pos);
    for (const category of categories) countFacet('category', category);
    if (language !== null) countFacet('language', language);

    if (pos % PROGRESS_EVERY === 0) {
      report(`  ${pos.toLocaleString('en-US')} of ${sourceRows.toLocaleString('en-US')} shows`);
    }
  }
  urlKeys.write(store);

  const insertFacet = store.prepare('INSERT INTO facet VALUES (?, ?, ?)');
  for (const [kind, counts] of Object.entries(facets)) {
    for (const [value, shows] of counts) insertFacet.run(kind, value, shows);
  }
  return pos;
}

export interface LoadInput {
  lookalikes: readonly Lookalike[];
  recommendations: readonly Recommendation[];
  replacements: ReadonlyMap<number, number>;
  report: (line: string) => void;
  /** The date of the archive the source came from, as `YYYY-MM-DD`. */
  snapshotDate: string;
  sourcePath: string;
  storePath: string;
}

/**
 * Writes a store's rows. It has no indexes and is not on disk for certain until
 * {@link finishStore}.
 */
export function loadStore({
  replacements,
  lookalikes,
  recommendations,
  report,
  snapshotDate,
  sourcePath,
  storePath,
}: LoadInput): { shows: number; sourceRows: number } {
  const source = openSource(sourcePath);
  try {
    const store = createStore(storePath);
    try {
      const sourceRows =
        source.prepare('SELECT count(*) AS shows FROM podcasts').get<{ shows: number }>()?.shows ??
        0;
      store.exec('BEGIN');
      loadRecommendations(source, store, recommendations);
      loadLookalikes(source, store, lookalikes);
      const insertReplacement = store.prepare('INSERT INTO replacement VALUES (?, ?)');
      for (const [retired, target] of replacements) insertReplacement.run(retired, target);
      report(
        `Sorting ${sourceRows.toLocaleString('en-US')} shows. This prints nothing for several minutes.`,
      );
      const shows = loadShows(source, store, sourceRows, report);
      const insertMeta = store.prepare('INSERT INTO meta VALUES (?, ?)');
      insertMeta.run('schema', String(SCHEMA_VERSION));
      insertMeta.run('snapshot_date', snapshotDate);
      insertMeta.run('shows', String(shows));
      store.exec('COMMIT');
      return { shows, sourceRows };
    } finally {
      store.close();
    }
  } finally {
    source.close();
  }
}

/**
 * Merges the text index, builds the others, drops lookalike pairs that name an unknown feed,
 * and waits until the file is on disk.
 */
export function finishStore(storePath: string, report: (line: string) => void): void {
  const store = openSqlite(storePath, { readonly: false });
  try {
    store.exec(
      'PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA locking_mode = EXCLUSIVE; PRAGMA cache_size = -131072;',
    );
    report('Merging the text index.');
    store.exec("INSERT INTO search(search) VALUES ('optimize')");
    report('Building the lookup indexes.');
    for (const sql of CREATE_INDEXES) store.exec(sql);
    /** The pairs are fresher than the snapshot and name feeds it lacks. The new index finds those quickly. */
    store.exec(`DELETE FROM lookalike WHERE NOT EXISTS (SELECT 1 FROM show WHERE feed_id = a)
      OR NOT EXISTS (SELECT 1 FROM show WHERE feed_id = b)`);
    store.exec(`DELETE FROM replacement WHERE NOT EXISTS (SELECT 1 FROM show WHERE feed_id = target)
      OR EXISTS (SELECT 1 FROM show WHERE feed_id = retired)`);
    store.exec('ANALYZE');
  } finally {
    store.close();
  }
  const file = openSync(storePath, 'r+');
  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}
