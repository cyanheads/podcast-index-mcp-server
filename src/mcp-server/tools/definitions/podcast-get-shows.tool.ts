/**
 * @fileoverview Tool that looks shows up by any identifier or link a caller has for them, and
 * can add what each show's own feed says about it.
 * @module mcp-server/tools/definitions/podcast-get-shows
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { getCatalogService } from '@/services/catalog/catalog-service.js';
import { FEED_STATUSES, type FeedDetailsResult } from '@/services/feeds/feed-operations.js';
import { getFeedService, withCallDeadline } from '@/services/feeds/feed-service.js';
import { collapseWhitespace } from '@/services/text/normalize.js';
import { toFeedReference } from '../episode-input.js';
import {
  aiContentSchema,
  FEED_STATUS_TEXT,
  feedDates,
  futureFeedNotice,
  httpStatusField,
  httpStatusSchema,
  isoDay,
  isoTime,
  licenseSchema,
  listSection,
  locationSchema,
  newestToDateSchema,
  peopleSchema,
  personText,
  placeAndTermsLine,
  staleNotice,
  statusText,
  unreadFeedsAdvice,
  unreadFeedsText,
  wasRead,
} from '../episode-output.js';
import { offsetSchema, wholeNumberSchema } from '../limits.js';
import {
  episodeLinkNotice,
  NO_SHOW_REFERENCE,
  readShowInputs,
  showsSchema,
} from '../show-input.js';
import {
  asOfText,
  block,
  code,
  deferredLine,
  deferredNotice,
  deferredSchema,
  joinNotices,
  missDetails,
  nameText,
  newestText,
  noticeSchema,
  noticeTrailer,
  plural,
  replacementLines,
  replacementSchema,
  showLines,
  showSchema,
} from '../show-output.js';

const MAX_SHOWS = 100;
const MAX_FEEDS = 10;

const feedDetailsSchema = z.object({
  ai_content: aiContentSchema,
  description: z
    .string()
    .optional()
    .describe(
      'Channel description as Markdown, omitted when it repeats the catalog description apart from whitespace.',
    ),
  show_type: z
    .enum(['serial', 'episodic'])
    .optional()
    .describe(
      'Listening order declared by the show. For serial shows try podcast_list_episodes with order "oldest".',
    ),
  status: z.enum(FEED_STATUSES).describe(FEED_STATUS_TEXT),
  http_status: httpStatusSchema,
  read_at: z.string().optional().describe('When the feed was read, ISO 8601 UTC.'),
  episodes_in_feed: wholeNumberSchema()
    .optional()
    .describe(
      'Episodes the feed lists now (page 1 only when has_more_pages is true). A publisher may list only recent ones.',
    ),
  has_more_pages: z
    .boolean()
    .optional()
    .describe(
      'true when page 1 links more pages with rel="next", which feed_details does not read. Absent on single-page feeds.',
    ),
  newest_in_feed: z
    .string()
    .optional()
    .describe(
      'UTC date of the newest episode the feed lists, YYYY-MM-DD. Absent when none has a date.',
    ),
  newest_to_date_in_feed: newestToDateSchema,
  new_feed_url: z
    .string()
    .optional()
    .describe(
      'A different feed address the publisher declares in itunes:new-feed-url. It is not fetched or verified.',
    ),
  people: peopleSchema
    .optional()
    .describe('Hosts and others the show credits. Empty when the feed credits nobody.'),
  funding: z
    .array(
      z
        .object({
          text: z.string().optional().describe('The publisher’s words for it.'),
          url: z.string().describe('Where to support the show.'),
        })
        .describe('One link.'),
    )
    .optional()
    .describe('Ways to support the show.'),
  medium: z
    .string()
    .optional()
    .describe('Kind of feed, such as "podcast", "music" or "audiobook", when declared.'),
  license: licenseSchema.optional().describe('License of the show’s content, when declared.'),
  location: locationSchema.optional().describe('Place the show is about or made in.'),
  trailers: z
    .array(
      z
        .object({
          title: z.string().optional().describe('Trailer title.'),
          url: z.string().describe('Audio or video file.'),
          published: z.string().optional().describe('Publication time, ISO 8601 UTC.'),
        })
        .describe('One trailer.'),
    )
    .optional()
    .describe('Trailers of the show or its seasons.'),
});
type FeedDetails = z.infer<typeof feedDetailsSchema>;

function toFeedDetails(
  result: FeedDetailsResult,
  today: string,
  catalogDescription?: string,
): FeedDetails {
  if (!wasRead(result)) return { status: result.status, ...httpStatusField(result.httpStatus) };
  const { funding, license, location, medium, newFeedUrl, people, status } = result;
  return {
    status,
    read_at: isoTime(result.readAtMs),
    episodes_in_feed: result.episodesInFeed,
    ...(result.aiContent !== undefined && { ai_content: result.aiContent }),
    ...(result.showType && { show_type: result.showType }),
    ...(result.description &&
      collapseWhitespace(result.description) !== collapseWhitespace(catalogDescription ?? '') && {
        description: result.description,
      }),
    ...(result.hasMorePages && { has_more_pages: true }),
    ...feedDates(result, today),
    ...(newFeedUrl && { new_feed_url: newFeedUrl }),
    people,
    funding,
    ...(medium !== undefined && { medium }),
    ...(license && { license }),
    ...(location && { location }),
    trailers: result.trailers.map(({ publishedMs, title, url }) => ({
      ...(title !== undefined && { title }),
      url,
      ...(publishedMs !== undefined && { published: isoTime(publishedMs) }),
    })),
  };
}

function pagedDetailsNotice(details: readonly FeedDetailsResult[]): string | undefined {
  const paged = details.filter((result) => wasRead(result) && result.hasMorePages);
  if (paged.length === 0) return;
  const listed = paged.map(({ feedId }) => `feed ${feedId}`).join(', ');
  return `${paged.length === 1 ? 'One feed' : `${paged.length} feeds`} (${listed}) ${paged.length === 1 ? 'links' : 'link'} to additional pages. Those linked pages were not read, so episodes_in_feed is page 1’s count only. Call podcast_list_episodes with full_count true to include linked pages within the limits.`;
}

function feedSection(feed: FeedDetails): string {
  return [
    [
      '### From the feed',
      [
        `Status: ${statusText(feed.status, feed.http_status)}`,
        `Read at: ${feed.read_at ?? 'Not given'}`,
        `Episodes in feed: ${feed.episodes_in_feed?.toLocaleString('en-US') ?? 'Not given'}`,
        `Newest in feed: ${feed.newest_in_feed ?? 'Not given'}`,
        ...(feed.newest_to_date_in_feed ? [`Newest to date: ${feed.newest_to_date_in_feed}`] : []),
        ...(feed.new_feed_url
          ? [markdownLink('Publisher’s declared new feed', feed.new_feed_url)]
          : []),
        `Medium: ${nameText(feed.medium)}`,
        ...(feed.show_type ? [`Show type: ${feed.show_type}`] : []),
        ...(feed.ai_content === undefined ? [] : [`AI content: ${feed.ai_content ? 'yes' : 'no'}`]),
        ...(feed.has_more_pages ? ['More pages: yes (page 1 only)'] : []),
      ].join(' | '),
      placeAndTermsLine(feed.location, feed.license),
    ].join('\n'),
    ...(feed.description ? [`Feed description:\n${block(feed.description)}`] : []),
    ...(feed.people ? [listSection('People', feed.people.map(personText))] : []),
    ...(feed.funding
      ? [
          listSection(
            'Funding',
            feed.funding.map(({ text, url }) => `${nameText(text)} | ${markdownLink('Link', url)}`),
          ),
        ]
      : []),
    ...(feed.trailers
      ? [
          listSection(
            'Trailers',
            feed.trailers.map(
              ({ published, title, url }) =>
                `${nameText(title)} | ${markdownLink('File', url)} | Published: ${published ?? 'Not given'}`,
            ),
          ),
        ]
      : []),
  ].join('\n\n');
}

export const podcastGetShows = tool('podcast_get_shows', {
  title: 'Get Podcasts',
  description:
    'Look up podcasts by feed ID, podcast GUID, feed URL, Apple Podcasts ID or link, podcastindex.org link, or share link that holds the Apple ID, up to 100 at once. Returns each show’s catalog record, including whether the feed is probably a copy of another show. Set feed_details to also read the first 10 shows’ own feeds for hosts, funding links, medium, license, location, trailers, and the live episode count and newest date. To find a show by name, use podcast_search_shows; for its episodes, send feed_id in shows to podcast_list_episodes.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    shows: showsSchema(
      'The first 100 are looked up; the rest come back in deferred. Example: ["920666", "https://podcasts.apple.com/podcast/id1584274529"].',
    ),
    other_offset: offsetSchema(
      'Other feeds to skip for each reference. Pass next_other_offset to see the next 25. The chosen show stays the same.',
    ),
    feed_details: z
      .boolean()
      .default(false)
      .describe(
        'Also read what each show’s own feed says about it, including any declared new feed URL and the latest elapsed date when the newest day is in the future. Covers the first 10 shows found. The rest come back in feed_details_deferred.',
      ),
  }),

  output: z.object({
    results: z
      .array(
        z
          .object({
            input: z.string().describe('The reference as sent.'),
            found: z.boolean().describe('Whether the catalog holds a show for it.'),
            matched_by: z
              .enum(['feed_id', 'podcast_guid', 'feed_url', 'apple_id'])
              .optional()
              .describe('The identifier the reference was read as. Present when found.'),
            show: showSchema
              .optional()
              .describe('The show, or the best-ranked of several matches.'),
            other_match_count: wholeNumberSchema()
              .optional()
              .describe('How many further feeds share that identifier. Absent when none do.'),
            other_matches: z
              .array(
                showSchema
                  .pick({
                    feed_id: true,
                    title: true,
                    author: true,
                    newest_episode: true,
                    newest_duration_s: true,
                    episodes_as_of: true,
                  })
                  .describe('One further feed.'),
              )
              .optional()
              .describe(
                'Up to 25 further feeds starting at other_offset. Current URLs precede former URLs, then catalog rank decides.',
              ),
            next_other_offset: wholeNumberSchema()
              .optional()
              .describe(
                'Pass as other_offset for more feeds sharing this reference. Absent on the last page.',
              ),
            replaced_by: replacementSchema,
            guidance: z
              .string()
              .optional()
              .describe('When not found: what was looked up and what to try instead.'),
            feed: feedDetailsSchema
              .optional()
              .describe(
                'What the show’s own feed says. Present for the first 10 shows with feed_details.',
              ),
          })
          .describe('What one reference names.'),
      )
      .describe('One entry per distinct reference, in input order.'),
    deferred: deferredSchema('shows'),
    feed_details_deferred: z
      .array(wholeNumberSchema())
      .optional()
      .describe(
        'Feed IDs of the shows found whose feeds were not read, ready to send as shows with feed_details. Present with feed_details.',
      ),
    snapshot_date: z.string().describe('Date of the catalog snapshot searched, YYYY-MM-DD.'),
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
  ],

  async handler(input, ctx) {
    const { taken, deferred, hasReference } = readShowInputs(input.shows, MAX_SHOWS);
    if (!hasReference) {
      throw ctx.fail('invalid_show_reference', NO_SHOW_REFERENCE);
    }
    const signal = withCallDeadline(ctx.signal);
    const { result: lookups, snapshotDate } = await getCatalogService().lookup(
      taken.map(({ reference }) => reference),
      signal,
      input.other_offset,
    );
    /** Each show once: two references can name the same one. */
    const shows = new Map(
      lookups.flatMap((lookup) => (lookup.found ? [[lookup.show.feed_id, lookup.show]] : [])),
    );
    const feeds = input.feed_details ? [...shows.values()] : [];
    const nowMs = Date.now();
    const today = isoDay(nowMs);
    const details =
      feeds.length > 0
        ? await getFeedService().getDetails(feeds.slice(0, MAX_FEEDS).map(toFeedReference), {
            nowMs,
            context: ctx,
            signal,
          })
        : [];
    const detailsOf = new Map(
      details.map((result) => [
        result.feedId,
        toFeedDetails(result, today, shows.get(result.feedId)?.description),
      ]),
    );
    const pastEnd: string[] = [];
    const results = taken.map(({ input: sent, reference }, index) => {
      const lookup = lookups[index];
      if (!lookup?.found) {
        return {
          input: sent,
          found: false,
          ...missDetails(reference, snapshotDate, lookup?.replacement),
        };
      }
      const count = lookup.other_match_count ?? 0;
      if (input.other_offset > 0 && input.other_offset >= count) {
        pastEnd.push(
          `“${sent}” has ${plural(count, 'other feed')}. No alternatives remain at other_offset ${input.other_offset}.`,
        );
      }
      const feed = detailsOf.get(lookup.show.feed_id);
      return { input: sent, ...lookup, ...(feed && { feed }) };
    });
    const missed = results.filter(({ found }) => !found).length;
    const unread = details.filter((result) => !wasRead(result));
    const feedsDeferred = feeds.slice(MAX_FEEDS).map(({ feed_id: feedId }) => feedId);
    ctx.log.info('Looked up podcasts', {
      requested: taken.length,
      missed,
      feeds: details.length,
      unread: unread.length,
    });

    const notice = joinNotices([
      episodeLinkNotice(taken),
      ...pastEnd,
      missed > 0
        ? `${missed} of ${plural(taken.length, 'reference')} matched no show: see guidance on ${missed === 1 ? 'that result' : 'those results'}.`
        : undefined,
      unread.length > 0
        ? `${plural(unread.length, 'feed')} could not be read, so only the catalog record is given: ${unreadFeedsText(unread)}. ${unreadFeedsAdvice(unread)}`
        : undefined,
      staleNotice(details.filter(wasRead)),
      pagedDetailsNotice(details),
      futureFeedNotice(details.filter(wasRead), today),
      feedsDeferred.length > 0
        ? `Only the first ${MAX_FEEDS} shows’ feeds were read. Call again with feed_details and shows set to the ${feedsDeferred.length} in feed_details_deferred.`
        : undefined,
      deferredNotice(deferred, 'shows', `${MAX_SHOWS} references were looked up`),
    ]);
    if (notice) ctx.enrich.notice(notice);
    return {
      results,
      deferred,
      ...(input.feed_details && { feed_details_deferred: feedsDeferred }),
      snapshot_date: snapshotDate,
    };
  },

  format: ({
    results,
    deferred,
    feed_details_deferred: feedsDeferred,
    snapshot_date: snapshotDate,
  }) => {
    const sections = [
      `**${plural(results.length, 'reference')}** · catalog snapshot ${snapshotDate}`,
      ...results.map((result) =>
        [
          `## ${code(result.input)}`,
          `Found: ${result.found ? 'yes' : 'no'}${result.matched_by === undefined ? '' : `, by ${result.matched_by}`}`,
          ...(result.guidance === undefined ? [] : [escapeMarkdownInline(result.guidance)]),
          ...replacementLines(result.replaced_by),
          ...(result.show
            ? ['', `### ${nameText(result.show.title)}`, ...showLines(result.show)]
            : []),
          ...(result.other_match_count === undefined
            ? []
            : [
                '',
                `Other feeds with this ID: ${result.other_match_count.toLocaleString('en-US')}${result.next_other_offset === undefined ? '' : ` · next_other_offset ${result.next_other_offset}`}`,
              ]),
          ...(result.other_matches && result.other_matches.length > 0
            ? [
                '',
                ...result.other_matches.map(
                  (other) =>
                    `- **${nameText(other.title)}** (feed ${code(other.feed_id)}) by ${nameText(other.author)} | ${newestText(other)}, ${asOfText(other)}`,
                ),
              ]
            : []),
          ...(result.feed ? ['', feedSection(result.feed)] : []),
        ].join('\n'),
      ),
      deferredLine(deferred),
      ...(feedsDeferred === undefined
        ? []
        : [`Feed details deferred: ${feedsDeferred.map(code).join(', ') || 'none'}`]),
    ];
    return [{ type: 'text', text: sections.join('\n\n') }];
  },
});
