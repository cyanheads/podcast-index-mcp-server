/**
 * @fileoverview Every question the catalog worker answers from one open store: search, lookup,
 * connections and value lists. A plain synchronous class, tested directly. A running SQLite
 * statement cannot be interrupted, so the work is split into short ones with a checkpoint
 * between them.
 * @module services/catalog/catalog-queries
 */

import type { Checkpoint } from '@/services/worker-client.js';
import { LISTED } from './match-set.js';
import {
  encodeGuid,
  type FacetKind,
  type LookalikeLabel,
  splitCategories,
  urlHash,
  urlKey,
} from './schema.js';
import {
  dayOrNull,
  present,
  RELATED_COLUMNS,
  type RelatedRow,
  type RelatedShow,
  type Show,
  toRelatedShow,
} from './show-record.js';
import type { ShowReference } from './show-reference.js';
import {
  type SearchControls,
  type SearchRequest,
  type SearchResult,
  ShowSearch,
} from './show-search.js';
import type { SqliteDatabase, SqliteValue } from './sqlite.js';
import { type PageRequest, StoreReader } from './store-reader.js';

/** Further feeds listed for one identifier: one GUID is shared by 6,330. */
const MAX_OTHER_MATCHES = 25;

/** A suggestion only. The caller's reference still failed to resolve. */
export type Replacement = Pick<Show, 'feed_id' | 'title'>;

type ShowMiss = { found: false; replacement?: Replacement };

/** The shows one reference names, best-ranked first. */
export type ShowLookup =
  | ShowMiss
  | {
      found: true;
      matched_by: 'apple_id' | 'feed_id' | 'feed_url' | 'podcast_guid';
      next_other_offset?: number;
      other_match_count?: number;
      other_matches?: Pick<
        Show,
        'author' | 'episodes_as_of' | 'feed_id' | 'newest_episode' | 'newest_duration_s' | 'title'
      >[];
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
  | ShowMiss
  | (Pick<Show, 'added' | 'categories' | 'feed_id' | 'language' | 'title'> & {
      found: true;
      other_match_count?: number;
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

export class CatalogQueries {
  readonly #search: ShowSearch;
  readonly #store: StoreReader;

  constructor(db: SqliteDatabase) {
    this.#store = new StoreReader(db);
    this.#search = new ShowSearch(this.#store);
  }

  /**
   * One page of the matching shows and their exact number.
   * @throws {McpError} `unknown_filter_value` for a category or language no show has.
   */
  search(request: SearchRequest, controls: SearchControls): SearchResult {
    return this.#search.search(request, controls);
  }

  /** The shows each reference names. */
  lookup(references: readonly ShowReference[], otherOffset = 0): ShowLookup[] {
    const start = 1 + otherOffset;
    const matches = references.map((reference) => {
      const { matchedBy, positions } = this.#resolve(reference);
      return {
        matchedBy,
        first: positions[0],
        count: positions.length - 1,
        page: positions.slice(start, start + MAX_OTHER_MATCHES),
      };
    });
    const best = [...new Set(matches.map(({ first }) => first).filter((pos) => pos !== undefined))];
    const shows = new Map(this.#store.shows(best).map((show, index) => [best[index], show]));
    const others = this.#store.related(matches.flatMap(({ page }) => page));
    return matches.map(({ matchedBy, first, count, page }, index) => {
      const show = shows.get(first);
      if (!show || !matchedBy) return this.#miss(references[index]);
      const next = otherOffset + page.length;
      return {
        found: true,
        matched_by: matchedBy,
        show,
        ...(count > 0 && {
          other_match_count: count,
          ...(next < count && { next_other_offset: next }),
          other_matches: page.flatMap((pos) => {
            const row = others.get(pos);
            return row
              ? {
                  feed_id: row.feed_id,
                  ...present({
                    title: row.title,
                    author: row.author,
                    newest_episode: dayOrNull(row.newest),
                    newest_duration_s: row.duration_s,
                    episodes_as_of: dayOrNull(row.as_of),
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
    const matches = references.map((reference) => {
      const { positions } = this.#resolve(reference);
      return { pos: positions[0], count: positions.length - 1 };
    });
    const rows = this.#store.related(
      matches.map(({ pos }) => pos).filter((pos) => pos !== undefined),
    );
    const feedIds = [...new Set([...rows.values()].map((row) => row.feed_id))];
    const alsoRecommended = this.#alsoRecommended(feedIds, page);
    return {
      also_recommended: alsoRecommended,
      inputs: matches.map(({ pos, count }, index) => {
        const row = pos === undefined ? undefined : rows.get(pos);
        if (!row) return this.#miss(references[index]);
        checkpoint();
        return {
          found: true,
          feed_id: row.feed_id,
          ...(count > 0 && { other_match_count: count }),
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
    const total = this.#store.get<{ n: number }>(
      'SELECT count(*) AS n FROM facet WHERE kind = ?',
      kind,
    ).n;
    return {
      total,
      rows:
        offset >= total
          ? []
          : this.#store
              .all<{ shows: number; value: string }>(
                'SELECT value, shows FROM facet WHERE kind = ? ORDER BY shows DESC, value LIMIT ? OFFSET ?',
                kind,
                limit,
                offset,
              )
              .map(({ value, shows }) => ({ value, shows })),
    };
  }

  #miss(reference: ShowReference | undefined): ShowMiss {
    if (reference?.kind !== 'feed_id') return { found: false };
    const [row] = this.#store.all<{ feed_id: number; title: string | null }>(
      'SELECT s.feed_id, s.title FROM replacement r JOIN show s ON s.feed_id = r.target WHERE r.retired = ?',
      reference.feedId,
    );
    return row
      ? { found: false, replacement: { feed_id: row.feed_id, ...present({ title: row.title }) } }
      : { found: false };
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
      this.#store
        .all<{ pos: number }>(`SELECT pos FROM show WHERE ${column} = ? ORDER BY pos`, value)
        .map(({ pos }) => pos);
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
    const rows = this.#store.all<{ feed_url: string; original_url: string | null; pos: number }>(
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
    const ranked = this.#store.all<{ feed_id: number; pos: number; shared: number }>(
      `SELECT o.target AS feed_id, s.pos, count(DISTINCT r.author) AS shared FROM recommendation r JOIN recommendation o ON o.source = r.source JOIN show s ON s.feed_id = o.target WHERE r.target IN (${LISTED}) AND o.target NOT IN (${LISTED}) GROUP BY o.target ORDER BY shared DESC, s.pos`,
      inputs,
      inputs,
    );
    const page = ranked.slice(offset, offset + limit);
    const rows = this.#store.related(page.map(({ pos }) => pos));
    const links = this.#store.all<{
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
    const { n: total } = this.#store.get<{ n: number }>(
      `SELECT count(*) AS n FROM recommendation WHERE ${own} = ?`,
      feedId,
    );
    if (offset >= total) return { total, shows: [] };
    return {
      total,
      shows: this.#store
        .all<RelatedRow>(
          `SELECT ${RELATED_COLUMNS} FROM recommendation r CROSS JOIN show s ON s.feed_id = r.${other} CROSS JOIN facts f ON f.pos = s.pos WHERE r.${own} = ? ORDER BY s.pos LIMIT ? OFFSET ?`,
          feedId,
          limit,
          offset,
        )
        .map(toRelatedShow),
    };
  }

  /** Feeds the source pairs with this one, most confident first. It lists the likely original as `a`. */
  #otherFeeds(feedId: number, { limit, offset }: PageRequest): ShowList<OtherFeed> {
    const { n: total } = this.#store.get<{ n: number }>(
      'SELECT (SELECT count(*) FROM lookalike WHERE a = ?) + (SELECT count(*) FROM lookalike WHERE b = ?) AS n',
      feedId,
      feedId,
    );
    if (offset >= total) return { total, shows: [] };
    const rows = this.#store.all<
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
