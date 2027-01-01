/**
 * @fileoverview The records a catalog query answers with, the columns each is read from, and
 * the conversion of a row into one. A value the source does not have is left out.
 * @module services/catalog/show-record
 */

import { decodeGuid, splitCategories } from './schema.js';

/** A whole catalog record. `showSchema` in the tools describes each field to a caller. */
export interface Show {
  added?: string | undefined;
  apple_id?: number | undefined;
  apple_url?: string | undefined;
  author?: string | undefined;
  categories: string[];
  copy_of?: { confidence: number; feed_id: number; title?: string | undefined } | undefined;
  description?: string | undefined;
  episode_count: number;
  episodes_as_of?: string | undefined;
  explicit: boolean;
  feed_id: number;
  feed_url: string;
  image_url?: string | undefined;
  language?: string | undefined;
  newest_duration_s?: number | undefined;
  newest_episode?: string | undefined;
  oldest_episode?: string | undefined;
  podcast_guid?: string | undefined;
  podcast_index_url: string;
  popularity: number;
  recommended_by: number;
  title?: string | undefined;
  website?: string | undefined;
}

/** The shorter record in lists of connected shows. */
export type RelatedShow = Pick<
  Show,
  | 'author'
  | 'categories'
  | 'episode_count'
  | 'episodes_as_of'
  | 'feed_id'
  | 'language'
  | 'newest_episode'
  | 'newest_duration_s'
  | 'popularity'
  | 'recommended_by'
  | 'title'
>;

export interface ShowRow {
  added: number | null;
  apple_id: number | null;
  as_of: number | null;
  author: string | null;
  categories: string | null;
  description: string | null;
  duration_s: number | null;
  episodes: number;
  explicit: number;
  feed_id: number;
  feed_url: string;
  guid: Uint8Array | string | null;
  image_url: string | null;
  language: string | null;
  newest: number | null;
  oldest: number | null;
  popularity: number;
  pos: number;
  recommended_by: number;
  title: string | null;
  website: string | null;
}

export type RelatedRow = Pick<
  ShowRow,
  | 'added'
  | 'as_of'
  | 'author'
  | 'categories'
  | 'episodes'
  | 'feed_id'
  | 'language'
  | 'newest'
  | 'duration_s'
  | 'popularity'
  | 'pos'
  | 'recommended_by'
  | 'title'
>;

export const RELATED_COLUMNS =
  's.pos, s.feed_id, s.title, s.author, s.language, s.categories, f.episodes, f.newest, f.duration_s, f.as_of, f.added, f.popularity, f.recommended_by';
export const SHOW_COLUMNS = `${RELATED_COLUMNS}, s.description, s.website, s.feed_url, s.image_url, s.guid, s.apple_id, f.oldest, f.explicit`;

/** What is present, with the columns that are NULL left out. */
type Present<T> = { [K in keyof T]?: NonNullable<T[K]> };

export function present<T extends object>(values: T): Present<T> {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== null),
  ) as Present<T>;
}

/** The UTC day a moment falls on. */
function toDay(seconds: number): string {
  return new Date(seconds * 1_000).toISOString().slice(0, 10);
}

export const dayOrNull = (seconds: number | null) => (seconds === null ? null : toDay(seconds));

export function toRelatedShow(row: RelatedRow): RelatedShow {
  return {
    feed_id: row.feed_id,
    ...present({ title: row.title, author: row.author, language: row.language }),
    categories: splitCategories(row.categories),
    episode_count: row.episodes,
    ...present({
      newest_episode: dayOrNull(row.newest),
      newest_duration_s: row.duration_s,
      episodes_as_of: dayOrNull(row.as_of),
    }),
    popularity: row.popularity,
    recommended_by: row.recommended_by,
  };
}

export function toShow(row: ShowRow, copyOf: Show['copy_of']): Show {
  return {
    feed_id: row.feed_id,
    ...present({
      title: row.title,
      author: row.author,
      description: row.description,
      website: row.website,
    }),
    feed_url: row.feed_url,
    ...present({
      image_url: row.image_url,
      podcast_guid: row.guid === null ? null : decodeGuid(row.guid),
      apple_id: row.apple_id,
      apple_url:
        row.apple_id === null ? null : `https://podcasts.apple.com/podcast/id${row.apple_id}`,
    }),
    podcast_index_url: `https://podcastindex.org/podcast/${row.feed_id}`,
    ...present({ language: row.language }),
    categories: splitCategories(row.categories),
    explicit: row.explicit === 1,
    episode_count: row.episodes,
    ...present({
      newest_episode: dayOrNull(row.newest),
      newest_duration_s: row.duration_s,
      oldest_episode: dayOrNull(row.oldest),
      episodes_as_of: dayOrNull(row.as_of),
      added: dayOrNull(row.added),
    }),
    popularity: row.popularity,
    recommended_by: row.recommended_by,
    ...(copyOf && { copy_of: copyOf }),
  };
}
