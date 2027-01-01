/**
 * @fileoverview Show search over one open catalog store: a request's filters as constraints, the
 * order of the matches, and why a search found nothing.
 * @module services/catalog/show-search
 */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { baseLanguage, normalizeLanguage } from '@/services/text/language-names.js';
import { displayTerm, titleKey } from '@/services/text/normalize.js';
import {
  expandedTerms,
  fts5All,
  fts5Any,
  fts5String,
  hasCapitalNotInTitle,
  hasUnicodeDashInTitle,
  type ParsedQuery,
  toFts5,
} from '@/services/text/query-parser.js';
import { isAlternative } from '@/services/text/spellings.js';
import type { Checkpoint } from '@/services/worker-client.js';
import { type AdditionalHits, additionalHits } from './catalan-search.js';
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
  type FacetKind,
  languageTag,
  spacingKey,
  spacingTag,
  titleHash,
} from './schema.js';
import type { Show } from './show-record.js';
import type { PageRequest, StoreReader } from './store-reader.js';

/** A title more shows than this share is generic, and naming it does not name a show. */
const MAX_SHARED_TITLES = 25;
/** At most this many exact-title matches lead page 1 in `sort: 'best'`; the rest stay in normal order. */
const MAX_PINNED_TITLES = 3;
/** Candidate ceiling when checking whether a catalog show title holds capital `NOT`. */
const MAX_NOT_TITLE_CANDIDATES = 100;
/** Catalan l·l is one word. Ordinary "el la" is never a keyboard spelling of "ella". */
const SEPARATE_L_WORDS = /[aeiouàèéíïòóúü]l\s+l[aeiouàèéíïòóúü]/iu;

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
  maxMinutes?: number;
  minEpisodes?: number;
  minMinutes?: number;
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
  alternateNames?: true;
  /** Set when `search_in !== 'author'`, the query has a lowercase `or` notice, and an exact title exists. */
  exactTitle?: true;
  expandedExclusion?: true;
  /** Set when a matching show title holds capital `NOT`, so the query ran as `ParsedQuery.asTitle`. */
  isTitle?: true;
  no_match?: NoMatch;
  shows: Show[];
  spacing?: string[];
  total: number;
  /** Set when a show's exact title holds a leading/space-preceded Unicode dash, so the dash stayed punctuation. */
  unicodeDashTitle?: true;
}

export interface SearchControls {
  checkpoint: Checkpoint;
  /** Whether there is still time to explain an empty result. */
  hasTimeToExplain(): boolean;
}

export class ShowSearch {
  readonly #store: StoreReader;
  #vocabulary: { bases: Set<string>; categories: Set<string>; languages: Set<string> } | undefined;

  constructor(store: StoreReader) {
    this.#store = store;
  }

  #resolve(request: SearchRequest, controls: SearchControls) {
    let activeQuery = request.query;
    let isTitle: true | undefined;
    let unicodeDashTitle: true | undefined;

    if (activeQuery && request.searchIn !== 'author') {
      const { notTargets, unicodeDashTargets } = activeQuery;
      const both = activeQuery.asTitle?.asUnicodeDashTitle;
      if (
        both?.title !== undefined &&
        notTargets &&
        unicodeDashTargets &&
        this.#sharing(both.title).some(
          ({ language, title }) =>
            hasCapitalNotInTitle(title, notTargets, language ?? undefined) &&
            hasUnicodeDashInTitle(title, unicodeDashTargets, language ?? undefined),
        )
      ) {
        activeQuery = both;
        isTitle = true;
        unicodeDashTitle = true;
      } else if (activeQuery.asTitle && this.#hasNotTitle(activeQuery, controls)) {
        activeQuery = activeQuery.asTitle;
        isTitle = true;
      } else if (
        activeQuery.asUnicodeDashTitle?.title !== undefined &&
        unicodeDashTargets &&
        this.#hasUnicodeDashTitle(activeQuery.asUnicodeDashTitle.title, unicodeDashTargets)
      ) {
        activeQuery = activeQuery.asUnicodeDashTitle;
        unicodeDashTitle = true;
      }
    }

    const activeRequest: SearchRequest =
      activeQuery && activeQuery !== request.query ? { ...request, query: activeQuery } : request;
    const exactTitle =
      activeRequest.searchIn !== 'author' &&
      activeQuery?.hasLowercaseOr &&
      activeQuery.title !== undefined &&
      this.#sharing(activeQuery.title).length > 0;
    const flags: Pick<
      SearchResult,
      'exactTitle' | 'isTitle' | 'unicodeDashTitle' | 'expandedExclusion'
    > = {
      ...(exactTitle && { exactTitle: true as const }),
      ...(isTitle && { isTitle }),
      ...(unicodeDashTitle && { unicodeDashTitle }),
    };

    return { activeRequest, flags };
  }

  /**
   * One page of the matching shows and their exact number.
   * @throws {McpError} `unknown_filter_value` for a category or language no show has.
   */
  search(request: SearchRequest, controls: SearchControls): SearchResult {
    const { activeRequest, flags } = this.#resolve(request, controls);
    const constraints = this.#constraints(activeRequest, controls);
    const excluded = activeRequest.query?.excludedAlternatives;
    if (excluded) {
      const aliases = [...excluded.values()].flat().filter(isAlternative);
      const { require } = toFts5(
        { groups: aliases.length ? [aliases] : [], excluded: [] },
        SEARCH_COLUMNS[activeRequest.searchIn],
      );
      if (
        require &&
        this.#store.all('SELECT rowid FROM search WHERE search MATCH ? LIMIT 1', require).length
      )
        flags.expandedExclusion = true;
    }
    const spaced = this.#includeSpacing(activeRequest, constraints, controls);
    const total = this.#count(matchSet(constraints));
    if (total === 0) {
      const noMatch = this.#explain(activeRequest, constraints, controls);
      return { total, shows: [], ...(noMatch && { no_match: noMatch }), ...flags };
    }
    const spacing = spaced.map(({ feed_id, title }) => `${title} (${feed_id})`);
    const spellingFlags = spacing.length ? { spacing } : {};
    if (activeRequest.offset >= total) return { total, shows: [], ...flags, ...spellingFlags };
    controls.checkpoint();
    const { query, sort, searchIn } = activeRequest;
    const literal =
      query?.alternatives && query.groups.length
        ? toFts5({ groups: query.groups, excluded: [] }, SEARCH_COLUMNS[searchIn]).require
        : undefined;
    const additional = constraints.find((c) => c.additional)?.additional;
    const indexed = additional
      ? constraints.map(({ additional: _, ...rest }) => rest)
      : constraints;
    const exact = literal
      ? indexed.map((c) => (c.filter === 'query' ? { ...c, require: literal } : c))
      : indexed;
    const exactSet = matchSet(exact);
    const pins = [
      ...(sort === 'best' ? this.#pinnedTitles(activeRequest, exactSet) : []),
      ...spaced.map(({ pos }) => pos),
    ];
    const indexedTotal = additional
      ? this.#count(matchSet(indexed), { except: pins })
      : total - pins.length;
    const literalTotal = literal ? this.#count(exactSet, { except: pins }) : indexedTotal;
    const alternateNames = literalTotal < indexedTotal;
    controls.checkpoint();
    let positions: number[];
    if (sort !== 'best') {
      positions = this.#sortedPage(constraints, SORT_COLUMNS[sort], activeRequest);
    } else {
      const { limit, offset } = activeRequest;
      positions = pins.slice(offset, offset + limit);
      // Each tier skips only the matches that earlier tiers did not already consume.
      let skip = Math.max(0, offset - pins.length);
      const take = (size: number, read: (page: PageRequest) => number[]) => {
        if (skip < size && positions.length < limit) {
          controls.checkpoint();
          positions.push(
            ...read({ limit: Math.min(limit - positions.length, size - skip), offset: skip }),
          );
        }
        skip = Math.max(0, skip - size);
      };
      take(literalTotal, (page) =>
        this.#indexedPage(activeRequest, exact, literalTotal, page, pins, controls.checkpoint),
      );
      if (literal && query && alternateNames) {
        const variants = [...indexed, { filter: 'literal', exclude: literal }];
        const size = indexedTotal - literalTotal;
        take(size, (page) =>
          this.#indexedPage(
            { ...activeRequest, query: expandedTerms(query) },
            variants,
            size,
            page,
            pins,
            controls.checkpoint,
          ),
        );
      }
      if (additional) {
        const filters = indexed.filter((c) => c.filter !== 'query');
        take(total - indexedTotal - pins.length, (page) =>
          this.#additionalPage(filters, additional, page, controls.checkpoint, pins),
        );
      }
    }
    controls.checkpoint();
    return {
      total,
      shows: this.#store.shows(positions),
      ...flags,
      ...spellingFlags,
      ...(alternateNames && { alternateNames: true as const }),
    };
  }

  /** Verify the full title before applying the generic cutoff. Exact pins use a separate index. */
  #includeSpacing(
    { query, searchIn }: SearchRequest,
    constraints: Constraint[],
    controls: SearchControls,
  ) {
    const selected: { pos: number; title: string; feed_id: number }[] = [];
    const raw = query?.spacing;
    if (!raw || searchIn === 'author' || SEPARATE_L_WORDS.test(raw)) return selected;
    const key = spacingKey(raw);
    const tag = tagged(fts5String(spacingTag(raw)));
    const filters = matchSet(constraints.filter(({ filter }) => filter !== 'query'));
    let from = 0;
    let count = 0;
    for (;;) {
      controls.checkpoint();
      const rows = this.#store.all<{ pos: number; title: string; feed_id: number }>(
        'SELECT s.pos,s.title,s.feed_id FROM search CROSS JOIN show s ON s.pos=search.rowid WHERE search MATCH ? AND search.rowid>CAST(? AS INTEGER) ORDER BY search.rowid LIMIT ?',
        tag,
        from,
        MAX_SHARED_TITLES + 1,
      );
      for (const row of rows) {
        from = row.pos;
        if (spacingKey(row.title) !== key) continue;
        if (++count > MAX_SHARED_TITLES) return [];
        if (selected.length === MAX_PINNED_TITLES || titleKey(row.title) === query.title) continue;
        if (SEPARATE_L_WORDS.test(row.title)) continue;
        if (this.#count(filters, { from: row.pos, to: row.pos })) selected.push(row);
      }
      if (rows.length <= MAX_SHARED_TITLES) break;
    }
    const positive = constraints.find(({ filter }) => filter === 'query');
    if (positive && selected.length) {
      const hits = positive.additional ?? {
        exact: [],
        named: [],
        positions: [],
        rejected: [],
        verified: [],
      };
      positive.additional = {
        ...hits,
        positions: [...new Set([...hits.positions, ...selected.map(({ pos }) => pos)])],
      };
    }
    return selected;
  }

  #positive(expanded: ParsedQuery, columns: string, controls: SearchControls): Constraint {
    const additional = additionalHits(this.#store, expanded, columns, controls.checkpoint);
    return {
      filter: 'query',
      ...toFts5({ groups: expanded.groups, excluded: [] }, columns),
      ...(additional?.positions.length && { additional }),
      ...(additional?.rejected.length && {
        where: { sql: `f.pos NOT IN (${LISTED})`, value: JSON.stringify(additional.rejected) },
      }),
    };
  }

  #constraints(request: SearchRequest, controls: SearchControls): Constraint[] {
    const { query, searchIn, publishedSince, addedSince, minEpisodes } = request;
    const columns = SEARCH_COLUMNS[searchIn];
    const constraints: Constraint[] = [];
    if (query && query.groups.length > 0) {
      constraints.push(this.#positive(expandedTerms(query), columns, controls));
    }
    for (const term of query?.excluded ?? []) {
      const word = query?.excludedSpellings?.get(term) ?? displayTerm(term);
      const extra =
        query &&
        additionalHits(this.#store, { ...query, groups: [[term]] }, columns, controls.checkpoint);
      constraints.push({
        ...(extra && {
          where: {
            sql: `f.pos NOT IN (${LISTED})`,
            value: JSON.stringify([...extra.positions, ...extra.verified]),
          },
        }),
        filter: word.includes(' ') ? `-"${word}"` : `-${word}`,
        ...(!query?.joined?.has(term) &&
          toFts5(
            { groups: [], excluded: [term, ...(query?.excludedAlternatives?.get(term) ?? [])] },
            columns,
          )),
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
    // Convert on the seconds side so e.g. a 4.1 minute ceiling includes 246 seconds.
    if (request.minMinutes !== undefined) {
      constraints.push({
        filter: 'min_minutes',
        where: { sql: 'f.duration_s / 60.0 >= ?', value: request.minMinutes },
      });
    }
    if (request.maxMinutes !== undefined) {
      constraints.push({
        filter: 'max_minutes',
        where: { sql: 'f.duration_s / 60.0 <= ?', value: request.maxMinutes },
      });
    }
    return constraints;
  }

  #known() {
    if (!this.#vocabulary) {
      const rows = this.#store.all<{ kind: FacetKind; value: string }>(
        'SELECT kind, value FROM facet',
      );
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
    return this.#store.get<{ n: number }>(`SELECT count(*) AS n ${sql}`, ...params).n;
  }

  /** Positions in the default order, which is the index's own: no statement here sorts. */
  #positions(set: MatchSet, { limit, offset }: PageRequest, range?: Range): number[] {
    if (limit === 0) return [];
    const { sql, params } = fromWhere(set, range);
    return this.#store
      .all<{ pos: number }>(
        `SELECT ${set.pos} AS pos ${sql} ORDER BY ${set.pos} LIMIT ? OFFSET ?`,
        ...params,
        limit,
        offset,
      )
      .map(({ pos }) => pos);
  }

  #sortedPage(
    constraints: readonly Constraint[],
    column: (typeof SORT_COLUMNS)[keyof typeof SORT_COLUMNS],
    { limit, offset }: PageRequest,
  ): number[] {
    const set = matchSet(constraints, true);
    const { sql, params } = fromWhere(set);
    return this.#store
      .all<{ pos: number }>(
        `SELECT f.pos AS pos ${sql} ORDER BY f.${column} DESC, f.pos LIMIT ? OFFSET ?`,
        ...params,
        limit,
        offset,
      )
      .map(({ pos }) => pos);
  }

  /** Inside one spelling tier, alternate title and author hits with description hits. */
  #indexedPage(
    { query, searchIn }: SearchRequest,
    constraints: readonly Constraint[],
    total: number,
    page: PageRequest,
    except: readonly number[],
    checkpoint: Checkpoint,
  ): number[] {
    const inNames =
      query && searchIn === 'all'
        ? toFts5({ groups: query.groups, excluded: [] }, 'title author').require
        : undefined;
    return inNames === undefined
      ? this.#positions(matchSet(constraints), page, { except })
      : this.#alternatingPage(constraints, inNames, page, total, except, checkpoint);
  }

  /** Within the second tier, promote whole titles and alternate names with descriptions. */
  #additionalPage(
    filters: readonly Constraint[],
    hits: AdditionalHits,
    { limit, offset }: PageRequest,
    checkpoint: Checkpoint,
    except: readonly number[],
  ): number[] {
    checkpoint();
    const included = matchSet([
      ...filters,
      {
        filter: 'query',
        where: { sql: `f.pos IN (${LISTED})`, value: JSON.stringify(hits.positions) },
      },
    ]);
    const positions = this.#positions(
      included,
      { limit: hits.positions.length, offset: 0 },
      { except },
    );
    const available = new Set(positions);
    const pinned =
      hits.exact.length > MAX_SHARED_TITLES
        ? []
        : hits.exact.filter((pos) => available.has(pos)).slice(0, MAX_PINNED_TITLES);
    const named = new Set(hits.named);
    const names: number[] = [];
    const others: number[] = [];
    for (const pos of positions) {
      if (!pinned.includes(pos)) (named.has(pos) ? names : others).push(pos);
    }
    const ordered = [...pinned];
    for (let i = 0; i < Math.max(names.length, others.length); i++) {
      const name = names[i],
        other = others[i];
      if (name !== undefined) ordered.push(name);
      if (other !== undefined) ordered.push(other);
    }
    return ordered.slice(offset, offset + limit);
  }

  /**
   * Matching shows whose whole title is the query, unless so many shows share that title
   * that it is generic. The generic cutoff counts every catalog show, filtered ones included;
   * at most the top {@link MAX_PINNED_TITLES} filtered matches are pinned in `pos` order.
   */
  #pinnedTitles({ query, searchIn }: SearchRequest, set: MatchSet): number[] {
    const title = query?.title;
    if (title === undefined || searchIn === 'author') return [];
    const sharing = this.#sharing(title);
    if (sharing.length > MAX_SHARED_TITLES) return [];
    const pinned: number[] = [];
    for (const { pos } of sharing) {
      if (this.#count(set, { from: pos, to: pos }) > 0) {
        pinned.push(pos);
        if (pinned.length === MAX_PINNED_TITLES) break;
      }
    }
    return pinned;
  }

  /** Shows with this `titleKey`, at most one more than the generic-title cutoff. */
  #sharing(title: string): { language: string | null; pos: number; title: string }[] {
    return this.#store
      .all<{ language: string | null; pos: number; title: string }>(
        'SELECT pos, title, language FROM show WHERE title_hash = ? ORDER BY pos LIMIT ?',
        titleHash(title),
        MAX_SHARED_TITLES + 1,
      )
      .filter((show) => titleKey(show.title) === title);
  }

  /**
   * Bounded check for a catalog show whose title contains capital `NOT` before the negated word(s)
   * and matches all remaining terms of `query.asTitle`.
   */
  #hasNotTitle(query: ParsedQuery, { checkpoint }: SearchControls): boolean {
    const { asTitle, notTargets } = query;
    if (!asTitle || !notTargets || notTargets.length === 0) return false;
    if (
      asTitle.title !== undefined &&
      this.#sharing(asTitle.title).some(({ language, title }) =>
        hasCapitalNotInTitle(title, notTargets, language ?? undefined),
      )
    ) {
      return true;
    }
    checkpoint();
    const required = [
      ...notTargets.map((target) => fts5String(`not ${target}`)),
      ...asTitle.groups.map((group) => fts5Any(group.map(fts5String))),
    ];
    const match = `({title} : (${fts5All(required)}))`;
    const candidates = this.#store.all<{ language: string | null; title: string }>(
      'SELECT s.title, s.language FROM search CROSS JOIN show s ON s.pos = search.rowid WHERE search MATCH ? ORDER BY search.rowid LIMIT ?',
      match,
      MAX_NOT_TITLE_CANDIDATES,
    );
    return candidates.some(({ language, title }) =>
      hasCapitalNotInTitle(title, notTargets, language ?? undefined),
    );
  }

  /** Whether an exact-title catalog show holds a leading/space-preceded Unicode dash before each target. */
  #hasUnicodeDashTitle(title: string, targets: readonly string[]): boolean {
    return this.#sharing(title).some(({ language, title: rawTitle }) =>
      hasUnicodeDashInTitle(rawTitle, targets, language ?? undefined),
    );
  }

  /**
   * A page in which two lists take turns, each in the default order: shows with every term in the
   * title or author, which go first, and the other matches. Once one list is used up, the rest of
   * the other follows. One list ranked by popularity alone buries the shows named for a subject
   * under famous ones that mention it, and names first would bury the famous ones that are about it.
   * @param total Matches outside `except`.
   */
  #alternatingPage(
    constraints: readonly Constraint[],
    inNames: string,
    { limit, offset }: PageRequest,
    total: number,
    except: readonly number[],
    checkpoint: Checkpoint,
  ): number[] {
    /** A show with every term in two of the columns has it in the three, so `inNames` replaces the query. */
    const named = matchSet(
      constraints.map((constraint) =>
        constraint.filter === 'query' ? { ...constraint, require: inNames } : constraint,
      ),
    );
    const others = matchSet([...constraints, { filter: 'query', exclude: inNames }]);
    const namedTotal = this.#count(named, { except });
    /** How many of the first `places` places go to a show named for the query. */
    const namedAmong = (places: number) =>
      Math.max(places - (total - namedTotal), Math.min(Math.ceil(places / 2), namedTotal));
    const end = Math.min(offset + limit, total);
    const read = (set: MatchSet, from: number, to: number) => {
      checkpoint();
      return this.#positions(set, { limit: to - from, offset: from }, { except }).values();
    };
    const nextNamed = read(named, namedAmong(offset), namedAmong(end));
    const nextOther = read(others, offset - namedAmong(offset), end - namedAmong(end));
    return Array.from({ length: end - offset }, (_, i) => {
      const place = offset + i;
      return namedAmong(place + 1) > namedAmong(place) ? nextNamed : nextOther;
    }).flatMap((list) => list.next().value ?? []);
  }

  /** Up to 40 more counts, so it is given up whole once the call has no time left for it. */
  #explain(
    request: SearchRequest,
    constraints: readonly Constraint[],
    controls: SearchControls,
  ): NoMatch | undefined {
    const { query, searchIn } = request;
    const { checkpoint, hasTimeToExplain } = controls;
    const columns = SEARCH_COLUMNS[searchIn];
    const filters = constraints
      .filter(({ filter }) => filter !== 'query')
      .map((dropped) => ({
        filter: dropped.filter,
        constraints: constraints.filter((constraint) => constraint !== dropped),
      }));
    const report: NoMatch = { words: [], without_filter: [] };
    if (query)
      for (const term of new Set(query.groups.flat())) {
        checkpoint();
        if (!hasTimeToExplain()) return;
        const group = [term, ...(query.alternatives?.get(term) ?? [])];
        const alone = this.#positive({ ...query, groups: [group] }, columns, controls);
        report.words.push({
          word: query.dotted?.get(term) ?? displayTerm(term),
          matches: this.#count(matchSet([alone])),
        });
      }
    for (const { filter, constraints: remaining } of filters) {
      checkpoint();
      if (!hasTimeToExplain()) return;
      const retry = remaining.map((c) => ({ ...c }));
      this.#includeSpacing(request, retry, controls);
      report.without_filter.push({ filter, matches: this.#count(matchSet(retry)) });
    }
    if (query && searchIn !== 'all') {
      checkpoint();
      if (!hasTimeToExplain()) return;
      const wider = { ...request, searchIn: 'all' as const };
      const { activeRequest } =
        searchIn === 'author' ? this.#resolve(wider, controls) : { activeRequest: wider };
      if (!hasTimeToExplain()) return;
      const wide = this.#constraints(activeRequest, controls);
      this.#includeSpacing(activeRequest, wide, controls);
      report.without_filter.push({
        filter: 'search_in',
        matches: this.#count(matchSet(wide)),
      });
    }
    return hasTimeToExplain() ? report : undefined;
  }
}
