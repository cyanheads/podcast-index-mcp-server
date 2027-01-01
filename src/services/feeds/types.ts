/**
 * @fileoverview Data shapes the feed, chapter and transcript parsers return.
 * Everything here is plain, structured-clonable data: it is cached inside the
 * feed worker and rows of it cross the thread. A field the publisher left out,
 * or wrote unreadably, is absent; no parser fills one in.
 * @module services/feeds/types
 */

/** Why a feed could not be read. The parser reports the last three; fetching reports the rest, and a body over its cap. */
export const FEED_FAILURE_REASONS = [
  'unreachable',
  'timed_out',
  'too_large',
  'truncated',
  'not_a_feed',
] as const;
export type FeedFailureReason = (typeof FEED_FAILURE_REASONS)[number];

/** Why a declared transcript file could not be read. The parser reports the first two and `too_large`; fetching reports the rest, and a body over its cap. */
export const TRANSCRIPT_FAILURE_REASONS = [
  'empty',
  'unreadable',
  'unreachable',
  'timed_out',
  'too_large',
] as const;
export type TranscriptFailureReason = (typeof TRANSCRIPT_FAILURE_REASONS)[number];

/** Episode kinds of `itunes:episodeType`. */
export const EPISODE_TYPES = ['full', 'trailer', 'bonus'] as const;
export type EpisodeType = (typeof EPISODE_TYPES)[number];

/** The formats a transcript is read as, named after what the file holds rather than its declared type. */
export const TRANSCRIPT_FORMATS = ['vtt', 'srt', 'json', 'html', 'text'] as const;
export type TranscriptFormat = (typeof TRANSCRIPT_FORMATS)[number];

/** One `podcast:person`. */
export interface Credit {
  /** http(s) only, so a `mailto:` or `tel:` contact never gets here. */
  link?: string;
  name: string;
  /** Lowercase, since the tag defines roles as case-insensitive. */
  role?: string;
}

/** One `podcast:funding` link. */
export interface Funding {
  text?: string;
  url: string;
}

export interface License {
  text?: string;
  url?: string;
}

export interface Location {
  /** A `geo:` URI, as published. */
  geo?: string;
  name?: string;
  /** An OpenStreetMap object, such as `R113314`. */
  osm?: string;
}

/** One `podcast:trailer` of the channel. */
export interface Trailer {
  publishedMs?: number;
  title?: string;
  url: string;
}

/** The episode's enclosure. */
export interface Audio {
  /** Absent when declared as 0, which feeds write for "unknown". */
  sizeBytes?: number;
  type?: string;
  url: string;
}

/** One declared `podcast:transcript`; the file has not been opened. */
export interface TranscriptLink {
  language?: string;
  type?: string;
  url: string;
}

export interface Soundbite {
  durationS?: number;
  startS: number;
  title?: string;
}

/** One `<item>` or Atom `<entry>`. */
export interface ParsedEpisode {
  aiContent?: boolean;
  audio?: Audio;
  /** Chapters written into the feed itself, in time order. Absent when there are none. */
  chapters?: Chapter[];
  /** The linked chapters file, which has not been opened. */
  chaptersUrl?: string;
  durationS?: number;
  explicit?: boolean;
  /**
   * The part of an episode reference after `{feed_id}/`, unique in its feed:
   * the GUID, else the enclosure URL, else the link, else `item-` and a hash
   * of title and date. Whitespace is collapsed; repeats carry `#2`, `#3`.
   */
  id: string;
  imageUrl?: string;
  license?: License;
  location?: Location;
  /** The whole show notes as Markdown. */
  notes?: string;
  number?: number;
  pageUrl?: string;
  /** The episode's own credits. Empty means the show's apply. */
  people: Credit[];
  /** Milliseconds since the epoch. */
  publishedMs?: number;
  season?: number;
  soundbites: Soundbite[];
  title?: string;
  transcripts: TranscriptLink[];
  /** Absent when the feed does not declare it. */
  type?: EpisodeType;
}

export interface ParsedFeed {
  aiContent?: boolean;
  description?: string;
  /** In the feed's own order. */
  episodes: ParsedEpisode[];
  funding: Funding[];
  /** As declared by the feed; transcripts without a language are in this one. */
  language?: string;
  license?: License;
  location?: Location;
  medium?: string;
  newFeedUrl?: string;
  /** Resolved `http(s)` URL from a channel-level `rel="next"` link, when the feed is paged. */
  nextPageUrl?: string;
  people: Credit[];
  showType?: 'serial' | 'episodic';
  title?: string;
  trailers: Trailer[];
}

export type FeedParseResult =
  | { feed: ParsedFeed; ok: true }
  | { ok: false; reason: Extract<FeedFailureReason, 'not_a_feed' | 'too_large' | 'truncated'> };

/** One chapter meant for display. */
export interface Chapter {
  endS?: number;
  startS: number;
  title?: string;
  url?: string;
}

export type ChaptersParseResult = { chapters: Chapter[]; ok: true } | { ok: false };

/** Where one cue (or word, in a word-level file) begins inside its passage. */
export interface PassageCue {
  /** Index into the passage's `text`. */
  offset: number;
  startS?: number;
}

/** Consecutive cues of one speaker, up to a minute or 1,200 characters. */
export interface Passage {
  /** Ascending by `offset`, the first at 0. */
  cues: PassageCue[];
  endS?: number;
  /** As the publisher wrote it, often a number rather than a name. */
  speaker?: string;
  startS?: number;
  /** One line: every run of whitespace is a single space. */
  text: string;
}

export type TranscriptParseResult =
  | { format: TranscriptFormat; ok: true; passages: Passage[] }
  | { ok: false; reason: Extract<TranscriptFailureReason, 'empty' | 'too_large' | 'unreadable'> };
