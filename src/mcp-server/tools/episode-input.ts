/**
 * @fileoverview The `{feed_id}/{guid}` references the episode tools take: reading them, and
 * finding the feed of each in the catalog.
 * @module mcp-server/tools/episode-input
 */

import { z } from '@cyanheads/mcp-ts-core';
import { getCatalogService } from '@/services/catalog/catalog-service.js';
import type { Show } from '@/services/catalog/show-record.js';
import type { EpisodeReference, FeedReference } from '@/services/feeds/feed-operations.js';
import { collapseWhitespace } from '@/services/text/normalize.js';
import { MAX_ENTRIES } from './show-input.js';
import { missGuidance } from './show-output.js';

/** Split at the first slash, since about a quarter of GUIDs hold one themselves. */
const EPISODE_REFERENCE = /^(\d{1,15})\/(.+)$/;

/** @param handled What happens to the first entries and the rest, as the description's last sentence. */
export function episodesSchema(handled: string) {
  return z
    .array(z.string())
    .min(1)
    .max(MAX_ENTRIES)
    .describe(
      `Episodes, each as the episode value of a podcast_list_episodes row: {feed_id}/{guid}. ${handled}`,
    );
}

/** The message of the error for a call none of whose entries has the form. */
export const NO_EPISODE_REFERENCE =
  'None of the entries in episodes has the form {feed_id}/{guid}.';

/** One episode a caller named. */
export interface EpisodeInput {
  /** As sent, with its whitespace collapsed as the feed parser collapses a GUID's. */
  episode: string;
  /** Absent when the entry does not have the form. */
  reference?: { feedId: number; id: string };
}

/** Reads one reference. Text without the form is an entry without a `reference`. */
export function readEpisodeInput(value: string): EpisodeInput {
  const episode = collapseWhitespace(value);
  const [, feedId, id] = EPISODE_REFERENCE.exec(episode) ?? [];
  return { episode, ...(id !== undefined && { reference: { feedId: Number(feedId), id } }) };
}

/** The entries a call reads, and those left for the next one, both in input order. */
export interface EpisodeInputs {
  deferred: string[];
  /** Whether any entry, deferred ones included, has the form. */
  hasReference: boolean;
  taken: EpisodeInput[];
}

/** Reads the entries, with blanks and repeats dropped. */
export function readEpisodeInputs(episodes: readonly string[], maximum: number): EpisodeInputs {
  const inputs = [
    ...new Map(
      episodes.map(readEpisodeInput).map((input) => [input.episode, input] as const),
    ).values(),
  ].filter(({ episode }) => episode);
  return {
    taken: inputs.slice(0, maximum),
    deferred: inputs.slice(maximum).map(({ episode }) => episode),
    hasReference: inputs.some(({ reference }) => reference !== undefined),
  };
}

/** One entry with the feed service's answer, or why there was nothing to ask it. */
export type AnsweredEpisode<Answer> = { episode: string } & (
  | { answer: Answer; feed: FeedReference }
  | { guidance: string; miss: 'invalid_reference' | 'not_in_catalog' }
);

/**
 * Finds the feed of every entry in the catalog, and asks about those that have one.
 * @param ask Answers for each reference it is given, in that order.
 * @returns One per entry, in the order of the entries.
 */
export async function answerEpisodes<Inputs extends readonly EpisodeInput[], Answer extends object>(
  inputs: readonly [...Inputs],
  signal: AbortSignal,
  ask: (episodes: EpisodeReference[]) => Promise<Answer[]>,
): Promise<{ [Index in keyof Inputs]: AnsweredEpisode<Answer> }> {
  const feedIds = [...new Set(inputs.flatMap(({ reference }) => reference?.feedId ?? []))];
  const { result: lookups, snapshotDate } = await getCatalogService().lookup(
    feedIds.map((feedId) => ({ kind: 'feed_id', feedId })),
    signal,
  );
  const feeds = new Map(
    lookups.flatMap((lookup) =>
      lookup.found ? [[lookup.show.feed_id, toFeedReference(lookup.show)]] : [],
    ),
  );
  const asked = inputs.flatMap(({ reference }) => {
    const feed = reference && feeds.get(reference.feedId);
    return feed ? [{ feed, id: reference.id }] : [];
  });
  const answers = (await ask(asked)).values();
  const entries = inputs.map(({ episode, reference }): AnsweredEpisode<Answer> => {
    if (!reference) {
      return {
        episode,
        miss: 'invalid_reference',
        guidance:
          'This is not an episode value of the form {feed_id}/{guid}. Copy the episode value from a podcast_list_episodes row.',
      };
    }
    const { feedId } = reference;
    const feed = feeds.get(feedId);
    if (!feed) {
      return {
        episode,
        miss: 'not_in_catalog',
        guidance: missGuidance({ kind: 'feed_id', feedId }, snapshotDate),
      };
    }
    const { value: answer } = answers.next();
    if (!answer) throw new Error('The feed service left an episode without an answer.');
    return { answer, episode, feed };
  });
  return entries as { [Index in keyof Inputs]: AnsweredEpisode<Answer> };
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
