/**
 * @fileoverview What the episode and transcript tools ask of the feed service, and what they
 * get back. The same shapes cross the thread to the feed worker, so everything here is plain,
 * clonable data. Times of day are epoch milliseconds, positions in audio are seconds, and a
 * value the publisher left out is absent.
 * @module services/feeds/feed-operations
 */

import type { ParsedQuery } from '@/services/text/query-parser.js';
import type { AppleTitle } from './apple-title.js';
import {
  type Audio,
  type Chapter,
  type Credit,
  type EpisodeType,
  FEED_FAILURE_REASONS,
  type FeedFailureReason,
  type Funding,
  type License,
  type Location,
  type ParsedFeed,
  type Soundbite,
  type Trailer,
  type TranscriptFailureReason,
  type TranscriptFormat,
  type TranscriptLink,
} from './types.js';

/** How many records the feed worker looks at between two checks that the caller is still there. */
export const CHECKPOINT_EVERY = 256;

/** A feed to read, as the catalog describes it. */
export interface FeedReference {
  feedId: number;
  feedUrl: string;
  /** The catalog's, for a feed that declares none. */
  language?: string;
  /** The catalog's, for a feed that has none or cannot be read. */
  title?: string;
}

/**
 * An episode to read: exact GUID (`id`, whose whitespace is collapsed on lookup), or lowercase
 * hex MD5 of the GUID (`md5`, with an optional base64-decoded `fallbackId` tried only if MD5
 * misses across all read pages), or a title that must be unique across the feed.
 */
export type EpisodeReference =
  | { feed: FeedReference; id: string }
  | { feed: FeedReference; appleTitle: AppleTitle }
  | { fallbackId?: string; feed: FeedReference; md5: string };

// How a feed was read

/** Every state of a feed that was asked for. */
export const FEED_STATUSES = ['ok', 'stale', ...FEED_FAILURE_REASONS] as const;

/** The copy of a feed an answer came from. It is `stale` when the publisher did not answer just now. */
export interface FeedCopy {
  readAtMs: number;
  status: 'ok' | 'stale';
}

/**
 * Why there is no copy of a feed. `timed_out` is the call running out of time, for a feed still
 * waiting its turn too. A host that outlasts the limits of its own request is `unreachable`.
 */
export interface FeedFailure {
  /** What the host answered, when that is why the feed is `unreachable`. */
  httpStatus?: number;
  status: FeedFailureReason;
}

// podcast_list_episodes

export const EPISODE_ORDERS = ['newest', 'oldest'] as const;
export type EpisodeOrder = (typeof EPISODE_ORDERS)[number];

/** Sorts episodes the way a list has them: by date, with the undated ones last in either order. */
export function byPublished(order: EpisodeOrder) {
  const direction = order === 'newest' ? -1 : 1;
  return (a: { publishedMs?: number }, b: { publishedMs?: number }): number => {
    if (a.publishedMs === undefined || b.publishedMs === undefined) {
      return Number(a.publishedMs === undefined) - Number(b.publishedMs === undefined);
    }
    return (a.publishedMs - b.publishedMs) * direction;
  };
}

/** Which part of an episode a query term was found in. */
export const MATCH_FIELDS = ['title', 'people', 'notes'] as const;
export type MatchField = (typeof MATCH_FIELDS)[number];

/** Which episodes to list. An absent filter lets every episode through. */
export interface EpisodeFilter {
  hasTranscript?: boolean;
  number?: number;
  query?: ParsedQuery;
  season?: number;
  /** Inclusive. With either bound set, undated episodes are left out. */
  sinceMs?: number;
  /** `full` also means the episodes that declare no type. */
  type?: EpisodeType;
  /** Inclusive. */
  untilMs?: number;
}

export interface EpisodeListRequest extends EpisodeFilter {
  /** Each feed once: two references to one show would list its episodes twice. */
  feeds: readonly FeedReference[];
  fullCount?: boolean;
  limit: number;
  offset: number;
  order: EpisodeOrder;
}

/** What a list row and a whole episode have in common. */
export interface EpisodeSummary {
  aiContent?: boolean;
  durationS?: number;
  /** Absent when not declared. */
  explicit?: boolean;
  feedId: number;
  /** Whether the feed links a chapters file or carries chapters itself. */
  hasChapters: boolean;
  /** What follows `{feed_id}/` in an episode reference. */
  id: string;
  number?: number;
  pageUrl?: string;
  publishedMs?: number;
  season?: number;
  /** The feed's own title, else the catalog's. */
  showTitle?: string;
  title?: string;
  /** The languages declared for its transcripts, each once, as lowercase tags. */
  transcriptLanguages: string[];
  /** The media types declared for its transcripts, each once, in lowercase: `text/vtt`. */
  transcriptTypes: string[];
  type?: EpisodeType;
}

export interface ListedEpisode extends EpisodeSummary {
  /** A title or credit matched through a spelling introduced by the search index. */
  alternateName?: true;
  /** Up to 240 characters of the notes on one line, around the first match when there is one. */
  excerpt?: string;
  /** Set when a term of the query, not only an exclusion, was found. */
  matchedIn?: MatchField[];
  /** Present only for a credit match. */
  peopleFrom?: 'episode' | 'show';
}

/** Why a linked page remains unread. */
export type PageStop = 'enough' | 'limit' | 'retry';

/** What one feed holds, and how much of it passed the filters. */
export interface FeedCounts {
  episodesInFeed: number;
  episodesWithChapters: number;
  episodesWithNumber: number;
  episodesWithTranscript: number;
  /** Set when the feed links further pages that were not read in this call. */
  hasMorePages?: true;
  /** Episodes that pass every filter. */
  matches: number;
  /** The newest date in the feed. Absent when no episode has one, like the oldest. */
  newestMs?: number;
  newestToDateMs?: number;
  oldestMs?: number;
  pageStop?: PageStop;
  /** Undated episodes a date bound left out, though they pass every other filter. */
  undatedLeftOut: number;
}

export type FeedReport = { feedId: number; title?: string } & (
  | (FeedCopy & FeedCounts)
  | FeedFailure
);

export interface EpisodeListing {
  /** One page of the matches of all feeds together. Undated episodes come last in either order. */
  episodes: ListedEpisode[];
  /** One per feed asked for, in that order. */
  feeds: FeedReport[];
  /** Set when an episode title contains capital `NOT`, so all feeds were searched with `query.asTitle`. */
  notAsWord?: true;
  /** Matches in all feeds: the sum of their `matches`. */
  total: number;
}

// podcast_get_episodes

/** An episode there is nothing to say about: its feed no longer lists it, or could not be read. */
export type EpisodeMiss =
  | {
      /** Present for an unresolved Apple title. A partial walk cannot establish uniqueness. */
      candidates?: Pick<EpisodeSummary, 'id' | 'publishedMs'>[];
      episodesInFeed: number;
      feed: FeedCopy;
      /** Set when the feed links further pages that were not read in this call. */
      hasMorePages?: true;
      pageStop?: PageStop;
      oldestMs?: number;
      status: 'not_listed';
    }
  | { feed: FeedFailure; status: 'feed_unavailable' };

export interface EpisodesRequest {
  episodes: readonly EpisodeReference[];
  /** Also reads each episode's chapters file. */
  includeChapters: boolean;
}

/** Chapters come from the linked file, or from the feed itself when there is no file or it cannot be read. */
export type EpisodeChapters = { chapters: Chapter[]; status: 'ok' } | { status: 'unavailable' };

/** Everything a feed says about one episode. */
export interface EpisodeRecord extends EpisodeSummary {
  audio?: Audio;
  /** Set when chapters were asked for and the episode has any. */
  chapters?: EpisodeChapters;
  chaptersUrl?: string;
  feedUrl: string;
  imageUrl?: string;
  license?: License;
  location?: Location;
  /** The whole notes, as Markdown. */
  notes?: string;
  people: Credit[];
  /** Whose credits `people` are. Absent when there are none. */
  peopleFrom?: 'episode' | 'show';
  soundbites: Soundbite[];
  transcripts: TranscriptLink[];
}

export type EpisodeLookup =
  { episode: EpisodeRecord; feed: FeedCopy; status: 'found' } | EpisodeMiss;

// podcast_get_shows with feed_details

/** What a show's own feed says about the show. */
export interface FeedDetails extends Pick<ParsedFeed, 'aiContent' | 'description' | 'showType'> {
  episodesInFeed: number;
  funding: Funding[];
  /** Set when page 1 links further pages with `rel="next"`, which `feed_details` does not read. */
  hasMorePages?: true;
  license?: License;
  location?: Location;
  medium?: string;
  /** The newest date in the feed. Absent when no episode has one. */
  newestMs?: number;
  newestToDateMs?: number;
  newFeedUrl?: string;
  people: Credit[];
  trailers: Trailer[];
}

export type FeedDetailsResult = { feedId: number } & ((FeedCopy & FeedDetails) | FeedFailure);

// podcast_search_transcripts and podcast_get_transcript

/** The transcript file an answer came from. */
export interface TranscriptSource {
  format: TranscriptFormat;
  /** The file's declared language, else the show's, as a lowercase tag. */
  language?: string;
  url: string;
}

/** A declared transcript file that could not be read. */
export interface FailedTranscript {
  /** What the host answered, when that is why the file is `unreachable`. */
  httpStatus?: number;
  reason: TranscriptFailureReason;
  type?: string;
  url: string;
}

/** What is known of a listed episode before any transcript file is opened. */
interface TranscriptHeading extends Pick<EpisodeSummary, 'pageUrl' | 'publishedMs'> {
  /** The languages its transcripts are in, each once, as lowercase tags. One that declares none is in the show's. */
  availableLanguages: string[];
  /** The episode's canonical GUID as listed in the feed. */
  episodeId: string;
  feed: FeedCopy;
  showTitle?: string;
  title?: string;
}

/**
 * How far a transcript request got: `no_transcript` when the episode declares none in the
 * language asked for, `unavailable` when it does but no file could be read.
 */
export type TranscriptOutcome<Status extends string, Content> =
  | EpisodeMiss
  | (TranscriptHeading & { status: 'no_transcript' })
  | (TranscriptHeading & { failed: FailedTranscript[]; status: 'unavailable' })
  | (TranscriptHeading &
      Content & {
        /** Files tried before the one that worked. */
        failed: FailedTranscript[];
        source: TranscriptSource;
        status: Status;
      });

export interface TranscriptSearchRequest {
  episodes: readonly EpisodeReference[];
  /** As a caller writes it: `en` means every region of English, `en-US` only itself. */
  language?: string;
  matchesPerEpisode: number;
  /** Matching passages to skip in each transcript, independent of passage indices. */
  matchOffset?: number;
  query: ParsedQuery;
}

/** One passage that matches the whole query. */
export interface PassageMatch {
  /** The end of its passage, or of the second of two that a phrase runs across. */
  endS?: number;
  /** The index of its passage, or of the first of two that a phrase runs across. */
  passage: number;
  /** Where that passage begins. Given exactly when `startS` is, and never later. */
  passageStartS?: number;
  speaker?: string;
  /** Where the earliest matched term begins: the start of its cue or word, else the last time given before it. */
  startS?: number;
  /** The whole passage, or both of the two a phrase runs across. */
  text: string;
}

export interface PassageSearch {
  /** One page of matches, in the order of the transcript. */
  matches: PassageMatch[];
  /** The passage of the first match left out, when there are more than were asked for. */
  nextPassage?: number;
  /**
   * With no match at all: how many passages hold each term on its own, a phrase that none holds
   * followed by its words. Exclusions are not listed.
   */
  noMatch?: { passages: number; word: string }[];
  totalMatches: number;
  totalPassages: number;
}

export type TranscriptSearch = TranscriptOutcome<'searched', PassageSearch>;

/** Which passages to read. `fromS` counts only while `offset` is 0. */
export interface PassageRange {
  /** Starts at the passage that holds this second. */
  fromS?: number;
  limit: number;
  /** The index of the first passage. */
  offset: number;
}

export interface TranscriptPageRequest extends PassageRange {
  episode: EpisodeReference;
  language?: string;
}

export interface TranscriptPassage {
  endS?: number;
  /** Its position in the transcript, usable as an `offset`. */
  index: number;
  speaker?: string;
  startS?: number;
  text: string;
}

export interface TranscriptPage {
  /** Whether the file gives any times. Without them `fromS` starts at the first passage. */
  isTimed: boolean;
  /** Present while passages remain after this page. */
  nextOffset?: number;
  /** Empty when `offset` is past the end. */
  passages: TranscriptPassage[];
  totalPassages: number;
}

export type TranscriptReading = TranscriptOutcome<'read', TranscriptPage>;
