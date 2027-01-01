/**
 * @fileoverview Tool that lists and searches the episodes of a set of shows, read live from
 * each show's own feed.
 * @module mcp-server/tools/definitions/podcast-list-episodes
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdown, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { getCatalogService } from '@/services/catalog/catalog-service.js';
import type { Show } from '@/services/catalog/show-record.js';
import {
  EPISODE_ORDERS,
  FEED_STATUSES,
  type FeedReport,
  type ListedEpisode,
  MATCH_FIELDS,
} from '@/services/feeds/feed-operations.js';
import { getFeedService, withCallDeadline } from '@/services/feeds/feed-service.js';
import { EPISODE_TYPES } from '@/services/feeds/types.js';
import { parseQuery } from '@/services/text/query-parser.js';
import { firstSecond, isReversed, readDateInput } from '../date-input.js';
import { toFeedReference } from '../episode-input.js';
import {
  episodeLines,
  episodeSchema,
  FEED_STATUS_TEXT,
  feedDates,
  futureFeedNotice,
  httpStatusField,
  httpStatusSchema,
  isoDay,
  isoTime,
  newestToDateSchema,
  noFeedRead,
  staleNotice,
  statusText,
  toEpisodeRow,
  unreadFeedsAdvice,
  unreadFeedsText,
  wasRead,
} from '../episode-output.js';
import { limitSchema, offsetSchema, resolveLimit, wholeNumberSchema } from '../limits.js';
import {
  episodeLinkNotice,
  NO_SHOW_REFERENCE,
  readShowInputs,
  showsSchema,
} from '../show-input.js';
import {
  block,
  code,
  deferredLine,
  deferredNotice,
  deferredSchema,
  joinNotices,
  missDetails,
  nameText,
  noticeSchema,
  noticeTrailer,
  pastEndNotice,
  plural,
  replacementSchema,
  type SharedIdentifier,
  sharedIdentifierNotice,
} from '../show-output.js';

const NAME = 'podcast_list_episodes';
const MAX_SHOWS = 25;
const MAX_LIMIT = 1_250;
const EPISODE_NOT_AS_WORD =
  'A matching episode title contains NOT, so NOT was searched for as a word. To leave a word out, put - before it.';

const listedEpisodeSchema = episodeSchema
  .extend({
    matched_in: z
      .array(z.enum(MATCH_FIELDS))
      .optional()
      .describe(
        'Where words of the query were found. people are the episode’s own credits, or the show’s regular ones when it has none. Present with query.',
      ),
    people_from: z
      .enum(['episode', 'show'])
      .optional()
      .describe(
        'For a people match, whether the credit is on this episode or inherited from the show. A credit alone does not establish a guest appearance.',
      ),
    excerpt: z
      .string()
      .optional()
      .describe(
        'Derived: up to 240 characters of the show notes around the first match, else their opening, without link addresses. podcast_get_episodes has them whole.',
      ),
  })
  .describe('One episode.');

const feedSchema = z
  .object({
    input: z.string().describe('The reference as sent.'),
    feed_id: wholeNumberSchema().optional().describe('Podcast Index feed ID.'),
    title: z.string().optional().describe('Show title, from the feed, else from the catalog.'),
    feed_url: z.string().optional().describe('RSS feed URL, to cite.'),
    status: z
      .enum([...FEED_STATUSES, 'not_in_catalog'])
      .describe(
        `${FEED_STATUS_TEXT} not_in_catalog: the reference was unrecognized or matched no show. See guidance for the reason.`,
      ),
    replaced_by: replacementSchema,
    guidance: z
      .string()
      .optional()
      .describe('For not_in_catalog, what could be looked up and how to find the show.'),
    http_status: httpStatusSchema,
    episodes_in_feed: wholeNumberSchema()
      .optional()
      .describe(
        'Episodes read from the feed across all pages read. A publisher may list only recent ones.',
      ),
    has_more_pages: z
      .boolean()
      .optional()
      .describe(
        'true when linked pages remain unread because the requested page was filled, a limit was reached or a read failed. See notice for how to continue.',
      ),
    newest_in_feed: z
      .string()
      .optional()
      .describe(
        'UTC date of the newest episode the feed lists, YYYY-MM-DD, whatever the filters. Absent when none has a date.',
      ),
    newest_to_date_in_feed: newestToDateSchema,
    oldest_in_feed: z
      .string()
      .optional()
      .describe('UTC date of the oldest episode the feed lists, YYYY-MM-DD.'),
    episodes_with_transcript: wholeNumberSchema()
      .optional()
      .describe('Derived: how many of all its episodes link a transcript, whatever the filters.'),
    episodes_with_chapters: wholeNumberSchema()
      .optional()
      .describe('Derived: how many of all its episodes have chapters, whatever the filters.'),
    matches: wholeNumberSchema()
      .optional()
      .describe(
        'Episodes of this feed that pass the filters. Over all feeds they add up to total.',
      ),
    read_at: z.string().optional().describe('When the feed was read, ISO 8601 UTC.'),
  })
  .describe('One show.');

function toListedRow(episode: ListedEpisode): z.infer<typeof listedEpisodeSchema> {
  const { excerpt, matchedIn } = episode;
  return {
    ...toEpisodeRow(episode),
    ...(matchedIn && { matched_in: matchedIn }),
    ...(episode.peopleFrom && { people_from: episode.peopleFrom }),
    ...(excerpt !== undefined && { excerpt }),
  };
}

function toFeedRow(
  show: Show,
  report: FeedReport,
  today: string,
): Omit<z.infer<typeof feedSchema>, 'input'> {
  const title = report.title ?? show.title;
  const row = {
    feed_id: show.feed_id,
    ...(title !== undefined && { title }),
    feed_url: show.feed_url,
    status: report.status,
  };
  if (!wasRead(report)) return { ...row, ...httpStatusField(report.httpStatus) };
  return {
    ...row,
    episodes_in_feed: report.episodesInFeed,
    ...(report.hasMorePages && { has_more_pages: true }),
    ...feedDates(report, today),
    ...(report.oldestMs !== undefined && { oldest_in_feed: isoDay(report.oldestMs) }),
    episodes_with_transcript: report.episodesWithTranscript,
    episodes_with_chapters: report.episodesWithChapters,
    matches: report.matches,
    read_at: isoTime(report.readAtMs),
  };
}

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

/** Says which feeds still have unread pages, what date was reached, and that paging can shift. */
function pagedNotice(
  feeds: readonly Extract<FeedReport, { matches: number }>[],
): string | undefined {
  const paged = feeds.filter(({ hasMorePages }) => hasMorePages);
  if (paged.length === 0) return;
  const advice = {
    enough:
      'The requested page is filled. Set full_count to true to read further within the limits.',
    limit:
      'The page or size limit was reached. Check the publisher’s feed or website for earlier episodes.',
    retry: 'Call again to try to read further from cache.',
  };
  const groups = Object.entries(advice).flatMap(([stop, text]) => {
    const listed = paged
      .filter((feed) => feed.pageStop === stop)
      .map(
        ({ feedId, oldestMs }) =>
          `feed ${feedId}${oldestMs === undefined ? '' : ` (reached ${isoDay(oldestMs)})`}`,
      );
    return listed.length ? [`Linked pages were not read for ${listed.join(', ')}. ${text}`] : [];
  });
  return `${groups.join(' ')} Counts and ordering cover only the pages read. The total and offset pages can change as more pages are read.`;
}

/**
 * Why nothing matched, and what to change.
 * @param filters The names of the filters set, `query` aside.
 */
function zeroNotice(
  feeds: readonly Extract<FeedReport, { matches: number }>[],
  { filters, hasQuery }: { filters: readonly string[]; hasQuery: boolean },
): string {
  const held = sum(feeds.map(({ episodesInFeed }) => episodesInFeed));
  const hasMore = feeds.some(({ hasMorePages }) => hasMorePages);
  if (held === 0) {
    return hasMore
      ? `${feeds.length === 1 ? 'The feed pages read list' : `The pages read of ${feeds.length} feeds list`} no episodes, and linked pages were not read.`
      : `${feeds.length === 1 ? 'The feed lists' : `The ${feeds.length} feeds read list`} no episodes at all.`;
  }
  const oldest = feeds.flatMap(({ oldestMs }) => oldestMs ?? []);
  const withTranscript = sum(feeds.map(({ episodesWithTranscript }) => episodesWithTranscript));
  const olderTail = hasMore
    ? 'linked pages were not read, so they may contain matching episodes.'
    : 'older ones may no longer be listed.';
  return [
    `No episode matches. ${plural(held, 'episode')} in ${plural(feeds.length, 'feed')} ${held === 1 ? 'was' : 'were'} searched${oldest.length > 0 ? `, the oldest from ${isoDay(Math.min(...oldest))}` : ''}; ${olderTail}`,
    ...(filters.length > 0
      ? [
          `Search again without ${filters.length > 1 ? 'one or more of ' : ''}${filters.join(', ')}.`,
        ]
      : []),
    ...(filters.includes('number') ? [numberAdvice(feeds, held)] : []),
    ...(hasQuery
      ? [
          'The query is matched against titles, show notes and credits, not against what was said: try fewer words or another spelling.',
          withTranscript > 0
            ? `${plural(withTranscript, 'episode')} ${withTranscript === 1 ? 'has a transcript' : 'have transcripts'}: list them with has_transcript true and no query, and pass their episode values to podcast_search_transcripts.`
            : 'None of these episodes has a transcript, so what was said in them cannot be searched.',
        ]
      : []),
  ].join(' ');
}

function numberAdvice(
  feeds: readonly Extract<FeedReport, { matches: number }>[],
  held: number,
): string {
  const numbered = sum(feeds.map(({ episodesWithNumber }) => episodesWithNumber));
  return `${numbered.toLocaleString('en-US')} of ${plural(held, 'episode')} ${numbered === 1 ? 'declares' : 'declare'} an episode number. To search titles instead, replace number with query and send the number as text.`;
}

/** Keeps a URL's own pipes from ending a table cell. */
const cell = (text: string) =>
  text.replace(/(\\*)\|/g, (match, slashes: string) =>
    slashes.length % 2 === 1 ? match : `${slashes}\\|`,
  );

function feedsTable(feeds: readonly z.infer<typeof feedSchema>[]): string {
  const count = (value: number | undefined) => value?.toLocaleString('en-US') ?? 'Not given';
  const showMorePages = feeds.some(({ has_more_pages: more }) => more);
  const showGuidance = feeds.some(({ guidance }) => guidance !== undefined);
  const showReplacement = feeds.some(({ replaced_by: id }) => id !== undefined);
  const showElapsed = feeds.some((feed) => feed.newest_to_date_in_feed);
  return markdown()
    .table(
      [
        'Show',
        'Reference',
        'Feed ID',
        'Feed',
        'Status',
        'Episodes',
        'With transcript',
        'With chapters',
        'Matches',
        'Newest',
        ...(showElapsed ? ['Newest to date'] : []),
        'Oldest',
        'Read at',
        ...(showMorePages ? ['More pages'] : []),
        ...(showGuidance ? ['Guidance'] : []),
        ...(showReplacement ? ['Suggested replacement'] : []),
      ],
      feeds.map((feed) => [
        nameText(feed.title),
        escapeMarkdownInline(feed.input),
        feed.feed_id === undefined ? 'Not given' : code(feed.feed_id),
        feed.feed_url === undefined ? 'Not given' : cell(markdownLink('Feed', feed.feed_url)),
        statusText(feed.status, feed.http_status),
        count(feed.episodes_in_feed),
        count(feed.episodes_with_transcript),
        count(feed.episodes_with_chapters),
        count(feed.matches),
        feed.newest_in_feed ?? 'Not given',
        ...(showElapsed ? [feed.newest_to_date_in_feed ?? 'Not given'] : []),
        feed.oldest_in_feed ?? 'Not given',
        feed.read_at ?? 'Not given',
        ...(showMorePages ? [feed.has_more_pages ? 'yes' : 'no'] : []),
        ...(showGuidance ? [nameText(feed.guidance)] : []),
        ...(showReplacement
          ? [feed.replaced_by === undefined ? 'Not given' : code(feed.replaced_by)]
          : []),
      ]),
    )
    .build()
    .trimEnd();
}

export const podcastListEpisodes = tool(NAME, {
  title: 'List Podcast Episodes',
  description:
    'List or search the episodes of up to 25 podcasts, read live from their feeds and merged by date. A publisher may list only recent episodes. Newest-first calls can stop once the requested page is full. Set full_count to follow rel="next" links up to 20 pages and 50 MB per feed (40 extra network fetches per call). Counts and ordering cover pages read. See has_more_pages for unread pages. Searches titles, show notes and credited people in the shows given. For spoken words, list episodes with has_transcript and pass their episode values to podcast_search_transcripts. Use podcast_get_transcript for a transcript and podcast_get_episodes for full notes.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    shows: showsSchema('The first 25 are read; the rest come back in deferred.'),
    query: z
      .string()
      .optional()
      .describe(
        'Words that must all match in the title, show notes or credited names, ignoring case and accents. Catalan l·l also matches ll. Unquoted words also find joined hyphens, joined initials in names and Arabic spelling variants. There is no stemming, so use chimpanzee OR chimpanzees. "a phrase" matches in order, -word excludes, and OR joins only the two terms beside it: "jane goodall" OR chimpanzees. Omit to list every episode.',
      ),
    since: z
      .string()
      .optional()
      .describe(
        'Published on or after this UTC date: YYYY-MM-DD, YYYY-MM or YYYY, or a timestamp, with an offset if not UTC. A fractional second rounds up to the next whole second.',
      ),
    until: z
      .string()
      .optional()
      .describe(
        'Published on or before this UTC date, in the same forms. A month or year includes its last day. A fractional second rounds down to the whole second. With since or until, episodes without a date are left out.',
      ),
    season: wholeNumberSchema(0).optional().describe('Only this season.'),
    number: z
      .number()
      .nonnegative()
      .optional()
      .describe(
        'Only episodes with this declared number, including zero or a decimal. Add season when numbering restarts.',
      ),
    type: z
      .enum(EPISODE_TYPES)
      .optional()
      .describe('Only this kind. "full" includes episodes that declare none.'),
    has_transcript: z
      .boolean()
      .optional()
      .describe(
        'true: only episodes with a transcript to search or read. false: only those without.',
      ),
    order: z.enum(EPISODE_ORDERS).default('newest').describe('By publication date.'),
    full_count: z
      .boolean()
      .default(false)
      .describe(
        'Read all linked pages within the limits for counts and ordering. By default newest-first calls without until stop each feed once offset + limit matches are found, unless a title could change how NOT is read.',
      ),
    limit: limitSchema({
      default: 25,
      cap: MAX_LIMIT,
      noun: 'Episodes per page, across all shows',
      note: 'Use 1 for an activity check, with full_count for counts across all reachable pages.',
    }),
    offset: offsetSchema(
      'Episodes to skip. Pass next_offset with the same shows, query, filters, order and full_count.',
    ),
  }),

  output: z.object({
    episodes: z
      .array(listedEpisodeSchema)
      .describe('Matching episodes of all shows together, by date. Undated ones come last.'),
    total: wholeNumberSchema().describe(
      'Matching episodes across pages read. Partial when has_more_pages is true.',
    ),
    next_offset: wholeNumberSchema()
      .optional()
      .describe('Offset of the next page. Absent on the last one.'),
    feeds: z
      .array(feedSchema)
      .describe('One entry per show, in input order: how its feed was read and what it holds.'),
    deferred: deferredSchema('shows'),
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
      recovery: 'The catalog is busy. Call the tool again in a few seconds.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'invalid_show_reference',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No entry in shows is an accepted show reference.',
      recovery:
        'Send a feed ID, podcast GUID, feed URL, Apple Podcasts ID or link, podcastindex.org link, or share link that holds the Apple ID. To look a show up by name, call podcast_search_shows.',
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
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      when: 'since or until is not a date this tool can read, or since is after until.',
      recovery: 'Send dates as YYYY-MM-DD, YYYY-MM or YYYY, with the start on or before the end.',
    },
    {
      reason: 'feed_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The feed of every show asked for could not be read.',
      recovery:
        'Call the tool again in a minute, unless the host answered with a lasting HTTP error such as 404, or the feed is too large or is not a podcast feed. podcast_get_related_shows may list another feed of the same show.',
      retryable: true,
    },
  ],

  async handler(input, ctx) {
    const { taken, deferred, hasReference } = readShowInputs(input.shows, MAX_SHOWS);
    if (!hasReference) {
      throw ctx.fail('invalid_show_reference', NO_SHOW_REFERENCE);
    }
    const query = input.query?.trim() ? parseQuery(input.query) : undefined;
    const readDate = (field: 'since' | 'until', edge: 'start' | 'end') =>
      readDateInput(field, input[field], edge, (message, data) =>
        ctx.fail('invalid_date', message, data),
      );
    const [start, end] = [readDate('since', 'start'), readDate('until', 'end')];
    if (start && end && isReversed(start, end)) {
      throw ctx.fail('invalid_date', `since (${input.since}) is after until (${input.until}).`);
    }
    const since = start && firstSecond(start);
    const until = end?.second;
    const nowMs = Date.now();
    const today = isoDay(nowMs);
    const { has_transcript: hasTranscript, number, offset, order, season, type } = input;
    const { applied: limit, notice: limitNotice } = resolveLimit(ctx, {
      tool: NAME,
      field: 'limit',
      requested: input.limit,
      cap: MAX_LIMIT,
    });

    const signal = withCallDeadline(ctx.signal);
    const { result: lookups, snapshotDate } = await getCatalogService().lookup(
      taken.map(({ reference }) => reference),
      signal,
    );
    const seen = new Set<number>();
    /** Each show once, under the first reference to it. */
    const shared: SharedIdentifier[] = [];
    const named = taken.flatMap(({ input: sent, reference }, index) => {
      const lookup = lookups[index];
      if (lookup?.found && lookup.other_match_count) {
        shared.push({ input: sent, feedId: lookup.show.feed_id, count: lookup.other_match_count });
      }
      const show = lookup?.found ? lookup.show : undefined;
      if (show && seen.has(show.feed_id)) return [];
      if (show) seen.add(show.feed_id);
      return [
        {
          input: sent,
          show,
          reference,
          replacement: lookup?.found ? undefined : lookup?.replacement,
        },
      ];
    });
    const {
      episodes,
      feeds: reports,
      notAsWord,
      total,
    } = await getFeedService().listEpisodes(
      {
        feeds: named.flatMap(({ show }) => (show ? [toFeedReference(show)] : [])),
        fullCount: input.full_count,
        ...(query && { query }),
        ...(since !== undefined && { sinceMs: since * 1_000 }),
        /** To the end of its last second. */
        ...(until !== undefined && { untilMs: until * 1_000 + 999 }),
        ...(season !== undefined && { season }),
        ...(number !== undefined && { number }),
        ...(type !== undefined && { type }),
        ...(hasTranscript !== undefined && { hasTranscript }),
        order,
        limit,
        offset,
      },
      { context: ctx, signal, nowMs },
    );

    const read = reports.filter(wasRead);
    const unread = reports.filter((report) => !wasRead(report));
    if (unread.length === named.length) {
      throw ctx.fail('feed_unavailable', ...noFeedRead(unread));
    }
    ctx.log.info('Listed podcast episodes', {
      shows: named.length,
      unread: unread.length,
      total,
      returned: episodes.length,
      offset,
    });

    const reportOf = new Map(reports.map((report) => [report.feedId, report]));
    const feeds = named.map(({ input: sent, show, reference, replacement }) => {
      const report = show && reportOf.get(show.feed_id);
      return {
        input: sent,
        ...(report
          ? toFeedRow(show, report, today)
          : {
              status: 'not_in_catalog' as const,
              ...missDetails(reference, snapshotDate, replacement),
            }),
      };
    });
    const missed = feeds.filter(({ status }) => status === 'not_in_catalog').length;
    const repeated = taken.length - named.length;
    const undated = sum(read.map(({ undatedLeftOut }) => undatedLeftOut));
    /** Those applied: a blank date was read as none. */
    const filters = Object.entries({
      since,
      until,
      season,
      number,
      type,
      has_transcript: hasTranscript,
    }).flatMap(([name, value]) => (value === undefined ? [] : [name]));
    const readAs = notAsWord ? query?.asTitle : query;
    const next = offset + episodes.length;
    const notice = joinNotices([
      ...(notAsWord ? [EPISODE_NOT_AS_WORD] : []),
      ...(readAs?.rereadings ?? []),
      ...(readAs?.spellingNotices ?? []),
      !readAs?.spellingNotices?.length && episodes.some((episode) => episode.alternateName)
        ? 'Includes alternate matches from joined spellings of names or Arabic keyboard variants. Quote the term to omit these alternatives.'
        : undefined,
      limitNotice,
      episodeLinkNotice(taken),
      sharedIdentifierNotice(shared),
      missed > 0
        ? `${missed} of ${plural(taken.length, 'reference')} matched no show or ${missed === 1 ? 'was' : 'were'} not recognized. See guidance in feeds for what was checked against the snapshot of ${snapshotDate}, or search by title with podcast_search_shows.`
        : undefined,
      repeated > 0
        ? `${plural(repeated, 'reference')} ${repeated === 1 ? 'names' : 'name'} a show that an earlier one names, which is listed once.`
        : undefined,
      unread.length > 0
        ? `${plural(unread.length, 'feed')} could not be read, so any matching episodes there are missing: ${unreadFeedsText(unread)}. ${unreadFeedsAdvice(unread)}`
        : undefined,
      staleNotice(read),
      pagedNotice(read),
      futureFeedNotice(read, today),
      total === 0 && read.length > 0
        ? zeroNotice(read, { filters, hasQuery: query !== undefined })
        : undefined,
      total > 0 && episodes.length === 0
        ? pastEndNotice(offset, total, limit, 'matching episode')
        : undefined,
      undated > 0
        ? `${plural(undated, 'episode')} without a date ${undated === 1 ? 'was' : 'were'} left out, because since or until is set.`
        : undefined,
      deferredNotice(deferred, 'shows', `${MAX_SHOWS} references were read`),
    ]);
    if (notice) ctx.enrich.notice(notice);
    return {
      episodes: episodes.map(toListedRow),
      total,
      ...(episodes.length > 0 &&
        (next < total || read.some((feed) => feed.pageStop === 'enough')) && { next_offset: next }),
      feeds,
      deferred,
    };
  },

  format: ({ episodes, total, next_offset: nextOffset, feeds, deferred }) => {
    const sections = [
      [
        `**${plural(total, 'episode')}**`,
        ...(nextOffset === undefined ? [] : [`next offset ${nextOffset}`]),
      ].join(' · '),
      feedsTable(feeds),
      ...episodes.map((episode) =>
        [
          `### ${nameText(episode.title)}`,
          ...episodeLines(episode),
          ...(episode.matched_in ? [`Matched in: ${episode.matched_in.join(', ')}`] : []),
          ...(episode.people_from ? [`Credits from: ${episode.people_from}`] : []),
          episode.excerpt === undefined ? 'Notes: Not given' : block(episode.excerpt),
        ].join('\n'),
      ),
      deferredLine(deferred),
    ];
    return [{ type: 'text', text: sections.join('\n\n') }];
  },
});
