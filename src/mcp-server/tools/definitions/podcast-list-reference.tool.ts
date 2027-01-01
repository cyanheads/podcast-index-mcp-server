/**
 * @fileoverview Tool that lists what the other tools accept, and what this server covers.
 * @module mcp-server/tools/definitions/podcast-list-reference
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { type CatalogStatus, getCatalogService } from '@/services/catalog/catalog-service.js';
import { APPLE_ID_LINKS } from '@/services/catalog/show-reference.js';
import { BUILD_STEPS } from '@/services/catalog/store-files.js';
import { limitSchema, offsetSchema, resolveLimit, wholeNumberSchema } from '../limits.js';
import {
  code,
  joinNotices,
  noticeSchema,
  noticeTrailer,
  pastEndNotice,
  plural,
} from '../show-output.js';

const NAME = 'podcast_list_reference';
const MAX_LIMIT = 1_000;

const IDENTIFIERS = [
  {
    form: 'Feed ID',
    example: '920666',
    notes:
      'Podcast Index’s own number for a feed, below 70,000,000. Show records carry it as feed_id. A miss can suggest a replacement in replaced_by.',
  },
  {
    form: 'Podcast GUID',
    example: '917393e3-1b1e-5cef-ace4-edaa54e1f810',
    notes:
      'The podcast:guid a feed declares. Case, hyphens and a urn:uuid: prefix make no difference. Only a GUID in the form of a UUID is read: about 570 shows declare another kind, and their feed_id works instead.',
  },
  {
    form: 'Feed URL',
    example: 'https://feeds.podcastindex.org/pc20.xml',
    notes:
      'The feed’s current or first address. The scheme, the case of the host, a trailing slash and a fragment make no difference; the host, path and query string must match. Spaces and non-ASCII characters may be percent-encoded. An address not found with its query string is looked up without it. The catalog holds no Spotify, YouTube or Amazon Music IDs: find those shows by title with podcast_search_shows.',
  },
  {
    form: 'Apple Podcasts ID or link',
    example: 'https://podcasts.apple.com/podcast/id1584274529',
    notes:
      'Also id1584274529, or the number alone: 70,000,000 and up is read as an Apple ID. Show tools read the show from a ?i= episode link. For the episode, try the link in podcast_get_episodes or search by title with podcast_list_episodes.',
  },
  {
    form: 'Share link with an Apple ID',
    example: 'https://pod.link/1584274529',
    notes: `${Array.from(APPLE_ID_LINKS, ([host, beforeId]) => `${host}${beforeId}{apple_id}`).join(', ')}. A further path or a query string makes no difference in shows; pod.link and episodes.fm /episode/ links also work directly in the episode tools. Any other address of these services is looked up as a feed URL; if that misses, find the show by title with podcast_search_shows.`,
  },
  {
    form: 'podcastindex.org link',
    example: 'https://podcastindex.org/podcast/920666',
    notes: 'The number at its end is the feed ID.',
  },
  {
    form: 'Episode',
    example: '920666/PC2068',
    notes:
      'A feed ID, a slash, and the GUID the feed gives the episode (from the episode value of a podcast_list_episodes row), or a pod.link/{apple_id}/episode/{token} or episodes.fm/{apple_id}/episode/{token} link (base64 GUID or 32-hex MD5). Accepted by podcast_get_episodes, podcast_search_transcripts and podcast_get_transcript. Those tools also try Apple Podcasts ?i= links by matching the title in the path to one episode in the feed. They cannot check Apple’s episode number.',
  },
];

const NOT_AVAILABLE = [
  'Trending charts',
  'Shows live right now',
  'Play or download counts',
  'A search of every episode in the index at once',
  'A complete list of shows that still publish: newest_episode and episode_count hold as of episodes_as_of, which can be months before the snapshot. Use podcast_list_episodes with limit 1 for an activity check, newest_to_date_in_feed when the feed has future dates, and full_count for counts across linked pages',
];

const HOW_TO_BUILD =
  'Run "npx -y @cyanheads/podcast-index-mcp-server mirror init" on the machine that runs this server, with the same PODCAST_INDEX_DATA_DIR if the server sets one, or "docker exec <container> bun dist/index.js mirror init" for a container.';

/** What a caller should know about the build, or nothing when a catalog is there and none is running. */
function buildNotice({ build, otherVersion, store }: CatalogStatus): string | undefined {
  const serving = store ? 'The current catalog keeps answering meanwhile.' : undefined;
  switch (build.build) {
    case 'running':
      return joinNotices([
        'A catalog build is running.',
        serving ?? 'Search works as soon as it finishes: check again in a few minutes.',
      ]);
    case 'failed':
      return store
        ? 'The last catalog build stopped before it finished. The earlier catalog still answers.'
        : `The last catalog build stopped before it finished, so no catalog is available. Start it again. ${HOW_TO_BUILD}`;
    case 'none':
      if (store) return;
      return otherVersion
        ? `The catalog on this server was built for another version of it and has to be built again. ${HOW_TO_BUILD}`
        : `No catalog has been built yet. ${HOW_TO_BUILD}`;
  }
}

export const podcastListReference = tool(NAME, {
  title: 'List Podcast Reference Values',
  description:
    'List the categories and languages the filters accept with their show counts, the show and episode identifiers the tools take, or what this server covers, including the catalog’s date and state.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },

  input: z.object({
    topic: z
      .enum(['categories', 'languages', 'identifiers', 'coverage'])
      .describe(
        'categories and languages: filter values, most shows first. identifiers: accepted forms of a show or episode reference. coverage: snapshot date, size, build state, and what cannot be answered.',
      ),
    limit: limitSchema({ default: 100, cap: MAX_LIMIT, noun: 'Values per page' }),
    offset: offsetSchema('Values to skip. Pass next_offset with the same topic.'),
  }),

  output: z.object({
    topic: z
      .enum(['categories', 'languages', 'identifiers', 'coverage'])
      .describe('The topic listed.'),
    rows: z
      .array(
        z
          .object({
            value: z
              .string()
              .describe('A value the matching filter accepts, as the catalog holds it.'),
            shows: wholeNumberSchema().describe(
              'Shows with exactly this value. As a filter, a language without a region also matches its regions, so it can find more.',
            ),
          })
          .describe('One value.'),
      )
      .optional()
      .describe('Categories or languages, most shows first. Present for those two topics.'),
    total: wholeNumberSchema().optional().describe('Number of values across all pages.'),
    snapshot_date: z
      .string()
      .optional()
      .describe(
        'Date of the catalog snapshot behind the category or language counts, YYYY-MM-DD. Present for those two topics.',
      ),
    next_offset: wholeNumberSchema()
      .optional()
      .describe('Offset of the next page. Absent on the last one.'),
    identifiers: z
      .array(
        z
          .object({
            form: z.string().describe('Kind of identifier.'),
            example: z.string().describe('One that works.'),
            notes: z.string().describe('How it is read.'),
          })
          .describe('One form.'),
      )
      .optional()
      .describe('Accepted forms of a show or episode reference. Present for that topic.'),
    coverage: z
      .object({
        ready: z.boolean().describe('Whether there is a catalog to search.'),
        snapshot_date: z
          .string()
          .optional()
          .describe('Date of the catalog snapshot, YYYY-MM-DD. Absent without a catalog.'),
        shows: wholeNumberSchema().optional().describe('Shows in the catalog.'),
        built_at: z.string().optional().describe('When this server built it, ISO 8601 UTC.'),
        build: z
          .enum(['none', 'running', 'failed'])
          .describe('Whether a build is running now, or the last one stopped before it finished.'),
        build_step: z.enum(BUILD_STEPS).optional().describe('Step the build is at, or stopped at.'),
        build_started_at: z.string().optional().describe('When that build started, ISO 8601 UTC.'),
        not_available: z.array(z.string()).describe('Questions this server has no data to answer.'),
      })
      .optional()
      .describe('What this server covers. Present for that topic.'),
  }),

  enrichment: { notice: noticeSchema },
  enrichmentTrailer: { notice: noticeTrailer },

  errors: [
    {
      reason: 'catalog_not_ready',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'No complete catalog store exists yet, or the one there cannot be read, and the topic is categories or languages.',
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
  ],

  async handler({ topic, limit: requested, offset }, ctx) {
    ctx.log.info('Listing podcast reference values', { topic, offset });
    if (topic === 'identifiers') return { topic, identifiers: IDENTIFIERS };
    if (topic === 'coverage') {
      const status = await getCatalogService().status(ctx.signal);
      const { build, store } = status;
      const state = build.build === 'none' ? undefined : build.state;
      const notice = buildNotice(status);
      if (notice) ctx.enrich.notice(notice);
      return {
        topic,
        coverage: {
          ready: store !== undefined,
          ...(store && {
            snapshot_date: store.snapshot_date,
            shows: store.shows,
            built_at: store.built_at,
          }),
          build: build.build,
          ...(state && { build_step: state.step, build_started_at: state.started_at }),
          not_available: NOT_AVAILABLE,
        },
      };
    }

    const { applied: limit, notice: limitNotice } = resolveLimit(ctx, {
      tool: NAME,
      field: 'limit',
      requested,
      cap: MAX_LIMIT,
    });
    const { result, snapshotDate } = await getCatalogService().facets(
      topic === 'categories' ? 'category' : 'language',
      { limit, offset },
      ctx.signal,
    );
    const { rows, total } = result;
    const next = offset + rows.length;
    const notice = joinNotices([
      limitNotice,
      rows.length === 0 && total > 0 ? pastEndNotice(offset, total, limit, 'value') : undefined,
    ]);
    if (notice) ctx.enrich.notice(notice);
    return {
      topic,
      rows,
      total,
      snapshot_date: snapshotDate,
      ...(rows.length > 0 && next < total && { next_offset: next }),
    };
  },

  format: ({
    topic,
    rows,
    total,
    snapshot_date: snapshotDate,
    next_offset: nextOffset,
    identifiers,
    coverage,
  }) => {
    const sections = [
      [
        `**${topic}**`,
        ...(total === undefined ? [] : [plural(total, 'value')]),
        ...(snapshotDate === undefined ? [] : [`catalog snapshot ${snapshotDate}`]),
        ...(nextOffset === undefined ? [] : [`next offset ${nextOffset}`]),
      ].join(' · '),
    ];
    if (rows && rows.length > 0) {
      sections.push(
        rows.map(({ value, shows }) => `- ${code(value)}: ${plural(shows, 'show')}`).join('\n'),
      );
    }
    if (identifiers) {
      sections.push(
        identifiers
          .map(
            ({ form, example, notes }) =>
              `- **${escapeMarkdownInline(form)}**, such as ${code(example)}. ${escapeMarkdownInline(notes)}`,
          )
          .join('\n'),
      );
    }
    if (coverage) {
      sections.push(
        [
          `- Ready: ${coverage.ready ? 'yes' : 'no'}`,
          `- Catalog snapshot: ${coverage.snapshot_date ?? 'none'}`,
          `- Shows: ${coverage.shows?.toLocaleString('en-US') ?? 'none'}`,
          `- Built at: ${coverage.built_at ?? 'none'}`,
          `- Build: ${coverage.build}`,
          ...(coverage.build_step === undefined ? [] : [`- Build step: ${coverage.build_step}`]),
          ...(coverage.build_started_at === undefined
            ? []
            : [`- Build started at: ${coverage.build_started_at}`]),
        ].join('\n'),
        [
          'Not available:',
          ...coverage.not_available.map((item) => `- ${escapeMarkdownInline(item)}`),
        ].join('\n'),
      );
    }
    return [{ type: 'text', text: sections.join('\n\n') }];
  },
});
