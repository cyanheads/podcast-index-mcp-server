/**
 * @fileoverview The output schemas for a show, their Markdown twins, and the guidance for a
 * reference the catalog does not hold, with the notice and text helpers every tool uses.
 * @module mcp-server/tools/show-output
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  escapeMarkdownInline,
  markdown,
  markdownImage,
  markdownLink,
} from '@cyanheads/mcp-ts-core/utils';
import type { Replacement } from '@/services/catalog/catalog-queries.js';
import type { RelatedShow, Show } from '@/services/catalog/show-record.js';
import type { ShowReference } from '@/services/catalog/show-reference.js';
import { wholeNumberSchema } from './limits.js';

const feedId = wholeNumberSchema().describe(
  'Feed ID. Send it in shows, as to podcast_list_episodes.',
);
const title = z.string().optional().describe('Show title.');
const author = z.string().optional().describe('Author.');
const language = z.string().optional().describe('Language tag, lowercase.');
const categories = z.array(z.string()).describe('Podcast Index categories, lowercase.');
const episodeCount = wholeNumberSchema().describe('As of episodes_as_of; stops at 1,000 for most.');
const newestEpisode = z
  .string()
  .optional()
  .describe('As of episodes_as_of, YYYY-MM-DD. The feed may have newer ones.');
const newestDuration = wholeNumberSchema()
  .optional()
  .describe(
    'Reported seconds of the newest catalog enclosure as of episodes_as_of. It can be stale or atypical. Check individual lengths with podcast_list_episodes.',
  );
const episodesAsOf = z
  .string()
  .optional()
  .describe(
    'When Podcast Index last stored this feed’s episodes, YYYY-MM-DD; can be months before the snapshot. Old for a finished show too, so it does not say which: newest_in_feed from podcast_list_episodes does. Absent when unknown.',
  );
const popularity = wholeNumberSchema().describe(
  'Podcast Index’s own tier, 0 to 9; it publishes no formula.',
);
const recommendedBy = wholeNumberSchema().describe(
  'Derived: other authors who recommend it in their feeds.',
);

/** A whole catalog record. */
export const showSchema = z
  .object({
    feed_id: feedId,
    title,
    author,
    description: z
      .string()
      .optional()
      .describe(
        'Catalog description as Markdown. The source cuts descriptions at 1,000 characters. Use podcast_get_shows with feed_details for the publisher’s full text.',
      ),
    website: z.string().optional().describe('The show’s website, from its feed.'),
    feed_url: z.string().describe('RSS feed URL.'),
    image_url: z.string().optional().describe('Artwork URL.'),
    podcast_guid: z.string().optional().describe('Podcast GUID (podcast:guid).'),
    apple_id: wholeNumberSchema()
      .optional()
      .describe('Apple Podcasts show ID (also Wikidata property P5842).'),
    apple_url: z
      .string()
      .optional()
      .describe('Derived: Apple Podcasts page built from apple_id, not checked.'),
    podcast_index_url: z
      .string()
      .describe('Derived: Podcast Index page built from feed_id, not checked.'),
    language,
    categories,
    explicit: z.boolean().describe('Whether the catalog marks the show explicit.'),
    episode_count: episodeCount,
    newest_episode: newestEpisode,
    newest_duration_s: newestDuration,
    oldest_episode: z.string().optional().describe('As of episodes_as_of, YYYY-MM-DD.'),
    episodes_as_of: episodesAsOf,
    added: z.string().optional().describe('When Podcast Index listed it, YYYY-MM-DD.'),
    popularity,
    recommended_by: recommendedBy,
    copy_of: z
      .object({
        feed_id: wholeNumberSchema().describe('Feed ID of the likely original.'),
        title,
        confidence: z.number().describe('The source’s confidence in the label, 0 to 1.'),
      })
      .optional()
      .describe(
        'Podcast Index’s automated label: this feed probably re-hosts that show’s episodes. A likely classification to verify. The most confident pair when there are several. Absent when the catalog’s dates contradict which feed came first; podcast_get_related_shows still lists that pair.',
      ),
  })
  .describe('One show.') satisfies z.ZodType<Show>;

/** The shorter record in lists of connected shows. */
export const relatedShowSchema = z
  .object({
    feed_id: feedId,
    title,
    author,
    language,
    categories,
    episode_count: episodeCount,
    newest_episode: newestEpisode,
    newest_duration_s: newestDuration,
    episodes_as_of: episodesAsOf,
    popularity,
    recommended_by: recommendedBy,
  })
  .describe('One show.') satisfies z.ZodType<RelatedShow>;

/** Entries past a call's limit. `input` is the field they came from. */
export function deferredSchema(input: 'episodes' | 'shows') {
  return z
    .array(z.string())
    .describe(`References past this call’s limit, in input order, ready to send as ${input} next.`);
}

/** The `notice` every tool declares. */
export const noticeSchema = z
  .string()
  .optional()
  .describe('What was changed, left out or empty, and the call to make next.');

/** Prints a notice as text: it can quote a caller's words or a show's title. */
export const noticeTrailer = {
  render: (notice: string | undefined) => (notice ? `> ${escapeMarkdownInline(notice)}` : ''),
};

/** The notice fragments that apply, as one string, or `undefined` when there is nothing to say. */
export function joinNotices(fragments: readonly (string | undefined)[]): string | undefined {
  return fragments.filter(Boolean).join(' ') || undefined;
}

const count = (value: number) => value.toLocaleString('en-US');

/** A value to send back, as a code span: it is copied without escapes. */
export function code(value: number | string): string {
  return markdown().inlineCode(String(value)).build();
}

/** Published text of any length, fenced so that nothing in it runs as markup. */
export function block(text: string): string {
  return markdown().codeBlock(text, 'text').build().trimEnd();
}

/** `1 show`, `2,000 shows`. */
export function plural(value: number, noun: string): string {
  return `${count(value)} ${noun}${value === 1 ? '' : 's'}`;
}

/** What to say when a page starts after the last row. */
export function pastEndNotice(offset: number, total: number, limit: number, noun: string): string {
  return `Offset ${offset} is past the last of ${plural(total, noun)}. The last page starts at offset ${Math.floor((total - 1) / limit) * limit}.`;
}

/** What to say when entries were left for the next call. */
export function deferredNotice(
  deferred: readonly string[],
  input: 'episodes' | 'shows',
  handled: string,
): string | undefined {
  return deferred.length > 0
    ? `Only the first ${handled}. Call again with ${input} set to the ${deferred.length} in deferred.`
    : undefined;
}

/** A published name, or that the feed gives none. */
export function nameText(value: string | undefined): string {
  return value === undefined ? 'Not given' : escapeMarkdownInline(value);
}

/** The categories of a show, or that it has none. */
export function categoryText(values: readonly string[]): string {
  return `Categories: ${values.length > 0 ? escapeMarkdownInline(values.join(', ')) : 'none'}`;
}

/** The end of a phrase with a show's episode count or dates: when Podcast Index stored them. */
export function asOfText(show: Pick<Show, 'episodes_as_of'>): string {
  return `as of ${show.episodes_as_of ?? 'not given'}`;
}

/** Catalog date with the length only when reported. */
export function newestText(show: Pick<Show, 'newest_episode' | 'newest_duration_s'>): string {
  const length = show.newest_duration_s;
  return `newest ${show.newest_episode ?? 'not given'}${length === undefined ? '' : ` (${length} s)`}`;
}

/** A show's whole record, below a heading the caller writes. */
export function showLines(show: Show): string[] {
  const { copy_of: copy } = show;
  return [
    [
      `Feed ID ${code(show.feed_id)}`,
      `By ${nameText(show.author)}`,
      `${plural(show.episode_count, 'episode')}, ${newestText(show)}, oldest ${show.oldest_episode ?? 'not given'}, ${asOfText(show)}`,
      `Added ${show.added ?? 'not given'}`,
    ].join(' | '),
    [
      `Popularity tier ${show.popularity}`,
      `Recommended by ${count(show.recommended_by)}`,
      `Explicit: ${show.explicit ? 'yes' : 'no'}`,
      `Language: ${nameText(show.language)}`,
      categoryText(show.categories),
    ].join(' | '),
    [
      `Podcast GUID: ${show.podcast_guid === undefined ? 'Not given' : code(show.podcast_guid)}`,
      `Apple ID: ${show.apple_id === undefined ? 'Not given' : code(show.apple_id)}`,
    ].join(' | '),
    [
      show.website === undefined ? 'Website: Not given' : markdownLink('Website', show.website),
      markdownLink('Feed', show.feed_url),
      ...(show.apple_url === undefined ? [] : [markdownLink('Apple Podcasts', show.apple_url)]),
      markdownLink('Podcast Index', show.podcast_index_url),
    ].join(' | '),
    show.image_url === undefined ? 'Artwork: Not given' : markdownImage('Artwork', show.image_url),
    ...(copy
      ? [
          `Likely copy of: feed ${code(copy.feed_id)}, ${nameText(copy.title)} (confidence ${copy.confidence})`,
        ]
      : []),
    show.description === undefined ? 'Description: Not given' : block(show.description),
  ];
}

/** A connected show as one list item. `details` are what its list adds. */
export function relatedShowLine(show: RelatedShow, details: readonly string[] = []): string {
  return [
    `- **${nameText(show.title)}** (feed ${code(show.feed_id)}) by ${nameText(show.author)}`,
    `${plural(show.episode_count, 'episode')}, ${newestText(show)}, ${asOfText(show)}`,
    `Popularity tier ${show.popularity}`,
    `Recommended by ${count(show.recommended_by)}`,
    `Language: ${nameText(show.language)}`,
    categoryText(show.categories),
    ...details,
  ].join(' | ');
}

/** The inputs a call left for the next one. */
export function deferredLine(deferred: readonly string[]): string {
  return `Deferred: ${deferred.length > 0 ? deferred.map(code).join(', ') : 'none'}`;
}

const SEARCH_BY_TITLE = 'Find the show by its title with podcast_search_shows.';

/** A caller's reference, the chosen feed and the number of alternatives. */
export interface SharedIdentifier {
  count: number;
  feedId: number;
  input: string;
}

/** Report every ambiguous reference, including aliases collapsed into one feed or episode. */
export function sharedIdentifierNotice(matches: readonly SharedIdentifier[]): string | undefined {
  if (!matches.length) return;
  const choices = matches.map(
    ({ input, feedId, count }) =>
      `For “${input}” the catalog selected feed ${feedId} (${plural(count, 'other feed')} with the same identifier).`,
  );
  return `${choices.join(' ')} Use podcast_get_shows with ${matches.length === 1 ? 'that reference' : 'those references'} to list the alternatives.`;
}

/** A feed ID the caller can check separately. */
export const replacementSchema = wholeNumberSchema(1)
  .optional()
  .describe(
    'Suggested catalog feed ID for a retired ID. Never read in its place. Episode GUIDs may differ.',
  );

/** An ID to copy directly into another call. */
export function replacementLines(id: number | undefined): string[] {
  return id === undefined ? [] : [`Suggested replacement: feed ${code(id)}`];
}

/** What to tell a caller whose reference matched no show. */
export function missDetails(
  reference: ShowReference,
  snapshotDate: string,
  replacement?: Replacement,
): { guidance: string; replaced_by?: number } {
  if (!replacement || reference.kind !== 'feed_id')
    return { guidance: missGuidance(reference, snapshotDate) };
  const { feed_id: id, title: name } = replacement;
  return {
    replaced_by: id,
    guidance: `Feed ID ${reference.feedId} is retired. Try feed ${id}${name ? ` (${name})` : ''} from the catalog snapshot of ${snapshotDate}. Episode GUIDs may differ.`,
  };
}

function missGuidance(reference: ShowReference, snapshotDate: string): string {
  const snapshot = `the catalog snapshot of ${snapshotDate}`;
  switch (reference.kind) {
    case 'feed_id':
      return `No show has feed ID ${reference.feedId} in ${snapshot}. ${SEARCH_BY_TITLE}`;
    case 'apple_id':
      return `No show has Apple Podcasts ID ${reference.appleId} in ${snapshot}. ${SEARCH_BY_TITLE}`;
    case 'podcast_guid':
      return `No show has podcast GUID ${reference.guid} in ${snapshot}. ${SEARCH_BY_TITLE}`;
    case 'feed_url':
      return reference.platform === undefined
        ? `No show has this feed URL in ${snapshot}. ${SEARCH_BY_TITLE}`
        : `This link is not a feed URL in ${snapshot}, which holds no ${reference.platform} IDs. ${SEARCH_BY_TITLE}`;
    case 'unrecognized':
      return reference.platform === undefined
        ? `This is not a feed ID, podcast GUID, feed URL, Apple Podcasts ID or link, podcastindex.org link, or share link that holds the Apple ID, so nothing was looked up in ${snapshot}. ${SEARCH_BY_TITLE}`
        : `The catalog holds no ${reference.platform} IDs, so nothing was looked up in ${snapshot}. ${SEARCH_BY_TITLE}`;
  }
}
