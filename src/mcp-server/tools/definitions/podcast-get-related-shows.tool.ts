/**
 * @fileoverview Tool that follows the catalog's links between shows: who recommends whom,
 * and which feeds carry the same episodes.
 * @module mcp-server/tools/definitions/podcast-get-related-shows
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getCatalogService } from '@/services/catalog/catalog-service.js';
import { LOOKALIKE_LABELS } from '@/services/catalog/schema.js';
import type { RelatedShow } from '@/services/catalog/show-record.js';
import { limitSchema, offsetSchema, resolveLimit, wholeNumberSchema } from '../limits.js';
import {
  episodeLinkNotice,
  NO_SHOW_REFERENCE,
  readShowInputs,
  showsSchema,
} from '../show-input.js';
import {
  categoryText,
  code,
  deferredLine,
  deferredNotice,
  deferredSchema,
  joinNotices,
  missDetails,
  nameText,
  noticeSchema,
  noticeTrailer,
  plural,
  relatedShowLine,
  relatedShowSchema,
  replacementLines,
  replacementSchema,
  type SharedIdentifier,
  sharedIdentifierNotice,
  showSchema,
} from '../show-output.js';

const NAME = 'podcast_get_related_shows';
const MAX_SHOWS = 25;
const MAX_LIMIT = 250;

const listOf = <Row extends z.ZodType>(row: Row, shows: string) =>
  z.object({
    total: wholeNumberSchema().describe('Length of the whole list.'),
    shows: z.array(row).describe(shows),
  });

/** One list under its heading: its total, then the page. */
function connectionSection<Row extends RelatedShow>(
  heading: string,
  list: { shows: readonly Row[]; total: number },
  details?: (row: Row) => string[],
): string {
  return [
    heading,
    `Total: ${list.total.toLocaleString('en-US')}`,
    ...(list.shows.length > 0
      ? ['', ...list.shows.map((show) => relatedShowLine(show, details?.(show)))]
      : []),
  ].join('\n');
}

export const podcastGetRelatedShows = tool(NAME, {
  title: 'Get Related Podcasts',
  description:
    'Find podcasts connected to given shows: those recommended by the same podcasters, who recommends each show, what each show recommends, and other feeds of the same show with the likely original. Only about 22,000 shows are recommended by anyone, so an empty result is common. For a returned show’s episodes, send its feed_id in shows to podcast_list_episodes; for shows on a topic, use podcast_search_shows.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },

  input: z.object({
    shows: showsSchema('The first 25 are used; the rest come back in deferred.'),
    limit: limitSchema({ default: 10, cap: MAX_LIMIT, noun: 'Shows per list' }),
    offset: offsetSchema(
      'Shows to skip in every list. Pass next_offset with the same shows and limit.',
    ),
  }),

  output: z.object({
    also_recommended: listOf(
      relatedShowSchema
        .extend({
          shared_recommenders: wholeNumberSchema().describe(
            'Derived: distinct authors who recommend this show and at least one input.',
          ),
          shared_with: z
            .array(wholeNumberSchema())
            .describe('Feed IDs of the inputs those podcasters also recommend.'),
          recommenders: z
            .array(relatedShowSchema.pick({ feed_id: true, title: true }).describe('One feed.'))
            .describe(
              'The recommending feeds. Two feeds of one author count once in shared_recommenders.',
            ),
        })
        .describe('One show.'),
      'Most shared recommenders first, then the more popular.',
    ).describe('Shows the inputs’ recommenders also recommend. The inputs are left out.'),
    inputs: z
      .array(
        z
          .object({
            input: z.string().describe('The reference as sent.'),
            found: z.boolean().describe('Whether the catalog holds a show for it.'),
            feed_id: relatedShowSchema.shape.feed_id.optional(),
            title: relatedShowSchema.shape.title,
            added: showSchema.shape.added,
            categories: relatedShowSchema.shape.categories.optional(),
            language: relatedShowSchema.shape.language,
            recommending_shows: listOf(relatedShowSchema, 'Most popular first.')
              .optional()
              .describe('Shows whose feeds recommend this one.'),
            recommended_shows: listOf(relatedShowSchema, 'Most popular first.')
              .optional()
              .describe('Shows this one’s feed recommends.'),
            other_feeds: listOf(
              relatedShowSchema
                .extend({
                  added: showSchema.shape.added,
                  label: z
                    .enum(LOOKALIKE_LABELS)
                    .describe('The source’s label for the pair of feeds.'),
                  confidence: z.number().describe('The source’s confidence in the label, 0 to 1.'),
                  likely_original: z
                    .enum(['this_show', 'other_feed'])
                    .optional()
                    .describe(
                      'Which of the two the source takes for the original: the input (this_show) or the feed in this row (other_feed). Absent when it chose the one it says was listed first, but the catalog’s own dates say that was the other.',
                    ),
                })
                .describe('One feed.'),
              'Most confident first.',
            )
              .optional()
              .describe('Feeds that carry the same episodes, as automated labels to verify.'),
            replaced_by: replacementSchema,
            guidance: z
              .string()
              .optional()
              .describe('When not found: what was looked up and what to try instead.'),
          })
          .describe('What one reference names, and its connections.'),
      )
      .describe(
        'One entry per distinct reference, in input order. The lists are present when found.',
      ),
    next_offset: wholeNumberSchema()
      .optional()
      .describe('Offset of the next page. Present while any list has more; each total says which.'),
    deferred: deferredSchema('shows'),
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
    const { offset } = input;
    const { applied: limit, notice: limitNotice } = resolveLimit(ctx, {
      tool: NAME,
      field: 'limit',
      requested: input.limit,
      cap: MAX_LIMIT,
    });
    const {
      result: { also_recommended: alsoRecommended, inputs: connections },
      snapshotDate,
    } = await getCatalogService().related(
      taken.map(({ reference }) => reference),
      { limit, offset },
      ctx.signal,
    );
    const shared: SharedIdentifier[] = [];
    const inputs = taken.map(({ input: sent, reference }, index) => {
      const connection = connections[index];
      if (!connection?.found)
        return {
          input: sent,
          found: false,
          ...missDetails(reference, snapshotDate, connection?.replacement),
        };
      const { other_match_count: count, ...details } = connection;
      if (count) shared.push({ input: sent, feedId: details.feed_id, count });
      return { input: sent, ...details };
    });

    const found = connections.filter((connection) => connection.found);
    const recommendations = found.flatMap((show) => [
      show.recommending_shows,
      show.recommended_shows,
    ]);
    const otherFeeds = found.map((show) => show.other_feeds);
    const longest = Math.max(
      ...[alsoRecommended, ...recommendations, ...otherFeeds].map(({ total }) => total),
    );
    const missed = inputs.length - found.length;
    ctx.log.info('Read connected podcasts', {
      requested: taken.length,
      missed,
      also_recommended: alsoRecommended.total,
    });

    const notice = joinNotices([
      limitNotice,
      episodeLinkNotice(taken),
      sharedIdentifierNotice(shared),
      missed > 0
        ? `${missed} of ${plural(inputs.length, 'reference')} matched no show: see guidance on ${missed === 1 ? 'that input' : 'those inputs'}.`
        : undefined,
      found.length > 0 && recommendations.every(({ total }) => total === 0)
        ? `No podcaster recommends ${found.length === 1 ? 'this show, and it recommends none' : 'these shows, and they recommend none'}: only about 22,000 shows are recommended by anyone. For similar shows, call podcast_search_shows with the categories and languages of ${found
            .map(
              (show) =>
                `feed ${show.feed_id} (categories ${JSON.stringify(show.categories)}${show.language === undefined ? '' : `, languages ${JSON.stringify([show.language])}`})`,
            )
            .join(', ')}.`
        : undefined,
      longest > 0 && offset >= longest
        ? `Offset ${offset} is past the end of every list. The last page starts at offset ${Math.floor((longest - 1) / limit) * limit}.`
        : undefined,
      otherFeeds.some(({ shows }) => shows.length > 0)
        ? 'The labels in other_feeds are Podcast Index’s automated ones: likely classifications for you to verify, not determinations. To check one, compare the two feeds’ episodes with podcast_list_episodes.'
        : undefined,
      otherFeeds.some(({ shows }) => shows.some((other) => other.likely_original === undefined))
        ? 'Where likely_original is missing, Podcast Index named one feed for being listed first, but the catalog’s dates have the other one first, sometimes by less than a day.'
        : undefined,
      deferredNotice(deferred, 'shows', `${MAX_SHOWS} references were used`),
    ]);
    if (notice) ctx.enrich.notice(notice);
    return {
      also_recommended: alsoRecommended,
      inputs,
      ...(offset + limit < longest && { next_offset: offset + limit }),
      deferred,
      snapshot_date: snapshotDate,
    };
  },

  format: (result) => {
    const sections = [
      [
        `**${plural(result.inputs.length, 'reference')}**`,
        `catalog snapshot ${result.snapshot_date}`,
        ...(result.next_offset === undefined ? [] : [`next offset ${result.next_offset}`]),
      ].join(' · '),
      connectionSection(
        '## Also recommended by the same podcasters',
        result.also_recommended,
        (show) => [
          `Shared recommenders ${show.shared_recommenders}, with ${show.shared_with.map(code).join(', ')}: ${show.recommenders
            .map((recommender) => `${nameText(recommender.title)} (${code(recommender.feed_id)})`)
            .join('; ')}`,
        ],
      ),
      ...result.inputs.flatMap((show) => [
        [
          `## ${code(show.input)}`,
          `Found: ${show.found ? 'yes' : 'no'}`,
          ...(show.guidance === undefined ? [] : [escapeMarkdownInline(show.guidance)]),
          ...replacementLines(show.replaced_by),
          ...(show.feed_id === undefined
            ? []
            : [
                `**${nameText(show.title)}** (feed ${code(show.feed_id)}) | Added ${show.added ?? 'not given'} | Language: ${nameText(show.language)} | ${categoryText(show.categories ?? [])}`,
              ]),
        ].join('\n'),
        ...(show.recommending_shows
          ? [connectionSection('### Recommended by', show.recommending_shows)]
          : []),
        ...(show.recommended_shows
          ? [connectionSection('### Recommends', show.recommended_shows)]
          : []),
        ...(show.other_feeds
          ? [
              connectionSection('### Other feeds of this show', show.other_feeds, (other) => [
                `Added ${other.added ?? 'not given'}`,
                `Label: ${other.label}, confidence ${other.confidence}, likely original: ${other.likely_original ?? 'not given'}`,
              ]),
            ]
          : []),
      ]),
      deferredLine(result.deferred),
    ];
    return [{ type: 'text', text: sections.join('\n\n') }];
  },
});
