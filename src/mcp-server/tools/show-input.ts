/**
 * @fileoverview The `shows` input: its schema, and reading it as references, with blanks and
 * repeats dropped and what is past the per-call limit set aside.
 * @module mcp-server/tools/show-input
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  parseEpisodeLink,
  parseShowReference,
  type ShowReference,
} from '@/services/catalog/show-reference.js';
import { appleTitle } from '@/services/feeds/apple-title.js';
import { collapseWhitespace } from '@/services/text/normalize.js';
import { joinNotices } from './show-output.js';

/** The most entries an array input takes. What a call reads of them is up to each tool. */
export const MAX_ENTRIES = 1_000;

/** @param handled What happens to the first entries and the rest, as the description's last sentence. */
export function showsSchema(handled: string) {
  return z
    .array(z.string())
    .min(1)
    .max(MAX_ENTRIES)
    .describe(
      `Shows, each as a feed ID, podcast GUID, feed URL, Apple Podcasts ID or link, podcastindex.org link, or share link that holds the Apple ID, such as pod.link/1584274529. Not a title: find that with podcast_search_shows. ${handled}`,
    );
}

/** The message of the error for a call none of whose entries has an accepted form. */
export const NO_SHOW_REFERENCE =
  'None of the entries in shows is a feed ID, podcast GUID, feed URL, Apple Podcasts ID or link, podcastindex.org link, or share link that holds the Apple ID.';

/** One show a caller named. */
export interface ShowInput {
  /** As sent, on one line. */
  input: string;
  reference: ShowReference;
}

/** The entries a call reads, and those left for the next one, both in input order. */
export interface ShowInputs {
  deferred: string[];
  /** Whether any entry, deferred ones included, has an accepted form. */
  hasReference: boolean;
  taken: ShowInput[];
}

export function readShowInputs(shows: readonly string[], maximum: number): ShowInputs {
  const inputs = [
    ...new Set(
      shows.map((show) => {
        const trimmed = show.trim();
        // A space in the path or query of a feed URL is data, even next to another space.
        return /^https?:\/\//i.test(trimmed) && !/\p{Cc}|\p{Zl}|\p{Zp}/u.test(trimmed)
          ? trimmed
          : collapseWhitespace(show);
      }),
    ),
  ]
    .filter(Boolean)
    .map((input) => ({
      input,
      reference: parseShowReference(input),
    }));
  return {
    taken: inputs.slice(0, maximum),
    deferred: inputs.slice(maximum).map(({ input }) => input),
    hasReference: inputs.some(({ reference }) => reference.kind !== 'unrecognized'),
  };
}

/** Notes when any link sent to a show tool actually names a single episode. */
export function episodeLinkNotice(taken: readonly ShowInput[]): string | undefined {
  let shareCount = 0;
  let appleCount = 0;
  let hasTitle = false;
  for (const { input } of taken) {
    const link = parseEpisodeLink(input);
    if (!link) continue;
    if (link.kind === 'apple_episode') {
      appleCount++;
      hasTitle ||= !!(link.title && appleTitle(link.title));
    } else shareCount++;
  }
  return joinNotices([
    shareCount > 0
      ? shareCount === 1
        ? 'One link names a single episode; only its show was read here. Pass that link directly to podcast_get_episodes, podcast_search_transcripts or podcast_get_transcript for that episode.'
        : `${shareCount} links name single episodes; only their shows were read here. Pass those links directly to podcast_get_episodes, podcast_search_transcripts or podcast_get_transcript for those episodes.`
      : undefined,
    appleCount > 0
      ? appleCount === 1
        ? 'One Apple Podcasts link names an episode (?i=). Only the show was read here.'
        : `${appleCount} Apple Podcasts links name episodes (?i=). Only the shows were read here.`
      : undefined,
    hasTitle
      ? 'For links with an episode title in the path, try podcast_get_episodes to match that title.'
      : undefined,
    appleCount > 0
      ? 'Search by title with podcast_list_episodes and use the episode reference it returns.'
      : undefined,
  ]);
}
