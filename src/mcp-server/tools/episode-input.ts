/**
 * @fileoverview The episode references the episode tools take (`{feed_id}/{guid}` or
 * `pod.link`/`episodes.fm` episode links): reading them, finding each feed in the catalog,
 * deduplicating after resolution, and explaining Apple Podcasts `?i=` links.
 * @module mcp-server/tools/episode-input
 */

import { z } from '@cyanheads/mcp-ts-core';
import { getCatalogService } from '@/services/catalog/catalog-service.js';
import type { Show } from '@/services/catalog/show-record.js';
import { parseEpisodeLink, type ShowReference } from '@/services/catalog/show-reference.js';
import type { EpisodeReference, FeedReference } from '@/services/feeds/feed-operations.js';
import { collapseWhitespace } from '@/services/text/normalize.js';
import { MAX_ENTRIES } from './show-input.js';
import { missGuidance, type SharedIdentifier, sharedIdentifierNotice } from './show-output.js';

/** Split at the first slash, since about a quarter of GUIDs hold one themselves. */
const EPISODE_REFERENCE = /^(\d{1,15})\/(.+)$/;

/** @param handled What happens to the first entries and the rest, as the description's last sentence. */
export function episodesSchema(handled: string) {
  return z
    .array(z.string())
    .min(1)
    .max(MAX_ENTRIES)
    .describe(
      `Episodes, each as the episode value of a podcast_list_episodes row ({feed_id}/{guid}) or a pod.link or episodes.fm episode link. ${handled}`,
    );
}

/** The message of the error for a call none of whose entries has an accepted form. */
export const NO_EPISODE_REFERENCE =
  'None of the entries in episodes is a {feed_id}/{guid} value or a pod.link or episodes.fm episode link.';

const APPLE_EPISODE_PROBLEM =
  'Apple Podcasts links identify episodes by Apple’s own episode number (?i=), which podcast feeds do not carry.';
const APPLE_EPISODE_HINT =
  'Pass the Apple Podcasts link to podcast_list_episodes and search by episode title (the link’s path often spells the title out).';
const APPLE_EPISODE_GUIDANCE = `${APPLE_EPISODE_PROBLEM} ${APPLE_EPISODE_HINT}`;
const INVALID_EPISODE_GUIDANCE =
  'This is not a {feed_id}/{guid} value or a pod.link or episodes.fm episode link. Copy the episode value from a podcast_list_episodes row, or send a pod.link or episodes.fm episode link.';

/** A parsed episode reference ready for catalog and feed lookup. */
export type ParsedEpisodeReference =
  | { feedId: number; id: string; kind: 'feed_guid' }
  | { appleId: number; id: string; kind: 'share_guid' }
  | { appleId: number; fallbackId?: string; kind: 'share_md5'; md5: string };

/** One episode a caller named. */
export interface EpisodeInput {
  /** Set when the entry is an Apple Podcasts `?i=` link, whose episode number feeds do not carry. */
  appleEpisode?: true;
  /** As sent, with its whitespace collapsed as the feed parser collapses a GUID's. */
  episode: string;
  /** Absent when the entry does not have an accepted form. */
  reference?: ParsedEpisodeReference;
}

/** Reads one reference. Text without an accepted form is an entry without a `reference`. */
export function readEpisodeInput(value: string): EpisodeInput {
  const episode = collapseWhitespace(value);
  const [, feedId, id] = EPISODE_REFERENCE.exec(episode) ?? [];
  if (id !== undefined) {
    return { episode, reference: { feedId: Number(feedId), id, kind: 'feed_guid' } };
  }
  const link = parseEpisodeLink(episode);
  if (!link) return { episode };
  if (link.kind === 'apple_episode') return { appleEpisode: true, episode };
  return { episode, reference: link };
}

/** The entries a call reads, and those left for the next one, both in input order. */
export interface EpisodeInputs {
  /** Whether all, some, or none of the non-blank entries are Apple Podcasts `?i=` links. */
  appleEpisodes: 'all' | 'none' | 'some';
  deferred: string[];
  /** Whether any entry, deferred ones included, has an accepted form. */
  hasReference: boolean;
  taken: EpisodeInput[];
}

/** Reads the entries, with blanks and exact repeats dropped. */
export function readEpisodeInputs(episodes: readonly string[], maximum: number): EpisodeInputs {
  const inputs = [
    ...new Map(
      episodes.map(readEpisodeInput).map((input) => [input.episode, input] as const),
    ).values(),
  ].filter(({ episode }) => episode);
  const appleCount = inputs.filter(({ appleEpisode }) => appleEpisode).length;
  return {
    appleEpisodes: appleCount === 0 ? 'none' : appleCount === inputs.length ? 'all' : 'some',
    taken: inputs.slice(0, maximum),
    deferred: inputs.slice(maximum).map(({ episode }) => episode),
    hasReference: inputs.some(({ reference }) => reference !== undefined),
  };
}

/** Message and optional recovery override for `invalid_episode_reference` on a batch call. */
export function invalidEpisodeInputsFailure({
  appleEpisodes,
}: Pick<EpisodeInputs, 'appleEpisodes'>): [message: string, data?: { recovery: { hint: string } }] {
  if (appleEpisodes === 'all') {
    return [APPLE_EPISODE_PROBLEM, { recovery: { hint: APPLE_EPISODE_HINT } }];
  }
  if (appleEpisodes === 'some') {
    return [
      `${NO_EPISODE_REFERENCE} ${APPLE_EPISODE_PROBLEM}`,
      {
        recovery: {
          hint: `${APPLE_EPISODE_HINT} Or copy the episode value from a podcast_list_episodes row, or send a pod.link or episodes.fm episode link.`,
        },
      },
    ];
  }
  return [NO_EPISODE_REFERENCE];
}

/** Message and optional recovery override for `invalid_episode_reference` on a single-episode call. */
export function invalidEpisodeInputFailure({
  appleEpisode,
  episode,
}: EpisodeInput): [message: string, data?: { recovery: { hint: string } }] {
  if (appleEpisode) {
    return [
      `${APPLE_EPISODE_PROBLEM} Received: "${episode}".`,
      { recovery: { hint: APPLE_EPISODE_HINT } },
    ];
  }
  return [
    `episode is not a {feed_id}/{guid} value or a pod.link or episodes.fm episode link: "${episode}".`,
  ];
}

/** One entry with the feed service's answer, or why there was nothing to ask it. */
export type AnsweredEpisode<Answer> = {
  /** Canonical `{feed_id}/{guid}`, or the sent value when it could not be resolved to one. */
  episode: string;
  /** The sent reference, present only when it differs from `episode`. */
  input?: string;
} & (
  | { answer: Answer; feed: FeedReference }
  | { guidance: string; miss: 'invalid_reference' | 'not_in_catalog' }
);

function resolvedEpisodeId(answer: object): string | undefined {
  if ('episodeId' in answer && typeof answer.episodeId === 'string') return answer.episodeId;
  if (
    'episode' in answer &&
    typeof answer.episode === 'object' &&
    answer.episode !== null &&
    'id' in answer.episode &&
    typeof answer.episode.id === 'string'
  ) {
    return answer.episode.id;
  }
  return undefined;
}

/**
 * Finds the feed of every entry in the catalog, asks about those that have one, and collapses
 * duplicates across `{feed_id}/{guid}`, base64, and MD5 links after resolution.
 * @param ask Answers for each reference it is given, in that order.
 * @returns Deduplicated entries in first-seen order and a notice for shared Apple IDs before deduplication.
 */
export async function answerEpisodes<Answer extends object>(
  inputs: readonly EpisodeInput[],
  signal: AbortSignal,
  ask: (episodes: EpisodeReference[]) => Promise<Answer[]>,
): Promise<{ entries: AnsweredEpisode<Answer>[]; sharedNotice: string | undefined }> {
  const feedIds = [
    ...new Set(
      inputs.flatMap(({ reference }) =>
        reference?.kind === 'feed_guid' ? [reference.feedId] : [],
      ),
    ),
  ];
  const appleIds = [
    ...new Set(
      inputs.flatMap(({ reference }) =>
        reference && reference.kind !== 'feed_guid' ? [reference.appleId] : [],
      ),
    ),
  ];
  const catalogRefs: ShowReference[] = [
    ...feedIds.map((feedId): ShowReference => ({ kind: 'feed_id', feedId })),
    ...appleIds.map((appleId): ShowReference => ({ kind: 'apple_id', appleId })),
  ];
  const { result: lookups, snapshotDate } = await getCatalogService().lookup(catalogRefs, signal);

  const feedsByFeedId = new Map<number, FeedReference>();
  for (const [index, feedId] of feedIds.entries()) {
    const lookup = lookups[index];
    if (lookup?.found) feedsByFeedId.set(feedId, toFeedReference(lookup.show));
  }
  const feedsByAppleId = new Map<number, { feed: FeedReference; count: number | undefined }>();
  for (const [index, appleId] of appleIds.entries()) {
    const lookup = lookups[feedIds.length + index];
    if (lookup?.found)
      feedsByAppleId.set(appleId, {
        feed: toFeedReference(lookup.show),
        count: lookup.other_match_count,
      });
  }

  type Planned =
    | { feed: FeedReference; knownId?: string; sent: string; kind: 'asked' }
    | {
        guidance: string;
        kind: 'miss';
        miss: 'invalid_reference' | 'not_in_catalog';
        sent: string;
      };

  const planned: Planned[] = [];
  const asked: EpisodeReference[] = [];
  const seenBeforeFeed = new Set<string>();
  const shared: SharedIdentifier[] = [];

  for (const { appleEpisode, episode: sent, reference } of inputs) {
    if (!reference) {
      planned.push({
        guidance: appleEpisode ? APPLE_EPISODE_GUIDANCE : INVALID_EPISODE_GUIDANCE,
        kind: 'miss',
        miss: 'invalid_reference',
        sent,
      });
      continue;
    }
    const apple =
      reference.kind === 'feed_guid' ? undefined : feedsByAppleId.get(reference.appleId);
    if (apple?.count) shared.push({ input: sent, feedId: apple.feed.feedId, count: apple.count });
    const feed = reference.kind === 'feed_guid' ? feedsByFeedId.get(reference.feedId) : apple?.feed;
    if (!feed) {
      const missingRef: ShowReference =
        reference.kind === 'feed_guid'
          ? { kind: 'feed_id', feedId: reference.feedId }
          : { kind: 'apple_id', appleId: reference.appleId };
      planned.push({
        guidance: missGuidance(missingRef, snapshotDate),
        kind: 'miss',
        miss: 'not_in_catalog',
        sent,
      });
      continue;
    }
    if (reference.kind === 'share_md5') {
      const key = `md5:${feed.feedId}/${reference.md5}`;
      if (seenBeforeFeed.has(key)) continue;
      seenBeforeFeed.add(key);
      asked.push({
        feed,
        md5: reference.md5,
        ...(reference.fallbackId !== undefined && { fallbackId: reference.fallbackId }),
      });
      planned.push({ feed, kind: 'asked', sent });
    } else {
      const key = `id:${feed.feedId}/${reference.id}`;
      if (seenBeforeFeed.has(key)) continue;
      seenBeforeFeed.add(key);
      asked.push({ feed, id: reference.id });
      planned.push({ feed, kind: 'asked', knownId: reference.id, sent });
    }
  }

  const answers = (await ask(asked)).values();
  const seenCanonical = new Set<string>();
  const entries: AnsweredEpisode<Answer>[] = [];

  for (const item of planned) {
    if (item.kind === 'miss') {
      entries.push({ episode: item.sent, guidance: item.guidance, miss: item.miss });
      continue;
    }
    const { value: answer } = answers.next();
    if (!answer) throw new Error('The feed service left an episode without an answer.');
    const resolvedId = resolvedEpisodeId(answer);
    const id = resolvedId ?? item.knownId;
    const episode = id !== undefined ? `${item.feed.feedId}/${id}` : item.sent;
    if (id !== undefined) {
      if (seenCanonical.has(episode)) continue;
      seenCanonical.add(episode);
    }
    entries.push({
      answer,
      episode,
      feed: item.feed,
      ...(episode !== item.sent && { input: item.sent }),
    });
  }
  return { entries, sharedNotice: sharedIdentifierNotice(shared) };
}

/** Single-episode wrapper around {@link answerEpisodes} for tools that read one episode. */
export async function answerEpisode<Answer extends object>(
  input: EpisodeInput,
  signal: AbortSignal,
  ask: (episode: EpisodeReference) => Promise<Answer>,
): Promise<{ entry: AnsweredEpisode<Answer>; sharedNotice: string | undefined }> {
  const {
    entries: [entry],
    sharedNotice,
  } = await answerEpisodes([input], signal, (episodes) => Promise.all(episodes.map(ask)));
  if (!entry) throw new Error('The feed service left the episode without an answer.');
  return { entry, sharedNotice };
}

/** What the feed service needs to know of a show. */
export function toFeedReference({ feed_id, feed_url, language, title }: Show): FeedReference {
  return {
    feedId: feed_id,
    feedUrl: feed_url,
    ...(language !== undefined && { language }),
    ...(title !== undefined && { title }),
  };
}
