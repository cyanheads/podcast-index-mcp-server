/**
 * @fileoverview Tool that searches the podcast catalog by words, filters, or both.
 * @module mcp-server/tools/definitions/podcast-search-shows
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getCatalogService } from '@/services/catalog/catalog-service.js';
import type { NoMatch } from '@/services/catalog/show-search.js';
import { displayTerm } from '@/services/text/normalize.js';
import { LOWERCASE_OR_NOTICE, type ParsedQuery, parseQuery } from '@/services/text/query-parser.js';
import { firstSecond, parseDateInput, readDateInput } from '../date-input.js';
import { limitSchema, offsetSchema, resolveLimit, wholeNumberSchema } from '../limits.js';
import {
  joinNotices,
  nameText,
  noticeSchema,
  noticeTrailer,
  pastEndNotice,
  plural,
  showLines,
  showSchema,
} from '../show-output.js';

const NAME = 'podcast_search_shows';
const MAX_LIMIT = 750;
const SHOW_NOT_AS_WORD =
  'A matching show title contains NOT, so NOT was searched for as a word. To leave a word out, put - before it.';
const SHOW_DASH_AS_TITLE =
  'A show has this title, so the dash was searched as punctuation instead of an exclusion. To leave a word out, put - before it.';

const FIELD_NAMES = {
  all: 'title, author or description',
  title: 'title',
  author: 'author',
} as const;

const present = (values: readonly string[] | undefined) =>
  (values ?? []).filter((value) => value.trim());

const quoted = (words: readonly string[]) => words.map((word) => `"${word}"`).join(' and ');

/** Whether a start date is later than the day of the snapshot. */
const isPast = (startDate: number | undefined, snapshotDate: string) =>
  (startDate ?? 0) > (parseDateInput(snapshotDate, 'end')?.second ?? Number.POSITIVE_INFINITY);

/**
 * Says so when a start date is past the snapshot. The catalog holds nothing that new, so an empty
 * result would otherwise read as no show having published since.
 */
function pastSnapshotNotice(
  dates: Readonly<Record<string, number | undefined>>,
  snapshotDate: string,
): string | undefined {
  const late = Object.keys(dates).filter((field) => isPast(dates[field], snapshotDate));
  if (late.length === 0) return;
  return `${late.join(' and ')} ${late.length === 1 ? 'is' : 'are'} later than the catalog snapshot of ${snapshotDate}, which holds nothing newer. Use a date up to then; for what shows have published since, call podcast_list_episodes, which reads their feeds live.`;
}

/** The filter whose removal finds the most. */
const widestChange = ({ without_filter: changes }: NoMatch) =>
  changes.toSorted((a, b) => b.matches - a.matches)[0];

/**
 * Says that `published_since` can leave out a show that still publishes, and how to check one.
 * Nothing when it left out no show, since the search finds none without it either.
 */
function publishedSinceNotice(noMatch: NoMatch | undefined): string | undefined {
  const leftOut = noMatch?.without_filter.find(({ filter }) => filter === 'published_since');
  if (leftOut?.matches === 0) return;
  if (noMatch && widestChange(noMatch) === leftOut) {
    return leftOut?.matches === 1
      ? 'newest_episode can be months old, so podcast_list_episodes with limit 1 and the feed_id shows whether it still publishes.'
      : 'newest_episode can be months old, so podcast_list_episodes with limit 1 and their feed_id values shows which still publish.';
  }
  return 'published_since can leave out shows that still publish, as newest_episode can be months old. To check one, find it without published_since and send its feed_id to podcast_list_episodes with limit 1.';
}

/** Why nothing matched, and the one change that would find the most. */
function zeroNotice(
  query: ParsedQuery | undefined,
  searchIn: keyof typeof FIELD_NAMES,
  noMatch: NoMatch | undefined,
): string {
  if (!noMatch) return 'No show matches. Leave out a word or a filter and search again.';
  const best = widestChange(noMatch);
  const found =
    best && best.matches > 0
      ? `${plural(best.matches, 'show')} ${best.matches === 1 ? 'matches' : 'match'}`
      : undefined;
  if (found && best?.filter === 'search_in') {
    return `No show matches in its ${FIELD_NAMES[searchIn]} alone. ${found} in any field: search again with search_in "all".`;
  }
  const unmatched = new Set(
    noMatch.words.filter(({ matches }) => matches === 0).map(({ word }) => word),
  );
  const missing = (query?.groups ?? [])
    .map((group) => group.map((term) => query?.dotted?.get(term) ?? displayTerm(term)))
    .filter((group) => group.every((word) => unmatched.has(word)))
    .flat();
  if (missing.length > 0) {
    return `No show matches: none has ${quoted(missing)} in its ${FIELD_NAMES[searchIn]}. Search again without ${missing.length === 1 ? 'it' : 'them'}, or with another spelling.`;
  }
  if (found && best) {
    return `No show matches. ${found} without ${best.filter}: search again without it.`;
  }
  return noMatch.words.length > 1
    ? 'No show matches: each word is in the catalog, but no show has all of them. Search again with fewer words, or with OR between alternatives.'
    : 'No show matches, and leaving out any one filter finds none either. Search again with fewer filters.';
}

export const podcastSearchShows = tool(NAME, {
  title: 'Search Podcasts',
  description:
    'Find podcasts by words in their title, author and description, by filters, or both. With no query it browses, so categories plus published_since lists shows in a category with a recent episode. Default order puts an exact title first; then shows matching in title or author and shows matching only with their description take turns, each by popularity tier and how many podcasters recommend the show. A person’s name finds shows hosted by or about them; for guest appearances, or a show’s episodes about a subject, send their feed_id values as shows to podcast_list_episodes.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },

  input: z.object({
    query: z
      .string()
      .optional()
      .describe(
        'Words that must all match, ignoring case and accents. Catalan l·l and ll match each other. Unquoted words also find joined hyphens, joined initials in names, Arabic spelling variants and whole titles with different spacing. No stemming: beekeeper does not find beekeepers, so join the forms with OR and leave out words like "podcast". "a phrase" matches in order, -word excludes, and OR joins only the two terms beside it: beekeeping OR "urban farming" -politics. Omit to browse.',
      ),
    search_in: z
      .enum(['all', 'title', 'author'])
      .default('all')
      .describe('Fields the query searches. "all" is title, author and description.'),
    categories: z
      .array(z.string())
      .optional()
      .describe(
        'Shows in any of these. Podcast Index files shows under single topics such as "history"; a paired Apple name such as "Society & Culture" needs both words. podcast_list_reference with topic categories lists them.',
      ),
    exclude_categories: z
      .array(z.string())
      .optional()
      .describe('Leave out shows in any of these. Same values as categories.'),
    languages: z
      .array(z.string())
      .optional()
      .describe(
        'Shows in any of these language codes: "en" matches every region, "en-US" only itself. podcast_list_reference with topic languages lists them.',
      ),
    published_since: z
      .string()
      .optional()
      .describe(
        'newest_episode on or after this UTC date: YYYY-MM-DD, YYYY-MM or YYYY, or a timestamp, with an offset if not UTC. A fractional second rounds up to the next whole second. newest_episode can be months old, so some shows that still publish are left out.',
      ),
    added_since: z
      .string()
      .optional()
      .describe(
        'Listed by Podcast Index on or after this UTC date, in the same forms. A fractional second rounds up to the next whole second.',
      ),
    min_episodes: wholeNumberSchema(1)
      .optional()
      .describe(
        'At least this episode_count, which can be months old and stops at 1,000 for most shows.',
      ),
    min_minutes: z
      .number()
      .nonnegative()
      .optional()
      .describe(
        'Minimum length in minutes, inclusive, of the newest enclosure in the catalog. Unknown lengths are excluded. Other episodes may differ.',
      ),
    max_minutes: z
      .number()
      .nonnegative()
      .optional()
      .describe(
        'Maximum length in minutes, inclusive, of the newest enclosure in the catalog. Unknown lengths are excluded. Check individual episodes with podcast_list_episodes.',
      ),
    exclude_explicit: z
      .boolean()
      .default(false)
      .describe('Leave out shows the catalog marks explicit.'),
    sort: z
      .enum(['best', 'newest_episode', 'recently_added', 'most_recommended'])
      .default('best')
      .describe(
        'Order. "best" is the default order described above. For the others, ties go to the more popular show. "newest_episode" goes by that field, which can be months old.',
      ),
    limit: limitSchema({ default: 25, cap: MAX_LIMIT, noun: 'Shows per page' }),
    offset: offsetSchema('Shows to skip. Pass next_offset with the same query, filters and sort.'),
  }),

  output: z.object({
    shows: z.array(showSchema).describe('Matching shows, in order.'),
    total: wholeNumberSchema().describe('Exact number of matching shows across all pages.'),
    next_offset: wholeNumberSchema()
      .optional()
      .describe('Offset of the next page. Absent on the last one.'),
    snapshot_date: z.string().describe('Date of the catalog snapshot searched, YYYY-MM-DD.'),
    no_match: z
      .object({
        words: z
          .array(
            z
              .object({
                word: z.string().describe('A word or phrase of the query.'),
                matches: wholeNumberSchema().describe(
                  'Shows it matches on its own, without filters.',
                ),
              })
              .describe('One term.'),
          )
          .describe('Each term of the query on its own.'),
        without_filter: z
          .array(
            z
              .object({
                filter: z
                  .string()
                  .describe('An input that narrowed the search, or an excluded word as -word.'),
                matches: wholeNumberSchema().describe(
                  'Shows that match with only this one left out.',
                ),
              })
              .describe('One filter.'),
          )
          .describe('The search repeated with each filter left out in turn.'),
      })
      .optional()
      .describe(
        'When nothing matched: what each word and filter contributed. Absent if the counts took too long.',
      ),
  }),

  enrichment: { notice: noticeSchema },
  enrichmentTrailer: { notice: noticeTrailer },

  errors: [
    {
      reason: 'catalog_not_ready',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'No complete catalog store exists yet, or the one there cannot be read.',
      recovery:
        'Build the catalog on the machine that runs this server with "npx -y @cyanheads/podcast-index-mcp-server mirror init", setting the same PODCAST_INDEX_DATA_DIR if the server has one, or for a container with "docker exec <container> bun dist/index.js mirror init". It downloads 1.9 GB and needs 13 GB of free disk. Then call this tool again; podcast_list_reference with topic coverage shows whether a build is running.',
      thrownBy: 'service',
    },
    {
      reason: 'search_timed_out',
      code: JsonRpcErrorCode.Timeout,
      when: 'The catalog did not answer within 10 seconds.',
      recovery:
        'Call the tool again. If it repeats, use less common words, add a category or language, or use a smaller offset.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'invalid_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The query has no word to search for, over 32 terms, or over 1,000 characters.',
      recovery:
        'Send up to 32 plain words or "quoted phrases", with OR between alternatives and -word to exclude.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_length',
      code: JsonRpcErrorCode.ValidationError,
      when: 'min_minutes is greater than max_minutes.',
      recovery: 'Send min_minutes less than or equal to max_minutes, or omit one bound.',
    },
    {
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A date is not one this tool can read.',
      recovery: 'Send dates as YYYY-MM-DD, YYYY-MM or YYYY.',
    },
    {
      reason: 'unknown_filter_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A category or language is one the catalog does not use.',
      recovery:
        'Call podcast_list_reference with topic categories or languages for the accepted values.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const { min_minutes: minMinutes, max_minutes: maxMinutes } = input;
    if (minMinutes !== undefined && maxMinutes !== undefined && minMinutes > maxMinutes) {
      throw ctx.fail(
        'invalid_length',
        `min_minutes ${minMinutes} is greater than max_minutes ${maxMinutes}.`,
      );
    }
    const query = input.query?.trim() ? parseQuery(input.query) : undefined;
    const readDate = (field: 'added_since' | 'published_since') => {
      const bound = readDateInput(field, input[field], 'start', (message, data) =>
        ctx.fail('invalid_date', message, data),
      );
      return bound && firstSecond(bound);
    };
    const publishedSince = readDate('published_since');
    const addedSince = readDate('added_since');
    const { offset, sort, search_in: searchIn } = input;
    const { applied: limit, notice: limitNotice } = resolveLimit(ctx, {
      tool: NAME,
      field: 'limit',
      requested: input.limit,
      cap: MAX_LIMIT,
    });

    const { result, snapshotDate } = await getCatalogService().search(
      {
        ...(query && { query }),
        searchIn,
        categories: present(input.categories),
        excludeCategories: present(input.exclude_categories),
        languages: present(input.languages),
        ...(publishedSince !== undefined && { publishedSince }),
        ...(addedSince !== undefined && { addedSince }),
        ...(input.min_episodes !== undefined && { minEpisodes: input.min_episodes }),
        ...(minMinutes !== undefined && { minMinutes }),
        ...(maxMinutes !== undefined && { maxMinutes }),
        excludeExplicit: input.exclude_explicit,
        sort,
        limit,
        offset,
      },
      ctx.signal,
    );
    const { shows, total, no_match: noMatch } = result;
    let readAs = result.isTitle ? query?.asTitle : query;
    if (result.unicodeDashTitle) readAs = readAs?.asUnicodeDashTitle;
    ctx.log.info('Searched the podcast catalog', { total, returned: shows.length, sort, offset });

    const rereadings = (readAs?.rereadings ?? []).filter(
      (line) => !(result.exactTitle && line === LOWERCASE_OR_NOTICE),
    );
    const next = offset + shows.length;
    const notice = joinNotices([
      ...(result.isTitle ? [SHOW_NOT_AS_WORD] : []),
      ...(result.unicodeDashTitle ? [SHOW_DASH_AS_TITLE] : []),
      ...rereadings,
      ...(readAs?.spellingNotices ?? []),
      result.expandedExclusion
        ? 'Exclusions also check joined spellings of names and keyboard variants. Quote an excluded term to keep its spelling, for example -"coop".'
        : undefined,
      result.spacing
        ? `Possible titles with different spacing: ${result.spacing.join(', ')}. Quote the query to omit spacing alternatives.`
        : undefined,
      result.alternateNames && !readAs?.spellingNotices?.length
        ? 'Includes alternate matches from joined spellings of names or Arabic keyboard variants. Quote the term to omit these alternatives.'
        : undefined,
      limitNotice,
      pastSnapshotNotice(
        { published_since: publishedSince, added_since: addedSince },
        snapshotDate,
      ),
      input.min_episodes !== undefined && input.min_episodes > 1_000
        ? `Many catalog counts stop at 1,000, so min_episodes ${input.min_episodes} can miss qualifying shows. Try min_episodes 1000, then check episodes_in_feed with podcast_list_episodes and full_count true. Counts cover only the feed pages read.`
        : undefined,
      total === 0 ? zeroNotice(readAs, searchIn, noMatch) : undefined,
      total > 0 && shows.length === 0
        ? pastEndNotice(offset, total, limit, 'matching show')
        : undefined,
      publishedSince !== undefined && offset === 0 && !isPast(publishedSince, snapshotDate)
        ? publishedSinceNotice(noMatch)
        : undefined,
    ]);
    if (notice) ctx.enrich.notice(notice);
    return {
      shows,
      total,
      ...(shows.length > 0 && next < total && { next_offset: next }),
      snapshot_date: snapshotDate,
      ...(noMatch && { no_match: noMatch }),
    };
  },

  format: ({
    shows,
    total,
    next_offset: nextOffset,
    snapshot_date: snapshotDate,
    no_match: noMatch,
  }) => {
    const matches = (rows: readonly { matches: number; name: string }[]) =>
      rows.length > 0
        ? rows
            .map(
              ({ name, matches: n }) =>
                `- ${escapeMarkdownInline(name)}: ${n.toLocaleString('en-US')}`,
            )
            .join('\n')
        : 'None';
    const sections = [
      [
        `**${plural(total, 'show')}**`,
        `catalog snapshot ${snapshotDate}`,
        ...(nextOffset === undefined ? [] : [`next offset ${nextOffset}`]),
      ].join(' · '),
      ...shows.map((show) => [`### ${nameText(show.title)}`, ...showLines(show)].join('\n')),
      ...(noMatch
        ? [
            'Matches for each word on its own:',
            matches(noMatch.words.map(({ word, matches: n }) => ({ name: word, matches: n }))),
            'Matches without each filter:',
            matches(
              noMatch.without_filter.map(({ filter, matches: n }) => ({
                name: filter,
                matches: n,
              })),
            ),
          ]
        : []),
    ];
    return [{ type: 'text', text: sections.join('\n\n') }];
  },
});
