/**
 * @fileoverview The catalog store's read side: search, lookup, connections and value lists
 * over one open database. A plain synchronous class, run by the catalog worker and tested
 * directly. A running SQLite statement cannot be interrupted, so the work is split into
 * short ones with a checkpoint between them.
 * @module services/catalog/catalog-queries
 */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { baseLanguage, normalizeLanguage } from '@/services/text/language-names.js';
import { displayTerm, foldKey } from '@/services/text/normalize.js';
import {
  fts5All,
  fts5Any,
  fts5String,
  type ParsedQuery,
  toFts5,
} from '@/services/text/query-parser.js';
import type { Checkpoint } from '@/services/worker-client.js';
import {
  type Constraint,
  fromWhere,
  LISTED,
  type MatchSet,
  matchSet,
  type Range,
  tagged,
} from './match-set.js';
import {
  CLEAN_TAG,
  categoryKey,
  categoryTag,
  encodeGuid,
  type FacetKind,
  type LookalikeLabel,
  languageTag,
  splitCategories,
  titleHash,
  urlHash,
  urlKey,
} from './schema.js';
import {
  dayOrNull,
  present,
  RELATED_COLUMNS,
  type RelatedRow,
  type RelatedShow,
  SHOW_COLUMNS,
  type Show,
  type ShowRow,
  toRelatedShow,
  toShow,
} from './show-record.js';
import type { ShowReference } from './show-reference.js';
import type { SqliteDatabase, SqliteStatement, SqliteValue } from './sqlite.js';

/** A title more shows than this share is generic, and naming it does not name a show. */
const MAX_PINNED_TITLES = 25;

/** Further feeds listed for one identifier: one GUID is shared by 6,330. */
const MAX_OTHER_MATCHES = 25;

/** Apple category names whose words the catalog spells another way. */
const CATEGORY_WORDS = new Map([
  ['sciences', 'science'],
  ['tech', 'technology'],
]);

const SEARCH_COLUMNS = {
  all: 'title author description',
  title: 'title',
  author: 'author',
} as const;
export type SearchField = keyof typeof SEARCH_COLUMNS;

const SORT_COLUMNS = {
  newest_episode: 'newest',
  recently_added: 'added',
  most_recommended: 'recommended_by',
} as const;
export type SearchSort = 'best' | keyof typeof SORT_COLUMNS;

/** A search. Dates are Unix seconds, and a list may be empty. */
export interface SearchRequest {
  addedSince?: number;
  categories: readonly string[];
  excludeCategories: readonly string[];
  excludeExplicit: boolean;
  languages: readonly string[];
  limit: number;
  minEpisodes?: number;
  offset: number;
  publishedSince?: number;
  query?: ParsedQuery;
  searchIn: SearchField;
  sort: SearchSort;
}

/** Why a search found nothing: each term on its own, and the total without each filter. */
export interface NoMatch {
  without_filter: { filter: string; matches: number }[];
  words: { matches: number; word: string }[];
}

export interface SearchResult {
  no_match?: NoMatch;
  shows: Show[];
  total: number;
}

/** The shows one reference names, best-ranked first. */
export type ShowLookup =
  | { found: false }
  | {
      found: true;
      matched_by: 'apple_id' | 'feed_id' | 'feed_url' | 'podcast_guid';
      other_match_count?: number;
      other_matches?: Pick<Show, 'author' | 'feed_id' | 'newest_episode' | 'title'>[];
      show: Show;
    };

/** One page of a list, with the length of the whole. */
export interface ShowList<Row> {
  shows: Row[];
  total: number;
}

/** Shows recommended by the podcasters who recommend an input. */
export type AlsoRecommendedShow = RelatedShow & {
  recommenders: Pick<Show, 'feed_id' | 'title'>[];
  shared_recommenders: number;
  shared_with: number[];
};

/** Another feed that carries the same episodes, as the source labels the pair. */
export type OtherFeed = RelatedShow &
  Pick<Show, 'added'> & {
    confidence: number;
    label: LookalikeLabel;
    /** Absent where the dates of the two feeds speak against the source's choice. */
    likely_original?: 'other_feed' | 'this_show';
  };

export type ShowConnections =
  | { found: false }
  | (Pick<Show, 'added' | 'categories' | 'feed_id' | 'language' | 'title'> & {
      found: true;
      other_feeds: ShowList<OtherFeed>;
      recommending_shows: ShowList<RelatedShow>;
      recommended_shows: ShowList<RelatedShow>;
    });

export interface RelatedShows {
  also_recommended: ShowList<AlsoRecommendedShow>;
  /** One per reference, in order. */
  inputs: ShowConnections[];
}

export interface FacetPage {
  rows: { shows: number; value: string }[];
  total: number;
}

/** A page of a list. */
export interface PageRequest {
  limit: number;
  offset: number;
}

export interface SearchControls {
  checkpoint: Checkpoint;
  /** Whether there is still time to explain an empty result. */
  hasTimeToExplain(): boolean;
}

export class CatalogQueries {
  readonly #db: SqliteDatabase;
  /** Bounded by the shapes of query this file can write. */
  readonly #statements = new Map<string, SqliteStatement>();
  #vocabulary: { bases: Set<string>; categories: Set<string>; languages: Set<string> } | undefined;

  constructor(db: SqliteDatabase) {
    this.#db = db;
  }

  /**
   * One page of the matching shows and their exact number.
   * @throws {McpError} `unknown_filter_value` for a category or language no show has.
   */
  search(request: SearchRequest, controls: SearchControls): SearchResult {
    const constraints = this.#constraints(request);
    const total = this.#count(matchSet(constraints));
    if (total === 0) {
      const noMatch = this.#explain(request, constraints, controls);
      return { total, shows: [], ...(noMatch && { no_match: noMatch }) };
    }
    if (request.offset >= total) return { total, shows: [] };
    controls.checkpoint();
    const positions =
      request.sort === 'best'
        ? this.#bestPage(request, constraints, total, controls)
        : this.#sortedPage(constraints, SORT_COLUMNS[request.sort], request);
    controls.checkpoint();
    return { total, shows: this.#shows(positions) };
  }

  /** The shows each reference names. */
  lookup(references: readonly ShowReference[]): ShowLookup[] {
    const matches = references.map((reference) => this.#resolve(reference));
    const best = [...new Set(matches.flatMap(({ positions }) => positions.slice(0, 1)))];
    const shows = new Map(this.#shows(best).map((show, index) => [best[index], show]));
    const others = this.#related(
      matches.flatMap(({ positions }) => positions.slice(1, MAX_OTHER_MATCHES + 1)),
    );
    return matches.map(({ matchedBy, positions: [first, ...rest] }) => {
      const show = shows.get(first);
      if (!show || !matchedBy) return { found: false };
      return {
        found: true,
        matched_by: matchedBy,
        show,
        ...(rest.length > 0 && {
          other_match_count: rest.length,
          other_matches: rest.slice(0, MAX_OTHER_MATCHES).flatMap((pos) => {
            const row = others.get(pos);
            return row
              ? {
                  feed_id: row.feed_id,
                  ...present({
                    title: row.title,
                    author: row.author,
                    newest_episode: dayOrNull(row.newest),
                  }),
                }
              : [];
          }),
        }),
      };
    });
  }

  /** What recommends, is recommended by, or duplicates each show, and what their recommenders share. */
  related(
    references: readonly ShowReference[],
    page: PageRequest,
    checkpoint: Checkpoint,
  ): RelatedShows {
    const positions = references.map((reference) => this.#resolve(reference).positions[0]);
    const rows = this.#related(positions.filter((pos) => pos !== undefined));
    const feedIds = [...new Set([...rows.values()].map((row) => row.feed_id))];
    const alsoRecommended = this.#alsoRecommended(feedIds, page);
    return {
      also_recommended: alsoRecommended,
      inputs: positions.map((pos) => {
        const row = pos === undefined ? undefined : rows.get(pos);
        if (!row) return { found: false };
        checkpoint();
        return {
          found: true,
          feed_id: row.feed_id,
          ...present({ title: row.title, added: dayOrNull(row.added) }),
          categories: splitCategories(row.categories),
          ...present({ language: row.language }),
          recommending_shows: this.#recommendations('target', 'source', row.feed_id, page),
          recommended_shows: this.#recommendations('source', 'target', row.feed_id, page),
          other_feeds: this.#otherFeeds(row.feed_id, page),
        };
      }),
    };
  }

  /** The values a filter accepts, those with the most shows first. */
  facets(kind: FacetKind, { limit, offset }: PageRequest): FacetPage {
    const total = this.#get<{ n: number }>(
      'SELECT count(*) AS n FROM facet WHERE kind = ?',
      kind,
    ).n;
    return {
      total,
      rows:
        offset >= total
          ? []
          : this.#all<{ shows: number; value: string }>(
              'SELECT value, shows FROM facet WHERE kind = ? ORDER BY shows DESC, value LIMIT ? OFFSET ?',
              kind,
              limit,
              offset,
            ).map(({ value, shows }) => ({ value, shows })),
    };
  }

  #prepare(sql: string): SqliteStatement {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.#db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  #all<Row>(sql: string, ...params: SqliteValue[]): Row[] {
    return this.#prepare(sql).all<Row>(...params);
  }

  /** The row of a query that always has one. */
  #get<Row>(sql: string, ...params: SqliteValue[]): Row {
    const row = this.#prepare(sql).get<Row>(...params);
    if (row === undefined) throw new Error(`The catalog store has no row for: ${sql}`);
    return row;
  }

  #constraints(request: SearchRequest): Constraint[] {
    const { query, searchIn, publishedSince, addedSince, minEpisodes } = request;
    const columns = SEARCH_COLUMNS[searchIn];
    const constraints: Constraint[] = [];
    if (query && query.groups.length > 0) {
      constraints.push({
        filter: 'query',
        ...toFts5({ groups: query.groups, excluded: [] }, columns),
      });
    }
    for (const term of query?.excluded ?? []) {
      const word = displayTerm(term);
      constraints.push({
        filter: word.includes(' ') ? `-"${word}"` : `-${word}`,
        ...toFts5({ groups: [], excluded: [term] }, columns),
      });
    }
    if (request.categories.length > 0) {
      constraints.push({
        filter: 'categories',
        require: this.#categories('categories', request.categories),
      });
    }
    if (request.excludeCategories.length > 0) {
      constraints.push({
        filter: 'exclude_categories',
        exclude: this.#categories('exclude_categories', request.excludeCategories),
      });
    }
    if (request.languages.length > 0) {
      constraints.push({ filter: 'languages', require: this.#languages(request.languages) });
    }
    if (request.excludeExplicit) {
      constraints.push({ filter: 'exclude_explicit', require: tagged(fts5String(CLEAN_TAG)) });
    }
    if (publishedSince !== undefined) {
      constraints.push({
        filter: 'published_since',
        where: { sql: 'f.newest >= ?', value: publishedSince },
      });
    }
    if (addedSince !== undefined) {
      constraints.push({
        filter: 'added_since',
        where: { sql: 'f.added >= ?', value: addedSince },
      });
    }
    if (minEpisodes !== undefined) {
      constraints.push({
        filter: 'min_episodes',
        where: { sql: 'f.episodes >= ?', value: minEpisodes },
      });
    }
    return constraints;
  }

  #known() {
    if (!this.#vocabulary) {
      const rows = this.#all<{ kind: FacetKind; value: string }>('SELECT kind, value FROM facet');
      const values = (kind: FacetKind) =>
        rows.filter((row) => row.kind === kind).map((row) => row.value);
      const languages = values('language');
      this.#vocabulary = {
        categories: new Set(values('category').map(categoryKey)),
        languages: new Set(languages),
        bases: new Set(languages.flatMap((language) => baseLanguage(language) ?? [])),
      };
    }
    return this.#vocabulary;
  }

  /** Shows in any of the categories. A name the catalog does not hold whole needs all of its words. */
  #categories(field: string, names: readonly string[]): string {
    const { categories } = this.#known();
    const alternatives = names.map((name) => {
      if (categories.has(categoryKey(name))) return fts5String(categoryTag(name));
      const words = name
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word && word !== 'and' && word !== 'for')
        .map((word) => CATEGORY_WORDS.get(word) ?? word);
      const unknown = words.find((word) => !categories.has(word));
      if (words.length === 0 || unknown !== undefined) {
        throw validationError(
          words.length > 1
            ? `${field} holds "${name}", which needs the category "${unknown}", and no show in the catalog has that one.`
            : `${field} holds "${name}", and no show in the catalog has that category.`,
          { reason: 'unknown_filter_value', field, value: name },
        );
      }
      return fts5All(words.map((word) => fts5String(categoryTag(word))));
    });
    return tagged(`(${fts5Any(alternatives)})`);
  }

  #languages(values: readonly string[]): string {
    const { bases, languages } = this.#known();
    const alternatives = values.map((value) => {
      const language = normalizeLanguage(value);
      if (!languages.has(language) && !bases.has(language)) {
        throw validationError(
          `languages holds "${value}", and no show in the catalog has that language tag.`,
          { reason: 'unknown_filter_value', field: 'languages', value },
        );
      }
      return fts5String(languageTag(language));
    });
    return tagged(`(${fts5Any(alternatives)})`);
  }

  #count(set: MatchSet, range?: Range): number {
    const { sql, params } = fromWhere(set, range);
    return this.#get<{ n: number }>(`SELECT count(*) AS n ${sql}`, ...params).n;
  }

  /** Positions in the default order, which is the index's own: no statement here sorts. */
  #positions(set: MatchSet, { limit, offset }: PageRequest, range?: Range): number[] {
    const { sql, params } = fromWhere(set, range);
    return this.#all<{ pos: number }>(
      `SELECT ${set.pos} AS pos ${sql} ORDER BY ${set.pos} LIMIT ? OFFSET ?`,
      ...params,
      limit,
      offset,
    ).map(({ pos }) => pos);
  }

  #sortedPage(
    constraints: readonly Constraint[],
    column: (typeof SORT_COLUMNS)[keyof typeof SORT_COLUMNS],
    { limit, offset }: PageRequest,
  ): number[] {
    const set = matchSet(constraints, true);
    const { sql, params } = fromWhere(set);
    return this.#all<{ pos: number }>(
      `SELECT f.pos AS pos ${sql} ORDER BY f.${column} DESC, f.pos LIMIT ? OFFSET ?`,
      ...params,
      limit,
      offset,
    ).map(({ pos }) => pos);
  }

  /** The default order: exact titles, then the ranking, with title and author matches ahead inside each rank. */
  #bestPage(
    request: SearchRequest,
    constraints: readonly Constraint[],
    total: number,
    { checkpoint }: SearchControls,
  ): number[] {
    const { limit, offset, query, searchIn } = request;
    const set = matchSet(constraints);
    const pinned = this.#pinnedTitles(request, set);
    const page = pinned.slice(offset, offset + limit);
    const skip = Math.max(0, offset - pinned.length);
    if (page.length === limit || skip >= total - pinned.length) return page;
    const rest = { limit: limit - page.length, offset: skip };
    checkpoint();
    const tier =
      query && searchIn === 'all'
        ? toFts5({ groups: query.groups, excluded: [] }, 'title author').require
        : undefined;
    return [
      ...page,
      ...(tier === undefined
        ? this.#positions(set, rest, { except: pinned })
        : this.#tieredPage(constraints, tier, rest, pinned, checkpoint)),
    ];
  }

  /**
   * Matching shows whose whole title is the query, unless so many shows share that title
   * that it is generic. The limit counts every show, the filtered ones included.
   */
  #pinnedTitles({ query, searchIn }: SearchRequest, set: MatchSet): number[] {
    const title = query?.title;
    if (title === undefined || searchIn === 'author') return [];
    const sharing = this.#all<{ pos: number; title: string }>(
      'SELECT pos, title FROM show WHERE title_hash = ? ORDER BY pos LIMIT ?',
      titleHash(title),
      MAX_PINNED_TITLES + 1,
    ).filter((show) => foldKey(show.title) === title);
    if (sharing.length > MAX_PINNED_TITLES) return [];
    return sharing
      .map(({ pos }) => pos)
      .filter((pos) => this.#count(set, { from: pos, to: pos }) > 0);
  }

  /**
   * A page across rank groups, inside which popularity and recommendations are constant.
   * Each group is read in two passes, both in index order: shows with every term in the
   * title or author, then the rest. Neither pass sorts, whatever the group holds.
   */
  #tieredPage(
    constraints: readonly Constraint[],
    tier: string,
    { limit, offset }: PageRequest,
    except: readonly number[],
    checkpoint: Checkpoint,
  ): number[] {
    const set = matchSet(constraints);
    /** A show with every term in two of the columns has it in the three, so `tier` replaces the query. */
    const leading = matchSet(
      constraints.map((constraint) =>
        constraint.filter === 'query' ? { filter: 'query', require: tier } : constraint,
      ),
    );
    const trailing = matchSet([...constraints, { filter: 'query', exclude: tier }]);
    const page: number[] = [];
    let [next] = this.#positions(set, { limit: 1, offset }, { except });
    let isFirstGroup = true;
    while (next !== undefined && page.length < limit) {
      checkpoint();
      const group = this.#get<{ first: number; last: number }>(
        'SELECT first, last FROM rank_group WHERE first <= ? ORDER BY first DESC LIMIT 1',
        next,
      );
      const range = { from: group.first, to: group.last, except };
      const skip = isFirstGroup ? this.#count(set, { ...range, to: next - 1 }) : 0;
      const led = skip > 0 ? this.#count(leading, range) : 0;
      if (skip === 0 || skip < led) {
        page.push(...this.#positions(leading, { limit: limit - page.length, offset: skip }, range));
      }
      if (page.length < limit) {
        page.push(
          ...this.#positions(
            trailing,
            { limit: limit - page.length, offset: Math.max(0, skip - led) },
            range,
          ),
        );
      }
      isFirstGroup = false;
      [next] =
        page.length < limit
          ? this.#positions(set, { limit: 1, offset: 0 }, { from: group.last + 1, except })
          : [];
    }
    return page;
  }

  /** Up to 40 more counts, so it is given up whole once the call has no time left for it. */
  #explain(
    { query, searchIn }: SearchRequest,
    constraints: readonly Constraint[],
    { checkpoint, hasTimeToExplain }: SearchControls,
  ): NoMatch | undefined {
    const columns = SEARCH_COLUMNS[searchIn];
    const words = [...new Set(query?.groups.flat())].map((term) => ({
      word: displayTerm(term),
      constraints: [
        { filter: 'query', ...toFts5({ groups: [[term]], excluded: [] }, columns) },
      ] as Constraint[],
    }));
    const filters = constraints
      .filter(({ filter }) => filter !== 'query')
      .map((dropped) => ({
        filter: dropped.filter,
        constraints: constraints.filter((constraint) => constraint !== dropped),
      }));
    if (query && searchIn !== 'all') {
      filters.push({
        filter: 'search_in',
        constraints: constraints.map((constraint) =>
          constraint.filter === 'query'
            ? {
                filter: 'query',
                ...toFts5({ groups: query.groups, excluded: [] }, SEARCH_COLUMNS.all),
              }
            : constraint,
        ),
      });
    }
    const report: NoMatch = { words: [], without_filter: [] };
    for (const { word, constraints: alone } of words) {
      checkpoint();
      if (!hasTimeToExplain()) return;
      report.words.push({ word, matches: this.#count(matchSet(alone)) });
    }
    for (const { filter, constraints: remaining } of filters) {
      checkpoint();
      if (!hasTimeToExplain()) return;
      report.without_filter.push({ filter, matches: this.#count(matchSet(remaining)) });
    }
    return hasTimeToExplain() ? report : undefined;
  }

  /** Whole records, in the order of the positions given. */
  #shows(positions: readonly number[]): Show[] {
    const rows = this.#all<ShowRow>(
      `SELECT ${SHOW_COLUMNS} FROM json_each(?) j CROSS JOIN show s ON s.pos = j.value CROSS JOIN facts f ON f.pos = s.pos ORDER BY j.key`,
      JSON.stringify(positions),
    );
    const copies = this.#originals(rows.map((row) => row.feed_id));
    return rows.map((row) => toShow(row, copies.get(row.feed_id)));
  }

  /** For each feed labeled a copy, the original of its most confident pair that names one. */
  #originals(feedIds: readonly number[]): Map<number, NonNullable<Show['copy_of']>> {
    const originals = new Map<number, NonNullable<Show['copy_of']>>();
    for (const row of this.#all<{
      confidence: number;
      copy: number;
      feed_id: number;
      title: string | null;
    }>(
      `SELECT l.b AS copy, l.confidence, s.feed_id, s.title FROM json_each(?) j CROSS JOIN lookalike l ON l.b = j.value CROSS JOIN show s ON s.feed_id = l.a WHERE l.label = 'copy' AND l.a_is_original = 1 ORDER BY l.confidence DESC, s.pos`,
      JSON.stringify(feedIds),
    )) {
      if (originals.has(row.copy)) continue;
      originals.set(row.copy, {
        feed_id: row.feed_id,
        ...present({ title: row.title }),
        confidence: row.confidence,
      });
    }
    return originals;
  }

  /** Short records by position. */
  #related(positions: readonly number[]): Map<number, RelatedRow> {
    return new Map(
      this.#all<RelatedRow>(
        `SELECT ${RELATED_COLUMNS} FROM json_each(?) j CROSS JOIN show s ON s.pos = j.value CROSS JOIN facts f ON f.pos = s.pos`,
        JSON.stringify(positions),
      ).map((row) => [row.pos, row]),
    );
  }

  #resolve(reference: ShowReference): {
    matchedBy?: Exclude<ShowReference['kind'], 'unrecognized'>;
    positions: number[];
  } {
    if (reference.kind === 'unrecognized') return { positions: [] };
    return { matchedBy: reference.kind, positions: this.#positionsOf(reference) };
  }

  #positionsOf(reference: Exclude<ShowReference, { kind: 'unrecognized' }>): number[] {
    const by = (column: 'apple_id' | 'feed_id' | 'guid', value: SqliteValue) =>
      this.#all<{ pos: number }>(
        `SELECT pos FROM show WHERE ${column} = ? ORDER BY pos`,
        value,
      ).map(({ pos }) => pos);
    switch (reference.kind) {
      case 'apple_id':
        return by('apple_id', reference.appleId);
      case 'feed_id':
        return by('feed_id', reference.feedId);
      case 'podcast_guid':
        return by('guid', encodeGuid(reference.guid));
      case 'feed_url': {
        const matches = this.#byUrl(reference.url);
        const query = reference.url.indexOf('?');
        return matches.length > 0 || query === -1
          ? matches
          : this.#byUrl(reference.url.slice(0, query));
      }
    }
  }

  /** Shows at an address: those whose feed is there now, then those whose feed began there. */
  #byUrl(url: string): number[] {
    const key = urlKey(url);
    const rows = this.#all<{ feed_url: string; original_url: string | null; pos: number }>(
      'SELECT s.pos, s.feed_url, s.original_url FROM url_key u CROSS JOIN show s ON s.pos = u.pos WHERE u.hash = ? ORDER BY s.pos',
      urlHash(url),
    );
    const current = rows.filter((row) => urlKey(row.feed_url) === key);
    const former = rows.filter(
      (row) =>
        !current.includes(row) && row.original_url !== null && urlKey(row.original_url) === key,
    );
    return [...current, ...former].map(({ pos }) => pos);
  }

  #alsoRecommended(
    feedIds: readonly number[],
    { limit, offset }: PageRequest,
  ): ShowList<AlsoRecommendedShow> {
    const inputs = JSON.stringify(feedIds);
    const ranked = this.#all<{ feed_id: number; pos: number; shared: number }>(
      `SELECT o.target AS feed_id, s.pos, count(DISTINCT r.author) AS shared FROM recommendation r JOIN recommendation o ON o.source = r.source JOIN show s ON s.feed_id = o.target WHERE r.target IN (${LISTED}) AND o.target NOT IN (${LISTED}) GROUP BY o.target ORDER BY shared DESC, s.pos`,
      inputs,
      inputs,
    );
    const page = ranked.slice(offset, offset + limit);
    const rows = this.#related(page.map(({ pos }) => pos));
    const links = this.#all<{
      input: number;
      source: number;
      source_title: string | null;
      target: number;
    }>(
      `SELECT o.target, r.source, r.target AS input, s.title AS source_title FROM recommendation r JOIN recommendation o ON o.source = r.source JOIN show s ON s.feed_id = r.source WHERE r.target IN (${LISTED}) AND o.target IN (${LISTED}) ORDER BY s.pos`,
      inputs,
      JSON.stringify(page.map(({ feed_id }) => feed_id)),
    );
    const linksByTarget = Map.groupBy(links, ({ target }) => target);
    return {
      total: ranked.length,
      shows: page.flatMap(({ feed_id: feedId, pos, shared }) => {
        const row = rows.get(pos);
        if (!row) return [];
        const connecting = linksByTarget.get(feedId) ?? [];
        const recommenders = new Map(
          connecting.map(({ source, source_title: title }) => [
            source,
            { feed_id: source, ...present({ title }) },
          ]),
        );
        const sharedWith = new Set(connecting.map(({ input }) => input));
        return {
          ...toRelatedShow(row),
          shared_recommenders: shared,
          shared_with: feedIds.filter((id) => sharedWith.has(id)),
          recommenders: [...recommenders.values()],
        };
      }),
    };
  }

  /** The feeds on the other end of a show's recommendations, most popular first. */
  #recommendations(
    own: 'source' | 'target',
    other: 'source' | 'target',
    feedId: number,
    { limit, offset }: PageRequest,
  ): ShowList<RelatedShow> {
    const { n: total } = this.#get<{ n: number }>(
      `SELECT count(*) AS n FROM recommendation WHERE ${own} = ?`,
      feedId,
    );
    if (offset >= total) return { total, shows: [] };
    return {
      total,
      shows: this.#all<RelatedRow>(
        `SELECT ${RELATED_COLUMNS} FROM recommendation r CROSS JOIN show s ON s.feed_id = r.${other} CROSS JOIN facts f ON f.pos = s.pos WHERE r.${own} = ? ORDER BY s.pos LIMIT ? OFFSET ?`,
        feedId,
        limit,
        offset,
      ).map(toRelatedShow),
    };
  }

  /** Feeds the source pairs with this one, most confident first. It lists the likely original as `a`. */
  #otherFeeds(feedId: number, { limit, offset }: PageRequest): ShowList<OtherFeed> {
    const { n: total } = this.#get<{ n: number }>(
      'SELECT (SELECT count(*) FROM lookalike WHERE a = ?) + (SELECT count(*) FROM lookalike WHERE b = ?) AS n',
      feedId,
      feedId,
    );
    if (offset >= total) return { total, shows: [] };
    const rows = this.#all<
      RelatedRow &
        Pick<OtherFeed, 'confidence' | 'label'> & {
          likely_original: NonNullable<OtherFeed['likely_original']> | null;
        }
    >(
      `SELECT ${RELATED_COLUMNS}, l.label, l.confidence, l.likely_original FROM (SELECT b AS other, label, confidence, iif(a_is_original, 'this_show', NULL) AS likely_original FROM lookalike WHERE a = ? UNION ALL SELECT a, label, confidence, iif(a_is_original, 'other_feed', NULL) FROM lookalike WHERE b = ?) l CROSS JOIN show s ON s.feed_id = l.other CROSS JOIN facts f ON f.pos = s.pos ORDER BY l.confidence DESC, s.pos LIMIT ? OFFSET ?`,
      feedId,
      feedId,
      limit,
      offset,
    );
    return {
      total,
      shows: rows.map((row) => ({
        ...toRelatedShow(row),
        ...present({ added: dayOrNull(row.added) }),
        label: row.label,
        confidence: row.confidence,
        ...present({ likely_original: row.likely_original }),
      })),
    };
  }
}
