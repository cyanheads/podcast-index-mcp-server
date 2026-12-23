/**
 * @fileoverview Episodes, chapters and transcripts as the tools use them, read live from each
 * publisher's feed. The serving thread only moves bytes and merges pages: a worker thread
 * parses, caches and searches.
 * @module services/feeds/feed-service
 */

import type { RequestContext } from '@cyanheads/mcp-ts-core/utils';
import { createPublicFetch, type PublicFetch } from '@/services/public-fetch.js';
import type { FeedEpisode } from './feed-episodes.js';
import type { FileFailureReason, FileOperations } from './feed-index.js';
import {
  byPublished,
  type EpisodeChapters,
  type EpisodeListing,
  type EpisodeListRequest,
  type EpisodeLookup,
  type EpisodeMiss,
  type EpisodeReference,
  type EpisodesRequest,
  type FailedTranscript,
  type FeedCopy,
  type FeedDetailsResult,
  type FeedFailure,
  type FeedReference,
  type FeedReport,
  type ListedEpisode,
  type TranscriptOutcome,
  type TranscriptPageRequest,
  type TranscriptReading,
  type TranscriptSearch,
  type TranscriptSearchRequest,
} from './feed-operations.js';
import {
  type FileCall,
  type FileFailure,
  type FileReading,
  PublisherFiles,
} from './publisher-files.js';
import { RequestBudget } from './request-slots.js';
import { chooseTranscripts } from './transcript-choice.js';
import { FEED_FAILURE_REASONS, TRANSCRIPT_FAILURE_REASONS } from './types.js';

/** An episode has a few formats at most, and a feed that lists thousands must not aim them at a host. */
const MAX_TRANSCRIPT_FILES = 5;

/** One deadline for a whole call, catalog lookup and time spent waiting included. */
const CALL_SECONDS = 30;

/** A caller's cancel combined with the deadline of its call. Made once, when the call begins. */
export function withCallDeadline(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(CALL_SECONDS * 1_000)]);
}

/** The call a request belongs to. */
export interface FeedCall {
  /** Correlates the log records of its requests. A tool passes its `ctx`. */
  context?: RequestContext;
  /** From {@link withCallDeadline}. */
  signal: AbortSignal;
}

export interface FeedServiceOptions {
  fetch: PublicFetch;
  /** Decides whether a cached copy is fresh. */
  now?: () => number;
}

/** An episode its feed lists, with what the rest of the feed adds to it. */
interface FoundEpisode {
  episode: FeedEpisode;
  feed: FeedCopy;
  reference: FeedReference;
  showLanguage?: string;
  showTitle?: string;
  status: 'found';
}

/**
 * Every method answers for each feed or episode on its own, so one that cannot be read never
 * fails the rest: what the deadline cuts off is `timed_out`. A method rejects only with the
 * caller's own reason when it cancels, or for a fault in this server.
 */
export class FeedService {
  readonly #files: PublisherFiles;

  constructor({ fetch, now = Date.now }: FeedServiceOptions) {
    this.#files = new PublisherFiles({ fetch, now });
  }

  /** Lists or searches the episodes of all these feeds together, one page at a time. */
  async listEpisodes(
    { feeds, limit, offset, order, ...filter }: EpisodeListRequest,
    call: FeedCall,
  ): Promise<EpisodeListing> {
    const fileCall = toFileCall(call);
    /** Where a row falls among several feeds is known only once all have answered. */
    const skip = feeds.length === 1 ? offset : 0;
    const count = offset - skip + limit;
    const readings = await Promise.all(
      feeds.map((feed) =>
        this.#files.read(
          feedFile(feed),
          { ...filter, count, operation: 'list', order, skip },
          fileCall,
        ),
      ),
    );

    const rows: ListedEpisode[] = [];
    const reports = feeds.map(({ feedId, title: catalogTitle }, index): FeedReport => {
      const reading = readings[index] as FileReading<'list'>;
      const title = (reading.ok && reading.answer.title) || catalogTitle;
      const whose = { feedId, ...(title && { title }) };
      if (!reading.ok) return { ...whose, ...toFeedFailure(reading) };
      for (const row of reading.answer.rows) {
        rows.push({ ...row, feedId, ...(title && { showTitle: title }) });
      }
      return { ...whose, ...copyOf(reading), ...reading.answer.counts };
    });
    /** Each feed's rows are in order already, and equal dates stay in the order of the feeds. */
    rows.sort(byPublished(order));
    return {
      episodes: rows.slice(offset - skip, count),
      feeds: reports,
      total: reports.reduce((sum, report) => sum + ('matches' in report ? report.matches : 0), 0),
    };
  }

  /** Whole episodes, in the order of the references. */
  getEpisodes(
    { episodes, includeChapters }: EpisodesRequest,
    call: FeedCall,
  ): Promise<EpisodeLookup[]> {
    const fileCall = toFileCall(call);
    return this.#eachEpisode(episodes, fileCall, async (lookup): Promise<EpisodeLookup> => {
      if (lookup.status !== 'found') return lookup;
      const { feed, reference, showTitle } = lookup;
      const { inlineChapters, ...episode } = lookup.episode;
      const chapters = includeChapters
        ? await this.#readChapters(lookup.episode, fileCall)
        : undefined;
      return {
        episode: {
          ...episode,
          feedId: reference.feedId,
          feedUrl: reference.feedUrl,
          ...(chapters && { chapters }),
          ...(showTitle && { showTitle }),
        },
        feed,
        status: 'found',
      };
    });
  }

  /** What each show's feed says about the show, in the order of the references. */
  getDetails(feeds: readonly FeedReference[], call: FeedCall): Promise<FeedDetailsResult[]> {
    const fileCall = toFileCall(call);
    return Promise.all(
      feeds.map(async (feed): Promise<FeedDetailsResult> => {
        const { feedId } = feed;
        const reading = await this.#files.read(feedFile(feed), { operation: 'details' }, fileCall);
        return reading.ok
          ? { feedId, ...copyOf(reading), ...reading.answer }
          : { feedId, ...toFeedFailure(reading) };
      }),
    );
  }

  /** The passages of each episode's transcript that match, in the order of the references. */
  searchTranscripts(
    { episodes, language, matchesPerEpisode, query }: TranscriptSearchRequest,
    call: FeedCall,
  ): Promise<TranscriptSearch[]> {
    const fileCall = toFileCall(call);
    const question = { count: matchesPerEpisode, operation: 'search', query } as const;
    return this.#eachEpisode(episodes, fileCall, (lookup) =>
      this.#readTranscript(lookup, language, question, 'searched', fileCall),
    );
  }

  /** One page of one transcript. */
  async readTranscript(
    { episode, language, ...range }: TranscriptPageRequest,
    call: FeedCall,
  ): Promise<TranscriptReading> {
    const fileCall = toFileCall(call);
    const question = { ...range, operation: 'passages' } as const;
    const [reading] = await this.#eachEpisode([episode], fileCall, (lookup) =>
      this.#readTranscript(lookup, language, question, 'read', fileCall),
    );
    return reading as TranscriptReading;
  }

  /** Aborts what is being read, stops the worker, and refuses further requests. */
  close(): Promise<void> {
    return this.#files.close();
  }

  /**
   * Looks episodes up, reading each feed once, and goes on with each as soon as its own feed
   * has answered. The results are in the order of the references.
   */
  async #eachEpisode<Result>(
    references: readonly EpisodeReference[],
    call: FileCall,
    proceed: (lookup: FoundEpisode | EpisodeMiss) => Promise<Result>,
  ): Promise<Result[]> {
    const results: Result[] = [];
    const byFeed = Map.groupBy(references.entries(), ([, { feed }]) => feed.feedId);
    await Promise.all(
      Array.from(byFeed.values(), async (group) => {
        const [[, { feed }]] = group as [[number, EpisodeReference]];
        const reading = await this.#files.read(
          feedFile(feed),
          { ids: group.map(([, { id }]) => id), operation: 'episodes' },
          call,
        );
        await Promise.all(
          group.map(async ([position], index) => {
            results[position] = await proceed(toLookup(reading, index, feed));
          }),
        );
      }),
    );
    return results;
  }

  /** The chapters file wins over the chapters in the feed, which stand in when it cannot be read. */
  async #readChapters(
    { chaptersUrl, inlineChapters }: FeedEpisode,
    call: FileCall,
  ): Promise<EpisodeChapters | undefined> {
    if (chaptersUrl) {
      const file = { kind: 'chapters', url: chaptersUrl } as const;
      const reading = await this.#files.read(file, { operation: 'chapters' }, call);
      if (reading.ok) return { chapters: reading.answer, status: 'ok' };
    }
    if (inlineChapters) return { chapters: inlineChapters, status: 'ok' };
    return chaptersUrl ? { status: 'unavailable' } : undefined;
  }

  /** Asks an episode's transcript files a question, one after another until one can be read. */
  async #readTranscript<Operation extends 'passages' | 'search', Status extends string>(
    lookup: FoundEpisode | EpisodeMiss,
    language: string | undefined,
    question: { operation: Operation } & FileOperations[Operation]['request'],
    status: Status,
    call: FileCall,
  ): Promise<TranscriptOutcome<Status, Omit<FileOperations[Operation]['result'], 'format'>>> {
    if (lookup.status !== 'found') return lookup;
    const { episode, feed, showLanguage, showTitle } = lookup;
    const { files, languages } = chooseTranscripts(episode.transcripts, {
      showLanguage,
      wanted: language,
    });
    const heading = {
      availableLanguages: languages,
      feed,
      ...(showTitle && { showTitle }),
      ...(episode.title && { title: episode.title }),
    };
    if (files.length === 0) return { ...heading, status: 'no_transcript' };

    const failed: FailedTranscript[] = [];
    for (const { language: spoken, type, url } of files.slice(0, MAX_TRANSCRIPT_FILES)) {
      const file = { kind: 'transcript', url, ...(type && { declaredType: type }) } as const;
      const reading = await this.#files.read(file, question, call);
      if (reading.ok) {
        const { format, ...content } = reading.answer;
        const source = { format, url, ...(spoken && { language: spoken }) };
        return { ...heading, ...content, failed, source, status };
      }
      const { httpStatus, reason } = reading;
      failed.push({
        reason: narrow(reason, TRANSCRIPT_FAILURE_REASONS),
        url,
        ...(httpStatus !== undefined && { httpStatus }),
        ...(type && { type }),
      });
    }
    return { ...heading, failed, status: 'unavailable' };
  }
}

/** A call's requests share one budget, whichever files they are for. */
function toFileCall({ context, signal }: FeedCall): FileCall {
  return { budget: new RequestBudget(), signal, ...(context && { context }) };
}

const feedFile = ({ feedUrl }: FeedReference) => ({ kind: 'feed', url: feedUrl }) as const;

function copyOf({ isStale, readAtMs }: { isStale: boolean; readAtMs: number }): FeedCopy {
  return { readAtMs, status: isStale ? 'stale' : 'ok' };
}

function toLookup(
  reading: FileReading<'episodes'>,
  index: number,
  reference: FeedReference,
): FoundEpisode | EpisodeMiss {
  if (!reading.ok) return { feed: toFeedFailure(reading), status: 'feed_unavailable' };
  const { episodes, episodesInFeed, language, oldestMs, title } = reading.answer;
  const feed = copyOf(reading);
  const episode = episodes[index];
  if (!episode) {
    return {
      episodesInFeed,
      feed,
      status: 'not_listed',
      ...(oldestMs !== undefined && { oldestMs }),
    };
  }
  const showLanguage = language ?? reference.language;
  const showTitle = title ?? reference.title;
  return {
    episode,
    feed,
    reference,
    status: 'found',
    ...(showLanguage && { showLanguage }),
    ...(showTitle && { showTitle }),
  };
}

function toFeedFailure({ httpStatus, reason }: FileFailure): FeedFailure {
  return {
    status: narrow(reason, FEED_FAILURE_REASONS),
    ...(httpStatus !== undefined && { httpStatus }),
  };
}

/** Narrows a reason to those this kind of file can have. Any other would be a fault in the reader. */
function narrow<Reason extends FileFailureReason>(
  reason: FileFailureReason,
  possible: readonly Reason[],
): Reason {
  const known = possible.find((candidate) => candidate === reason);
  if (!known) throw new Error(`This file cannot be "${reason}".`);
  return known;
}

let service: FeedService | undefined;

/**
 * Starts the one instance the tools share. Called from `setup()`.
 * @param options Tests replace the network and the clock. By default private addresses are refused.
 */
export function initFeedService({
  fetch = createPublicFetch({ rejectPrivateIPs: true }),
  ...options
}: Partial<FeedServiceOptions> = {}): void {
  service = new FeedService({ fetch, ...options });
}

export function getFeedService(): FeedService {
  if (!service) throw new Error('The feed service was used before setup() started it.');
  return service;
}
