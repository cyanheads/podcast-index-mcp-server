/**
 * @fileoverview Tool that returns everything a feed says about chosen episodes.
 * @module mcp-server/tools/definitions/podcast-get-episodes
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownImage, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import type { EpisodeRecord } from '@/services/feeds/feed-operations.js';
import { getFeedService, withCallDeadline } from '@/services/feeds/feed-service.js';
import {
  answerEpisodes,
  episodesSchema,
  invalidEpisodeInputsFailure,
  readEpisodeInputs,
} from '../episode-input.js';
import {
  episodeLines,
  episodeMissGuidance,
  episodeSchema,
  isoDay,
  licenseSchema,
  linkText,
  listSection,
  locationSchema,
  noFeedRead,
  peopleSchema,
  personText,
  placeAndTermsLine,
  staleNotice,
  timeText,
  toEpisodeRow,
} from '../episode-output.js';
import { wholeNumberSchema } from '../limits.js';
import {
  block,
  code,
  deferredLine,
  deferredNotice,
  deferredSchema,
  joinNotices,
  nameText,
  noticeSchema,
  noticeTrailer,
  plural,
  replacementLines,
  replacementSchema,
} from '../show-output.js';

const NAME = 'podcast_get_episodes';
const MAX_EPISODES = 25;

const recordSchema = episodeSchema.extend({
  feed_url: z.string().describe('The feed this was read from, to cite.'),
  notes: z
    .string()
    .optional()
    .describe('The whole show notes as Markdown, converted from the publisher’s HTML.'),
  people: peopleSchema.describe('The episode’s own credits, else the show’s: see people_from.'),
  people_from: z
    .enum(['episode', 'show'])
    .optional()
    .describe(
      'Whose credits people are. "show" lists the usual people, who may not be in this episode. Absent when there are none.',
    ),
  audio_url: z.string().optional().describe('Audio or video file.'),
  audio_type: z.string().optional().describe('Its declared media type.'),
  audio_bytes: wholeNumberSchema().optional().describe('Its declared size in bytes.'),
  image_url: z.string().optional().describe('Artwork URL.'),
  transcripts: z
    .array(
      z
        .object({
          url: z.string().describe('The file.'),
          type: z.string().optional().describe('Its declared media type.'),
          language: z.string().optional().describe('Its declared language.'),
        })
        .describe('One file.'),
    )
    .describe(
      'Transcript files the feed links. podcast_get_transcript reads one, and podcast_search_transcripts searches it.',
    ),
  chapters_url: z.string().optional().describe('Chapters file the feed links.'),
  chapters_status: z
    .enum(['ok', 'unavailable'])
    .optional()
    .describe(
      'With include_chapters, when has_chapters is true. unavailable: the file could not be read.',
    ),
  chapters: z
    .array(
      z
        .object({
          start_s: z.number().describe('Start, in seconds.'),
          end_s: z.number().optional().describe('End, in seconds.'),
          title: z.string().optional().describe('Chapter title.'),
          url: z.string().optional().describe('A page about the chapter.'),
        })
        .describe('One chapter.'),
    )
    .optional()
    .describe('Chapters in time order. Present when chapters_status is ok.'),
  soundbites: z
    .array(
      z
        .object({
          start_s: z.number().describe('Start, in seconds.'),
          duration_s: z.number().optional().describe('Length, in seconds.'),
          title: z.string().optional().describe('What the publisher calls it.'),
        })
        .describe('One soundbite.'),
    )
    .describe('Highlights the publisher marked.'),
  location: locationSchema.optional().describe('Place the episode is about or made in.'),
  license: licenseSchema.optional().describe('License of the episode, when declared.'),
});

const resultSchema = z
  .object({
    episode: z
      .string()
      .describe(
        'Canonical {feed_id}/{guid} reference, or the input as sent when it could not be resolved to one.',
      ),
    input: z
      .string()
      .optional()
      .describe('The episode link as sent, when it differs from episode.'),
    found: z.boolean().describe('Whether the episode was returned; miss says why not.'),
    miss: z
      .enum(['not_listed', 'not_in_catalog', 'feed_unavailable', 'invalid_reference'])
      .optional()
      .describe(
        'not_listed: the pages read did not identify one episode. not_in_catalog: no show has that feed ID or Apple ID. feed_unavailable: the feed could not be read, so nothing is known. invalid_reference: not a {feed_id}/{guid} value or a pod.link, episodes.fm or Apple Podcasts episode link (?i= with a title).',
      ),
    replaced_by: replacementSchema,
    guidance: z
      .string()
      .optional()
      .describe('When not found: what was looked up and what to try instead.'),
    ...recordSchema.omit({ episode: true }).partial().shape,
  })
  .describe('What one reference names. Everything after guidance is present only when found.');
type Result = z.infer<typeof resultSchema>;

function toResult(episode: EpisodeRecord, input: string | undefined): Result {
  const { audio, chapters, chaptersUrl, imageUrl, license, location, notes, peopleFrom } = episode;
  return {
    ...toEpisodeRow(episode),
    ...(input !== undefined && { input }),
    found: true,
    feed_url: episode.feedUrl,
    ...(notes !== undefined && { notes }),
    people: episode.people,
    ...(peopleFrom && { people_from: peopleFrom }),
    ...(audio && {
      audio_url: audio.url,
      ...(audio.type !== undefined && { audio_type: audio.type }),
      ...(audio.sizeBytes !== undefined && { audio_bytes: audio.sizeBytes }),
    }),
    ...(imageUrl !== undefined && { image_url: imageUrl }),
    transcripts: episode.transcripts,
    ...(chaptersUrl !== undefined && { chapters_url: chaptersUrl }),
    ...(chapters && { chapters_status: chapters.status }),
    ...(chapters?.status === 'ok' && {
      chapters: chapters.chapters.map(({ endS, startS, title, url }) => ({
        start_s: startS,
        ...(endS !== undefined && { end_s: endS }),
        ...(title !== undefined && { title }),
        ...(url !== undefined && { url }),
      })),
    }),
    soundbites: episode.soundbites.map(({ durationS, startS, title }) => ({
      start_s: startS,
      ...(durationS !== undefined && { duration_s: durationS }),
      ...(title !== undefined && { title }),
    })),
    ...(location && { location }),
    ...(license && { license }),
  };
}

/** Everything of a found episode below its common fields, each part a block of its own. */
function recordSections(result: Result): string[] {
  const { audio_bytes: bytes, chapters, people_from: from, soundbites, transcripts } = result;
  return [
    [
      ...episodeLines(result),
      [
        linkText('Feed', result.feed_url),
        linkText('Audio', result.audio_url),
        `Audio type: ${nameText(result.audio_type)}`,
        `Audio size: ${bytes === undefined ? 'Not given' : `${bytes.toLocaleString('en-US')} bytes`}`,
      ].join(' | '),
      placeAndTermsLine(result.location, result.license),
      [
        linkText('Chapters file', result.chapters_url),
        ...(result.chapters_status === undefined
          ? []
          : [`Chapters status: ${result.chapters_status}`]),
      ].join(' | '),
      result.image_url === undefined
        ? 'Artwork: Not given'
        : markdownImage('Artwork', result.image_url),
    ].join('\n'),
    listSection(
      from === undefined ? 'People' : `People (credits of the ${from})`,
      (result.people ?? []).map(personText),
    ),
    listSection(
      'Transcript files',
      (transcripts ?? []).map(({ language, type, url }) =>
        [
          markdownLink('File', url),
          `Type: ${nameText(type)}`,
          `Language: ${nameText(language)}`,
        ].join(' | '),
      ),
    ),
    ...(chapters
      ? [
          listSection(
            'Chapters',
            chapters.map(({ end_s: endS, start_s: startS, title, url }) =>
              [
                `${timeText(startS)}${endS === undefined ? '' : ` to ${timeText(endS)}`} ${nameText(title)}`,
                ...(url === undefined ? [] : [markdownLink('Link', url)]),
              ].join(' | '),
            ),
          ),
        ]
      : []),
    listSection(
      'Soundbites',
      (soundbites ?? []).map(
        ({ duration_s: durationS, start_s: startS, title }) =>
          `${timeText(startS)}, length ${durationS === undefined ? 'not given' : timeText(durationS)}: ${nameText(title)}`,
      ),
    ),
    result.notes === undefined ? 'Notes: Not given' : `Notes:\n${block(result.notes)}`,
  ];
}

export const podcastGetEpisodes = tool(NAME, {
  title: 'Get Podcast Episodes',
  description:
    'Get everything a feed says about up to 25 episodes: full show notes, credited people, audio, transcript links, soundbites, location and license. Set include_chapters to read chapter lists. Takes episode values from podcast_list_episodes or pod.link, episodes.fm and title-bearing Apple Podcasts episode links. For what was said in an episode, use podcast_search_transcripts or podcast_get_transcript.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    episodes: episodesSchema('The first 25 are read; the rest come back in deferred.'),
    include_chapters: z
      .boolean()
      .default(false)
      .describe('Also read the chapter list of each episode whose has_chapters is true.'),
  }),

  output: z.object({
    results: z.array(resultSchema).describe('One entry per distinct reference, in input order.'),
    deferred: deferredSchema('episodes'),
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
      reason: 'invalid_episode_reference',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No entry in episodes is a {feed_id}/{guid} value or a pod.link, episodes.fm or Apple Podcasts episode link (?i= with a title).',
      recovery:
        'Copy the episode value from a podcast_list_episodes row, or send a pod.link, episodes.fm or title-bearing Apple Podcasts episode link.',
    },
    {
      reason: 'feed_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The feed of every episode asked for could not be read.',
      recovery:
        'Call the tool again in a minute, unless the host answered with a lasting HTTP error such as 404, or the feed is too large or is not a podcast feed. podcast_get_related_shows may list another feed of the same show.',
      retryable: true,
    },
  ],

  async handler(input, ctx) {
    const parsed = readEpisodeInputs(input.episodes, MAX_EPISODES);
    const { taken, deferred, hasReference } = parsed;
    if (!hasReference) {
      throw ctx.fail('invalid_episode_reference', ...invalidEpisodeInputsFailure(parsed));
    }
    const signal = withCallDeadline(ctx.signal);
    const today = isoDay(Date.now());
    const { entries, sharedNotice } = await answerEpisodes(taken, signal, (episodes) =>
      getFeedService().getEpisodes(
        { episodes, includeChapters: input.include_chapters },
        { context: ctx, signal },
      ),
    );
    const unread = entries.flatMap((entry) =>
      'answer' in entry && entry.answer.status === 'feed_unavailable'
        ? [{ feedId: entry.feed.feedId, ...entry.answer.feed }]
        : [],
    );
    if (unread.length === entries.length) {
      throw ctx.fail('feed_unavailable', ...noFeedRead(unread));
    }

    const results = entries.map((entry): Result => {
      const { episode, input: sent } = entry;
      if (!('answer' in entry)) {
        return { ...entry, found: false };
      }
      const { answer, feed } = entry;
      return answer.status === 'found'
        ? toResult(answer.episode, sent)
        : {
            episode,
            ...(sent !== undefined && { input: sent }),
            found: false,
            miss: answer.status,
            guidance: episodeMissGuidance(feed.feedId, answer),
          };
    });
    const missed = results.filter(({ found }) => !found).length;
    ctx.log.info('Read podcast episodes', {
      requested: taken.length,
      missed,
      unread: unread.length,
    });

    const future = new Set(
      results.flatMap(({ published, episode }) =>
        published && published.slice(0, 10) > today
          ? [`${episode} (${published.slice(0, 10)})`]
          : [],
      ),
    );
    const notice = joinNotices([
      sharedNotice,
      future.size ? `Future publication dates: ${[...future].join(', ')}.` : undefined,
      missed > 0
        ? `${missed} of ${plural(results.length, 'episode')} ${missed === 1 ? 'was' : 'were'} not found: see guidance on ${missed === 1 ? 'that result' : 'those results'}.`
        : undefined,
      staleNotice(
        entries.flatMap((entry) =>
          'answer' in entry && entry.answer.status === 'found'
            ? [{ feedId: entry.feed.feedId, ...entry.answer.feed }]
            : [],
        ),
      ),
      deferredNotice(deferred, 'episodes', `${MAX_EPISODES} references were read`),
    ]);
    if (notice) ctx.enrich.notice(notice);
    return { results, deferred };
  },

  format: ({ results, deferred }) => {
    const sections = [
      `**${plural(results.length, 'episode')}**`,
      ...results.flatMap((result) => [
        [
          `## ${result.found ? nameText(result.title) : code(result.episode)}`,
          `Found: ${result.found ? 'yes' : 'no'}${result.miss === undefined ? '' : `, ${result.miss}`}${result.input === undefined ? '' : ` | Input: ${code(result.input)}`}`,
          ...replacementLines(result.replaced_by),
          ...(result.guidance === undefined ? [] : [escapeMarkdownInline(result.guidance)]),
        ].join('\n'),
        ...(result.found ? recordSections(result) : []),
      ]),
      deferredLine(deferred),
    ];
    return [{ type: 'text', text: sections.join('\n\n') }];
  },
});
