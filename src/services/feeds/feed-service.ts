/**
 * @fileoverview Episodes, chapters and transcripts as the tools use them, read live from each
 * publisher's feed. The serving thread only moves bytes and merges pages: a worker thread
 * parses, caches and searches.
 * @module services/feeds/feed-service
 */

import type { RequestContext } from '@cyanheads/mcp-ts-core/utils';
import { urlKey } from '@/services/catalog/schema.js';
import { createPublicFetch, type PublicFetch } from '@/services/public-fetch.js';
import { isTimeout } from '@/services/worker-client.js';
import { appleTitle } from './apple-title.js';
import type { EpisodeQuery, FeedEpisode, TitleMatch } from './feed-episodes.js';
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
  type PageStop,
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
import { FEED_FAILURE_REASONS, TRANSCRIPT_FAILURE_REASONS } from './types.js';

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
  /** The same instant for every page and its rendered dates, even across UTC midnight. */
  nowMs?: number;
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
    { feeds, limit, offset, order, fullCount, ...filter }: EpisodeListRequest,
    call: FeedCall,
  ): Promise<EpisodeListing> {
    const fileCall = toFileCall(call);
    const extraCall: FileCall = { ...fileCall, priority: 'low' };
    const tryClaimFetch = createExtraFetchCap();
    const nowMs = call.nowMs ?? Date.now();
    const end = offset + limit;
    const quick =
      !fullCount && order === 'newest' && filter.untilMs === undefined && !filter.query?.asTitle;
    const question = { ...filter, nowMs, order, operation: 'list' } as const;
    const skip = feeds.length === 1 ? offset : 0;
    // Finish page 1 for every show before drawing a slot for a continuation.
    const first = await Promise.all(
      feeds.map(async (feed) => ({
        feed,
        page: await this.#files.read(
          feedFile(feed),
          {
            ...question,
            skip,
            count: end - skip,
            mergePages: true,
            ...(feed.language && { showLanguage: feed.language }),
          },
          fileCall,
        ),
      })),
    );

    type Page = Extract<FileReading<'list'>, { ok: true }>;
    const collected = await Promise.all(
      first.map(async ({ feed, page }) => {
        if (!page.ok) return { feed, ...page };
        const pages: [Page, ...Page[]] = [page];
        let matches = page.answer.counts.matches;
        const showLanguage = page.answer.showLanguage ?? feed.language;
        const pageStop = page.answer.nextPageUrl
          ? await this.#followPages<'list'>(feed.feedUrl, page, extraCall, tryClaimFetch, {
              hasMoreWork: () => !quick || matches < end,
              onPage: (reading) => {
                pages.push(reading);
                matches += reading.answer.counts.matches;
              },
              question: (excludeIds) => ({
                ...question,
                excludeIds,
                skip: 0,
                count: end,
                ...(showLanguage && { showLanguage }),
                showPeople: page.answer.showPeople ?? [],
              }),
            })
          : undefined;
        return { ok: true as const, feed, pages, pageStop };
      }),
    );

    // A later title can change the reading on every page, even when the deadline has passed.
    const notAsWord = collected.some(
      (entry) => entry.ok && entry.pages.some((page) => page.answer.hasNotTitle),
    );
    const rows: ListedEpisode[] = [];
    const reports = collected.map((entry): FeedReport => {
      const { feedId, title: catalogTitle } = entry.feed;
      if (!entry.ok) {
        return {
          feedId,
          ...(catalogTitle && { title: catalogTitle }),
          ...toFeedFailure(entry),
        };
      }
      const title = entry.pages[0].answer.title || catalogTitle;
      const answers = entry.pages.map(({ answer }) =>
        notAsWord && answer.literal ? answer.literal : answer,
      );
      for (const answer of answers) {
        for (const row of answer.rows)
          rows.push({ ...row, feedId, ...(title && { showTitle: title }) });
      }
      return {
        feedId,
        ...(title && { title }),
        ...mergeCopies(entry.pages),
        ...mergeCounts(
          answers.map((answer) => answer.counts),
          entry.pageStop,
          nowMs,
        ),
      };
    });
    rows.sort(byPublished(order));
    const onlyPage = first.length === 1 ? first[0]?.page : undefined;
    const start = onlyPage?.ok && !onlyPage.answer.nextPageUrl ? 0 : offset;
    return {
      episodes: rows.slice(start, start + limit),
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
    const nowMs = call.nowMs ?? Date.now();
    return Promise.all(
      feeds.map(async (feed): Promise<FeedDetailsResult> => {
        const { feedId } = feed;
        const reading = await this.#files.read(
          feedFile(feed),
          { operation: 'details', nowMs },
          fileCall,
        );
        if (!reading.ok) return { feedId, ...toFeedFailure(reading) };
        const { newFeedUrl, ...details } = reading.answer;
        return {
          feedId,
          ...copyOf(reading),
          ...details,
          ...(newFeedUrl && urlKey(newFeedUrl) !== urlKey(feed.feedUrl) && { newFeedUrl }),
        };
      }),
    );
  }

  /** The passages of each episode's transcript that match, in the order of the references. */
  searchTranscripts(
    { episodes, language, matchOffset = 0, matchesPerEpisode, query }: TranscriptSearchRequest,
    call: FeedCall,
  ): Promise<TranscriptSearch[]> {
    const fileCall = toFileCall(call);
    const question = { count: matchesPerEpisode, matchOffset, operation: 'search', query } as const;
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
   * page 1 to finish before following `rel="next"`. Title searches need all pages to prove uniqueness.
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
        const titles = new Map<number, TitleMatch>();
        const showTitle = page1.answer.title ?? feed.title;
        const showLanguage = page1.answer.language ?? feed.language;
        const needsTitles = group.some(([, reference]) => 'appleTitle' in reference);
        const showKeys = needsTitles
          ? [feed.title, page1.answer.title].map((name) => name && appleTitle(name)?.key)
          : [];
        const addTitle = (index: number, match: TitleMatch) => {
          const reference = group[index]?.[1];
          if (
            !match.exact &&
            reference &&
            'appleTitle' in reference &&
            showKeys.includes(reference.appleTitle.key)
          )
            return;
          const prior = titles.get(index);
          if (!prior || (match.exact && !prior.exact)) {
            titles.set(index, match);
          } else if (prior.exact === match.exact) {
            for (const candidate of match.candidates) prior.candidates.push(candidate);
            delete prior.episode;
          }
        };
        const fallbackByIndex = new Map<number, { episode: FeedEpisode; feed: FeedCopy }>();
        // Each page answers only the still-open positions, in request order.
        let missing = group.map((_, index) => index);
        const answerFound = (episode: FeedEpisode, copy: FeedCopy) =>
          proceed({
            episode,
            feed: copy,
            reference: feed,
            status: 'found',
            ...(showLanguage && { showLanguage }),
            ...(showTitle && { showTitle }),
          });
        const collect = async (reading: Extract<FileReading<'episodes'>, { ok: true }>) => {
          const { episodes, fallbackEpisodes, titles } = reading.answer;
          const copy = copyOf(reading);
          missing = missing.filter((index, offset) => {
            const title = titles?.get(offset);
            if (title) addTitle(index, title);
            const episode = episodes[offset];
            if (episode) {
              foundByIndex.set(index, { episode, feed: copy });
              return false;
            }
            const fallback = fallbackEpisodes?.[offset];
            if (fallback && !fallbackByIndex.has(index)) {
              fallbackByIndex.set(index, { episode: fallback, feed: copy });
            }
            return true;
          });
          // A title-only continuation can exhaust the deadline for a known episode's files.
          if (
            needsTitles &&
            reading.answer.nextPageUrl &&
            foundByIndex.size &&
            missing.every((index) => {
              const reference = group[index]?.[1];
              return reference && 'appleTitle' in reference;
            })
          ) {
            await Promise.all(
              group.map(async ([position], index) => {
                const found = foundByIndex.get(index);
                if (found) results[position] = await answerFound(found.episode, found.feed);
              }),
            );
            foundByIndex.clear();
          }
        };
        await collect(page1);

        let episodesInFeed = page1.answer.episodesInFeed;
        let oldestMs = page1.answer.oldestMs;
        const usedCopies: [CopyInfo, ...CopyInfo[]] = [page1];
        let pageStop: PageStop | undefined;

        if (missing.length > 0 && page1.answer.nextPageUrl) {
          // Wait for every named show's page 1 before drawing a slot for page 2+.
          await allPage1s;
          const showPeople = page1.answer.showPeople ?? [];
          pageStop = await this.#followPages<'episodes'>(
            feed.feedUrl,
            page1,
            extraCall,
            tryClaimFetch,
            {
              hasMoreWork: () => missing.length > 0,
              followOverlaps: needsTitles,
              onPage: (reading) => {
                episodesInFeed += reading.answer.episodesInFeed;
                if (reading.answer.oldestMs !== undefined) {
                  oldestMs =
                    oldestMs === undefined
                      ? reading.answer.oldestMs
                      : Math.min(oldestMs, reading.answer.oldestMs);
                }
                usedCopies.push(reading);

                return collect(reading);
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

        const mergedCopy = mergeCopies(usedCopies);
        if (!pageStop) {
          for (const [index, match] of titles) {
            if (match.episode)
              foundByIndex.set(index, { episode: match.episode, feed: mergedCopy });
          }
        }

        await Promise.all(
          group.map(async ([position, reference], index) => {
            if (position in results) return;
            const found = foundByIndex.get(index);
            results[position] = found
              ? await answerFound(found.episode, found.feed)
              : await proceed({
                  episodesInFeed,
                  feed: mergedCopy,
                  status: 'not_listed',
                  ...('appleTitle' in reference && {
                    candidates: titles.get(index)?.candidates ?? [],
                  }),
                  ...(pageStop && { hasMorePages: true, pageStop }),
                  ...(oldestMs !== undefined && { oldestMs }),
                });
          }),
        );
      }),
    );
    return results;
  }

  /**
   * Follows `rel="next"` links from page 1 under the per-feed page/byte caps and per-call extra
   * fetch cap. Returns the reason a linked page was left unread.
   */
  async #followPages<Operation extends 'episodes' | 'list'>(
    feedUrl: string,
    page1: Extract<FileReading<Operation>, { ok: true }>,
    extraCall: FileCall,
    tryClaimFetch: () => boolean,
    options: {
      hasMoreWork: () => boolean;
      followOverlaps?: boolean;
      onPage: (reading: Extract<FileReading<Operation>, { ok: true }>) => void | Promise<void>;
      question: (
        excludeIds: string[],
      ) => { operation: Operation } & FileOperations[Operation]['request'];
    },
  ): Promise<PageStop | undefined> {
    const visited = new Set([normalizePageUrl(feedUrl), normalizePageUrl(page1.finalUrl)]);
    const seenIds = new Set(page1.answer.episodeIds ?? []);
    let bytesUsed = page1.bodyBytes;
    let pagesRead = 1;
    let nextUrl: string | undefined = page1.answer.nextPageUrl;

    while (nextUrl) {
      if (extraCall.signal.aborted) {
        if (!isTimeout(extraCall.signal.reason)) throw extraCall.signal.reason;
        return 'retry';
      }
      const normalizedNext = normalizePageUrl(nextUrl);
      if (visited.has(normalizedNext)) return;
      if (pagesRead >= MAX_PAGES_PER_FEED || bytesUsed >= MAX_FEED_BYTES) return 'limit';
      if (!options.hasMoreWork()) return 'enough';

      const excludeIds = [...seenIds];
      const pageFile: PublisherFile = { kind: 'feed', url: nextUrl };
      const reading: OptionalFileReading<Operation> = await this.#files.readOptional(
        pageFile,
        options.question(excludeIds),
        extraCall,
        tryClaimFetch,
      );
      if (!reading.ok)
        return 'reason' in reading && reading.reason === 'too_large' ? 'limit' : 'retry';
      if (bytesUsed + reading.bodyBytes > MAX_FEED_BYTES) return 'limit';

      visited.add(normalizedNext);
      visited.add(normalizePageUrl(reading.finalUrl));
      const pageIds = reading.answer.episodeIds ?? [];
      if (!options.followOverlaps && (reading.answer.rawEpisodeCount === 0 || pageIds.length === 0))
        return;

      pagesRead++;
      bytesUsed += reading.bodyBytes;
      for (const id of pageIds) seenIds.add(id);
      await options.onPage(reading);
      nextUrl = reading.answer.nextPageUrl;
    }
    return undefined;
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
      ...(episode.pageUrl !== undefined && { pageUrl: episode.pageUrl }),
      ...(episode.publishedMs !== undefined && { publishedMs: episode.publishedMs }),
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
  if ('appleTitle' in reference) return { appleTitle: reference.appleTitle };
  return 'id' in reference
    ? reference.id
    : {
        md5: reference.md5,
        ...(reference.fallbackId !== undefined && { fallbackId: reference.fallbackId }),
      };
}

interface CopyInfo {
  isStale: boolean;
  readAtMs: number;
}

function copyOf({ isStale, readAtMs }: CopyInfo): FeedCopy {
  return { readAtMs, status: isStale ? 'stale' : 'ok' };
}

function mergeCopies(copies: readonly [CopyInfo, ...CopyInfo[]]): FeedCopy {
  let staleReadAtMs: number | undefined;
  for (const copy of copies) {
    if (!copy.isStale) continue;
    staleReadAtMs =
      staleReadAtMs === undefined ? copy.readAtMs : Math.min(staleReadAtMs, copy.readAtMs);
  }
  if (staleReadAtMs !== undefined) return { readAtMs: staleReadAtMs, status: 'stale' };
  return { readAtMs: copies[0].readAtMs, status: 'ok' };
}

function mergeCounts(
  countsList: readonly FeedCounts[],
  pageStop: PageStop | undefined,
  nowMs: number,
): FeedCounts {
  let newestToDateMs: number | undefined;
  let episodesInFeed = 0;
  let episodesWithChapters = 0;
  let episodesWithNumber = 0;
  let episodesWithTranscript = 0;
  let matches = 0;
  let undatedLeftOut = 0;
  let newestMs: number | undefined;
  let oldestMs: number | undefined;
  for (const counts of countsList) {
    episodesInFeed += counts.episodesInFeed;
    episodesWithChapters += counts.episodesWithChapters;
    episodesWithNumber += counts.episodesWithNumber;
    episodesWithTranscript += counts.episodesWithTranscript;
    matches += counts.matches;
    undatedLeftOut += counts.undatedLeftOut;
    if (counts.newestMs !== undefined) {
      const elapsed = counts.newestMs <= nowMs ? counts.newestMs : counts.newestToDateMs;
      if (elapsed !== undefined) newestToDateMs = Math.max(newestToDateMs ?? elapsed, elapsed);
      newestMs = newestMs === undefined ? counts.newestMs : Math.max(newestMs, counts.newestMs);
    }
    if (counts.oldestMs !== undefined) {
      oldestMs = oldestMs === undefined ? counts.oldestMs : Math.min(oldestMs, counts.oldestMs);
    }
  }
  return {
    episodesInFeed,
    episodesWithChapters,
    episodesWithNumber,
    episodesWithTranscript,
    matches,
    undatedLeftOut,
    ...(pageStop && { hasMorePages: true, pageStop }),
    ...(newestMs !== undefined &&
      newestMs > nowMs &&
      newestToDateMs !== undefined && { newestToDateMs }),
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
