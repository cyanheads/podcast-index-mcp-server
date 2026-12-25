/**
 * @fileoverview Episodes, chapters and transcripts as the tools use them, read live from each
 * publisher's feed. The serving thread only moves bytes and merges pages: a worker thread
 * parses, caches and searches.
 * @module services/feeds/feed-service
 */

import type { RequestContext } from '@cyanheads/mcp-ts-core/utils';
import { createPublicFetch, type PublicFetch } from '@/services/public-fetch.js';
import type { ParsedQuery } from '@/services/text/query-parser.js';
import { isTimeout } from '@/services/worker-client.js';
import type { EpisodeQuery, FeedEpisode } from './feed-episodes.js';
import type { FileFailureReason, FileOperations, PublisherFile } from './feed-index.js';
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
  type FeedCounts,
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
  type OptionalFileReading,
  PublisherFiles,
} from './publisher-files.js';
import { RequestBudget } from './request-slots.js';
import { chooseTranscripts } from './transcript-choice.js';
import { type Credit, FEED_FAILURE_REASONS, TRANSCRIPT_FAILURE_REASONS } from './types.js';

/** An episode has a few formats at most, and a feed that lists thousands must not aim them at a host. */
const MAX_TRANSCRIPT_FILES = 5;
/** Maximum pages read per paged feed (page 1 plus up to 19 `rel="next"` pages). */
const MAX_PAGES_PER_FEED = 20;
/** Maximum decoded bytes read across all pages of one feed. */
const MAX_FEED_BYTES = 50_000_000;
/** Maximum extra (page 2+) network-fetched pages across all feeds in one call. */
const MAX_EXTRA_FETCHES_PER_CALL = 40;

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
    const extraCall: FileCall = { ...fileCall, priority: 'low' };
    const tryClaimFetch = createExtraFetchCap();
    const { query: initialQuery, ...baseFilter } = filter;
    /** Where a row falls among several feeds is known only once all have answered. */
    const initialSkip = feeds.length === 1 ? offset : 0;
    const initialCount = offset - initialSkip + limit;
    const fullCount = offset + limit;

    interface ReadListPage {
      count: number;
      excludeIds?: readonly string[];
      file: PublisherFile;
      reading: Extract<FileReading<'list'>, { ok: true }>;
      showLanguage?: string;
      showPeople?: readonly Credit[];
      skip: number;
    }

    const askListPage = (
      file: PublisherFile,
      options: {
        count: number;
        excludeIds?: readonly string[];
        query?: ParsedQuery;
        showLanguage?: string;
        showPeople?: readonly Credit[];
        skip: number;
      },
    ) =>
      this.#files.read(
        file,
        {
          ...baseFilter,
          ...(options.query && { query: options.query }),
          count: options.count,
          ...(options.excludeIds && { excludeIds: options.excludeIds }),
          operation: 'list',
          order,
          ...(options.showLanguage && { showLanguage: options.showLanguage }),
          ...(options.showPeople && { showPeople: options.showPeople }),
          skip: options.skip,
        },
        fileCall,
      );

    // Phase 1: complete page 1 of every named show before any page 2+ request draws a slot.
    const page1Readings = await Promise.all(
      feeds.map((feed) =>
        askListPage(feedFile(feed), {
          count: initialCount,
          ...(initialQuery && { query: initialQuery }),
          ...(feed.language && { showLanguage: feed.language }),
          skip: initialSkip,
        }),
      ),
    );

    // Phase 2: follow rel="next" for paged feeds under low priority and per-feed/per-call caps.
    type CollectedFeed =
      | { failure: FileFailure; ok: false }
      | { hasMorePages: boolean; ok: true; pages: ReadListPage[] };

    const collected: CollectedFeed[] = await Promise.all(
      feeds.map(async (feed, index): Promise<CollectedFeed> => {
        const p1 = page1Readings[index] as FileReading<'list'>;
        if (!p1.ok) return { failure: p1, ok: false };
        const pages: ReadListPage[] = [
          {
            count: initialCount,
            file: feedFile(feed),
            reading: p1,
            ...(feed.language && { showLanguage: feed.language }),
            skip: initialSkip,
          },
        ];
        if (!p1.answer.nextPageUrl) return { hasMorePages: false, ok: true, pages };

        const showPeople = p1.answer.showPeople ?? [];
        const showLanguage = p1.answer.showLanguage ?? feed.language;
        const hasMorePages = await this.#followPages<'list'>(
          feed.feedUrl,
          p1,
          extraCall,
          tryClaimFetch,
          {
            onPage: (reading, pageFile, excludeIds) => {
              pages.push({
                count: fullCount,
                excludeIds,
                file: pageFile,
                reading,
                ...(showLanguage && { showLanguage }),
                showPeople,
                skip: 0,
              });
            },
            question: (excludeIds) => ({
              ...baseFilter,
              ...(initialQuery && { query: initialQuery }),
              count: fullCount,
              excludeIds,
              operation: 'list',
              order,
              ...(showLanguage && { showLanguage }),
              showPeople,
              skip: 0,
            }),
          },
        );
        return { hasMorePages, ok: true, pages };
      }),
    );

    // Phase 3: re-query cached pages when capital NOT switches to asTitle or single-feed offset needs full page 1.
    const asTitle = initialQuery?.asTitle;
    const notAsWord =
      asTitle !== undefined &&
      collected.some(
        (entry) => entry.ok && entry.pages.some(({ reading }) => reading.answer.hasNotTitle),
      );
    const firstCollected = collected[0];
    const isMultiPageSingleFeed =
      feeds.length === 1 && firstCollected?.ok === true && firstCollected.pages.length > 1;
    if (notAsWord || (isMultiPageSingleFeed && initialSkip > 0)) {
      await Promise.all(
        collected.flatMap((entry) =>
          entry.ok
            ? entry.pages.map(async (page) => {
                const needsFullSlice = isMultiPageSingleFeed && page.skip > 0;
                const needsAsTitle = notAsWord && !page.reading.answer.hasNotTitle;
                if (!needsFullSlice && !needsAsTitle) return;
                const reRead = await askListPage(page.file, {
                  count: needsFullSlice ? fullCount : page.count,
                  ...(page.excludeIds && { excludeIds: page.excludeIds }),
                  ...(notAsWord ? { query: asTitle } : initialQuery ? { query: initialQuery } : {}),
                  ...(page.showLanguage && { showLanguage: page.showLanguage }),
                  ...(page.showPeople && { showPeople: page.showPeople }),
                  skip: needsFullSlice ? 0 : page.skip,
                });
                if (reRead.ok) {
                  page.reading = reRead;
                  if (needsFullSlice) {
                    page.skip = 0;
                    page.count = fullCount;
                  }
                }
              })
            : [],
        ),
      );
    }

    const rows: ListedEpisode[] = [];
    const reports = feeds.map(({ feedId, title: catalogTitle }, index): FeedReport => {
      const entry = collected[index];
      if (!entry?.ok) {
        const whose = { feedId, ...(catalogTitle && { title: catalogTitle }) };
        return {
          ...whose,
          ...toFeedFailure(entry ? entry.failure : { ok: false, reason: 'unreachable' }),
        };
      }
      const [firstPage] = entry.pages;
      const title = firstPage?.reading.answer.title || catalogTitle;
      const whose = { feedId, ...(title && { title }) };
      const counts = mergeCounts(
        entry.pages.map(({ reading }) => reading.answer.counts),
        entry.hasMorePages,
      );
      for (const { reading } of entry.pages) {
        for (const row of reading.answer.rows) {
          rows.push({ ...row, feedId, ...(title && { showTitle: title }) });
        }
      }
      return {
        ...whose,
        ...mergeCopies(entry.pages.map(({ reading }) => reading)),
        ...counts,
      };
    });
    /** Each feed's rows are in order already, and equal dates stay in the order of the feeds. */
    rows.sort(byPublished(order));
    const alreadySliced = feeds.length === 1 && !isMultiPageSingleFeed;
    return {
      episodes: alreadySliced ? rows.slice(0, limit) : rows.slice(offset, offset + limit),
      feeds: reports,
      ...(notAsWord && { notAsWord: true }),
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
   * Looks episodes up, reading each feed's page 1 once, and goes on with each feed as soon as its
   * wanted episodes are found. Any feed that still has unfound GUIDs waits for every named feed's
   * page 1 to finish before following `rel="next"`, and stops as soon as all its GUIDs are found.
   */
  async #eachEpisode<Result>(
    references: readonly EpisodeReference[],
    call: FileCall,
    proceed: (lookup: FoundEpisode | EpisodeMiss) => Promise<Result>,
  ): Promise<Result[]> {
    const results: Result[] = [];
    const byFeed = Map.groupBy(references.entries(), ([, { feed }]) => feed.feedId);
    const groups = [...byFeed.values()];
    const extraCall: FileCall = { ...call, priority: 'low' };
    const tryClaimFetch = createExtraFetchCap();

    // Start page 1 of every named feed immediately.
    const page1Tasks = groups.map((group) => {
      const [[, { feed }]] = group as [[number, EpisodeReference]];
      return this.#files.read(
        feedFile(feed),
        { ids: group.map(([, reference]) => toEpisodeQuery(reference)), operation: 'episodes' },
        call,
      );
    });
    const allPage1s = Promise.all(page1Tasks);

    await Promise.all(
      groups.map(async (group, groupIndex) => {
        const [[, { feed }]] = group as [[number, EpisodeReference]];
        const page1 = await (page1Tasks[groupIndex] as Promise<FileReading<'episodes'>>);
        if (!page1.ok) {
          const miss: EpisodeMiss = { feed: toFeedFailure(page1), status: 'feed_unavailable' };
          await Promise.all(
            group.map(async ([position]) => {
              results[position] = await proceed(miss);
            }),
          );
          return;
        }

        const foundByIndex = new Map<number, { episode: FeedEpisode; feed: FeedCopy }>();
        const fallbackByIndex = new Map<number, { episode: FeedEpisode; feed: FeedCopy }>();
        const page1Copy = copyOf(page1);
        for (const [index, episode] of page1.answer.episodes.entries()) {
          if (episode) foundByIndex.set(index, { episode, feed: page1Copy });
        }
        for (const [index, episode] of (page1.answer.fallbackEpisodes ?? []).entries()) {
          if (episode) fallbackByIndex.set(index, { episode, feed: page1Copy });
        }
        let missing = group.map((_, index) => index).filter((index) => !foundByIndex.has(index));

        let episodesInFeed = page1.answer.episodesInFeed;
        let oldestMs = page1.answer.oldestMs;
        const usedCopies: { isStale: boolean; readAtMs: number }[] = [page1];
        let hasMorePages = false;

        if (missing.length > 0 && page1.answer.nextPageUrl) {
          // Wait for every named show's page 1 before drawing a slot for page 2+.
          await allPage1s;
          const showPeople = page1.answer.showPeople ?? [];
          hasMorePages = await this.#followPages<'episodes'>(
            feed.feedUrl,
            page1,
            extraCall,
            tryClaimFetch,
            {
              hasMoreWork: () => missing.length > 0,
              onPage: (reading) => {
                episodesInFeed += reading.answer.episodesInFeed;
                if (reading.answer.oldestMs !== undefined) {
                  oldestMs =
                    oldestMs === undefined
                      ? reading.answer.oldestMs
                      : Math.min(oldestMs, reading.answer.oldestMs);
                }
                usedCopies.push(reading);

                const pageCopy = copyOf(reading);
                for (const [offsetIndex, episode] of reading.answer.episodes.entries()) {
                  const targetIndex = missing[offsetIndex];
                  if (episode && targetIndex !== undefined) {
                    foundByIndex.set(targetIndex, { episode, feed: pageCopy });
                  }
                }
                for (const [offsetIndex, episode] of (
                  reading.answer.fallbackEpisodes ?? []
                ).entries()) {
                  const targetIndex = missing[offsetIndex];
                  if (episode && targetIndex !== undefined && !fallbackByIndex.has(targetIndex)) {
                    fallbackByIndex.set(targetIndex, { episode, feed: pageCopy });
                  }
                }
                missing = missing.filter((index) => !foundByIndex.has(index));
              },
              question: (excludeIds) => ({
                excludeIds,
                ids: missing.map((index) =>
                  toEpisodeQuery((group[index] as [number, EpisodeReference])[1]),
                ),
                operation: 'episodes',
                showPeople,
              }),
            },
          );
        }

        // Promote base64 fallback matches only for 32-hex MD5 queries that missed across all read pages.
        for (const index of missing) {
          const fallback = fallbackByIndex.get(index);
          if (fallback) foundByIndex.set(index, fallback);
        }

        const showLanguage = page1.answer.language ?? feed.language;
        const showTitle = page1.answer.title ?? feed.title;
        const mergedCopy = mergeCopies(usedCopies);

        await Promise.all(
          group.map(async ([position], index) => {
            const found = foundByIndex.get(index);
            const lookup: FoundEpisode | EpisodeMiss = found
              ? {
                  episode: found.episode,
                  feed: found.feed,
                  reference: feed,
                  status: 'found',
                  ...(showLanguage && { showLanguage }),
                  ...(showTitle && { showTitle }),
                }
              : {
                  episodesInFeed,
                  feed: mergedCopy,
                  status: 'not_listed',
                  ...(hasMorePages && { hasMorePages: true }),
                  ...(oldestMs !== undefined && { oldestMs }),
                };
            results[position] = await proceed(lookup);
          }),
        );
      }),
    );
    return results;
  }

  /**
   * Follows `rel="next"` links from page 1 under the per-feed page/byte caps and per-call extra
   * fetch cap. Returns `true` when unread older pages remain (cap, deadline, or later-page error).
   */
  async #followPages<Operation extends 'episodes' | 'list'>(
    feedUrl: string,
    page1: Extract<FileReading<Operation>, { ok: true }>,
    extraCall: FileCall,
    tryClaimFetch: () => boolean,
    options: {
      hasMoreWork?: () => boolean;
      onPage: (
        reading: Extract<FileReading<Operation>, { ok: true }>,
        file: PublisherFile,
        excludeIds: string[],
      ) => void;
      question: (
        excludeIds: string[],
      ) => { operation: Operation } & FileOperations[Operation]['request'];
    },
  ): Promise<boolean> {
    const visited = new Set([normalizePageUrl(feedUrl), normalizePageUrl(page1.finalUrl)]);
    const seenIds = new Set(page1.answer.episodeIds ?? []);
    let bytesUsed = page1.bodyBytes;
    let pagesRead = 1;
    let nextUrl: string | undefined = page1.answer.nextPageUrl;

    while (nextUrl && (options.hasMoreWork?.() ?? true)) {
      if (extraCall.signal.aborted) {
        if (!isTimeout(extraCall.signal.reason)) throw extraCall.signal.reason;
        return true;
      }
      const normalizedNext = normalizePageUrl(nextUrl);
      if (visited.has(normalizedNext)) return false;
      if (pagesRead >= MAX_PAGES_PER_FEED || bytesUsed >= MAX_FEED_BYTES) return true;

      const excludeIds = [...seenIds];
      const pageFile: PublisherFile = { kind: 'feed', url: nextUrl };
      const reading: OptionalFileReading<Operation> = await this.#files.readOptional(
        pageFile,
        options.question(excludeIds),
        extraCall,
        tryClaimFetch,
      );
      if (!reading.ok || bytesUsed + reading.bodyBytes > MAX_FEED_BYTES) return true;

      visited.add(normalizedNext);
      visited.add(normalizePageUrl(reading.finalUrl));
      const pageIds = reading.answer.episodeIds ?? [];
      if (reading.answer.rawEpisodeCount === 0 || pageIds.length === 0) return false;

      pagesRead++;
      bytesUsed += reading.bodyBytes;
      for (const id of pageIds) seenIds.add(id);
      options.onPage(reading, pageFile, excludeIds);
      nextUrl = reading.answer.nextPageUrl;
    }
    return false;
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
      episodeId: episode.id,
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

function toEpisodeQuery(reference: EpisodeReference): EpisodeQuery {
  return 'id' in reference
    ? reference.id
    : {
        md5: reference.md5,
        ...(reference.fallbackId !== undefined && { fallbackId: reference.fallbackId }),
      };
}

function copyOf({ isStale, readAtMs }: { isStale: boolean; readAtMs: number }): FeedCopy {
  return { readAtMs, status: isStale ? 'stale' : 'ok' };
}

function mergeCopies(copies: readonly { isStale: boolean; readAtMs: number }[]): FeedCopy {
  let staleReadAtMs: number | undefined;
  for (const copy of copies) {
    if (!copy.isStale) continue;
    staleReadAtMs =
      staleReadAtMs === undefined ? copy.readAtMs : Math.min(staleReadAtMs, copy.readAtMs);
  }
  if (staleReadAtMs !== undefined) return { readAtMs: staleReadAtMs, status: 'stale' };
  const [first] = copies;
  return { readAtMs: first?.readAtMs ?? 0, status: 'ok' };
}

function mergeCounts(countsList: readonly FeedCounts[], hasMorePages: boolean): FeedCounts {
  let episodesInFeed = 0;
  let episodesWithChapters = 0;
  let episodesWithTranscript = 0;
  let matches = 0;
  let undatedLeftOut = 0;
  let newestMs: number | undefined;
  let oldestMs: number | undefined;
  for (const counts of countsList) {
    episodesInFeed += counts.episodesInFeed;
    episodesWithChapters += counts.episodesWithChapters;
    episodesWithTranscript += counts.episodesWithTranscript;
    matches += counts.matches;
    undatedLeftOut += counts.undatedLeftOut;
    if (counts.newestMs !== undefined) {
      newestMs = newestMs === undefined ? counts.newestMs : Math.max(newestMs, counts.newestMs);
    }
    if (counts.oldestMs !== undefined) {
      oldestMs = oldestMs === undefined ? counts.oldestMs : Math.min(oldestMs, counts.oldestMs);
    }
  }
  return {
    episodesInFeed,
    episodesWithChapters,
    episodesWithTranscript,
    matches,
    undatedLeftOut,
    ...(hasMorePages && { hasMorePages: true }),
    ...(newestMs !== undefined && { newestMs }),
    ...(oldestMs !== undefined && { oldestMs }),
  };
}

function normalizePageUrl(url: string): string {
  const parsed = URL.parse(url);
  if (!parsed) return url;
  parsed.hash = '';
  return parsed.href;
}

function createExtraFetchCap(): () => boolean {
  let used = 0;
  return () => {
    if (used >= MAX_EXTRA_FETCHES_PER_CALL) return false;
    used++;
    return true;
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
