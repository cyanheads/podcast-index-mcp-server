/**
 * @fileoverview Tool that reads one episode's transcript a page of passages at a time.
 * @module mcp-server/tools/definitions/podcast-get-transcript
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import type { TranscriptReading } from '@/services/feeds/feed-operations.js';
import { getFeedService, withCallDeadline } from '@/services/feeds/feed-service.js';
import { answerEpisode, invalidEpisodeInputFailure, readEpisodeInput } from '../episode-input.js';
import {
  episodeCitation,
  episodeMissGuidance,
  failedFormatsSection,
  noFeedRead,
  noTranscriptGuidance,
  passageBlock,
  passageSchema,
  staleNotice,
  statusText,
  timeText,
  toPassage,
  toTranscript,
  transcriptSchema,
  transcriptSourceLine,
  unreadTranscriptAdvice,
} from '../episode-output.js';
import { limitSchema, offsetSchema, resolveLimit, wholeNumberSchema } from '../limits.js';
import {
  code,
  joinNotices,
  nameText,
  noticeSchema,
  noticeTrailer,
  pastEndNotice,
  plural,
  replacementLines,
  replacementSchema,
} from '../show-output.js';
import { isTranscriptLanguage } from '../transcript-language.js';

const NAME = 'podcast_get_transcript';
const MAX_LIMIT = 1_000;

/** What a page leaves unsaid: that it is empty, or did not start where it was asked to. */
function pageNotice(
  page: Extract<TranscriptReading, { status: 'read' }>,
  { fromS, limit, offset }: { fromS: number | undefined; limit: number; offset: number },
): string | undefined {
  const { isTimed, passages, totalPassages } = page;
  if (passages.length === 0) return pastEndNotice(offset, totalPassages, limit, 'passage');
  if (fromS === undefined || offset > 0) return;
  if (!isTimed) {
    return 'This transcript gives no times, so from_s was ignored and it starts at the first passage.';
  }
  const [first] = passages;
  return first?.index === totalPassages - 1 && first.endS !== undefined && first.endS < fromS
    ? `from_s ${fromS} is after the last passage, which ends at ${timeText(first.endS)}. That passage was returned.`
    : undefined;
}

export const podcastGetTranscript = tool(NAME, {
  title: 'Get Podcast Transcript',
  description:
    'Read one episode’s transcript as timed passages, from the start or from any second of it. Takes an episode value from podcast_list_episodes or a pod.link, episodes.fm or Apple Podcasts episode link (?i= with a title). To read around a quote, set offset to the passage number of a podcast_search_transcripts match, less one or two; to find a quote, use that tool. Speaker labels are the publisher’s and are often numbers, not names: the opening usually shows which is the host.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    episode: z
      .string()
      .min(1)
      .describe(
        'The episode value of a podcast_list_episodes row ({feed_id}/{guid}) or a pod.link, episodes.fm or Apple Podcasts episode link (?i= with a title).',
      ),
    language: z
      .string()
      .optional()
      .describe(
        'Read the transcript in this language. "en" matches every region, "en-US" only itself. Include a letter or digit, or leave blank to take the best available file.',
      ),
    from_s: z
      .number()
      .min(0)
      .optional()
      .describe(
        'Start at the passage that holds this second of the episode. An offset above 0 overrides it.',
      ),
    limit: limitSchema({ default: 40, cap: MAX_LIMIT, noun: 'Passages per page' }),
    offset: offsetSchema(
      'Index of the first passage: next_offset with the same episode and language, or the passage number of a podcast_search_transcripts match.',
    ),
  }),

  output: z.object({
    episode: z
      .string()
      .describe(
        'Canonical {feed_id}/{guid} reference, or the input as sent when it could not be resolved to one.',
      ),
    input: z
      .string()
      .optional()
      .describe('The episode link as sent, when it differs from episode.'),
    found: z.boolean().describe('Whether there is a transcript to read.'),
    replaced_by: replacementSchema,
    title: z.string().optional().describe('Episode title, as published.'),
    show_title: z.string().optional().describe('Show title, from the feed, else from the catalog.'),
    ...transcriptSchema.shape,
    available_languages: z
      .array(z.string())
      .describe(
        'Languages of this episode’s transcripts; a file declaring none counts as the show’s.',
      ),
    passages: z
      .array(
        z
          .object({
            index: wholeNumberSchema().describe('Position in the transcript, usable as offset.'),
            ...passageSchema.shape,
          })
          .describe('One passage: a speaker for up to a minute.'),
      )
      .describe('The passages of this page, in order.'),
    total_passages: wholeNumberSchema().optional().describe('Passages in the whole transcript.'),
    next_offset: wholeNumberSchema()
      .optional()
      .describe('Offset of the next page. Absent on the last one.'),
    guidance: z
      .string()
      .optional()
      .describe('When not found: what is missing and what to try instead.'),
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
      reason: 'invalid_language',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A nonblank language contains no letter or digit.',
      recovery: 'Send a language such as "en" or omit language to let the server choose.',
    },
    {
      reason: 'invalid_episode_reference',
      code: JsonRpcErrorCode.ValidationError,
      when: 'episode is not a {feed_id}/{guid} value or a pod.link, episodes.fm or Apple Podcasts episode link (?i= with a title).',
      recovery:
        'Copy the episode value from a podcast_list_episodes row, or send a pod.link, episodes.fm or title-bearing Apple Podcasts episode link.',
    },
    {
      reason: 'feed_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The feed of the episode’s show could not be read.',
      recovery:
        'Call the tool again in a minute, unless the host answered with a lasting HTTP error such as 404, or the feed is too large or is not a podcast feed. podcast_get_related_shows may list another feed of the same show.',
      retryable: true,
    },
    {
      reason: 'transcript_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The feed links a transcript, but every file of it failed.',
      recovery:
        'If the reason is timed_out, or unreachable without a lasting HTTP error such as 404, call the tool again in a minute; otherwise call podcast_get_episodes with include_chapters true.',
      retryable: true,
    },
  ],

  async handler(input, ctx) {
    const named = readEpisodeInput(input.episode);
    if (!named.reference) {
      throw ctx.fail('invalid_episode_reference', ...invalidEpisodeInputFailure(named));
    }
    const { from_s: fromS, offset } = input;
    const language = input.language?.trim() || undefined;
    if (language && !isTranscriptLanguage(language)) {
      throw ctx.fail('invalid_language', 'language needs a letter or digit, for example "en".', {
        field: 'language',
      });
    }
    const { applied: limit, notice: limitNotice } = resolveLimit(ctx, {
      tool: NAME,
      field: 'limit',
      requested: input.limit,
      cap: MAX_LIMIT,
    });
    const signal = withCallDeadline(ctx.signal);
    const { entry, sharedNotice } = await answerEpisode(named, signal, (episode) =>
      getFeedService().readTranscript(
        {
          episode,
          limit,
          offset,
          ...(fromS !== undefined && { fromS }),
          ...(language !== undefined && { language }),
        },
        { context: ctx, signal },
      ),
    );
    const identity = {
      episode: entry.episode,
      ...(entry.input !== undefined && { input: entry.input }),
    };
    if (!('answer' in entry)) {
      return {
        ...identity,
        found: false,
        available_languages: [],
        passages: [],
        guidance: entry.guidance,
        ...(entry.replaced_by !== undefined && { replaced_by: entry.replaced_by }),
      };
    }
    const { answer, feed } = entry;
    ctx.log.info('Read a podcast transcript', { status: answer.status, offset, limit });
    if (answer.status === 'feed_unavailable') {
      throw ctx.fail('feed_unavailable', ...noFeedRead([{ feedId: feed.feedId, ...answer.feed }]));
    }
    if (answer.status === 'not_listed') {
      if (sharedNotice) ctx.enrich.notice(sharedNotice);
      return {
        ...identity,
        found: false,
        ...(feed.title !== undefined && { show_title: feed.title }),
        available_languages: [],
        passages: [],
        guidance: episodeMissGuidance(feed.feedId, answer),
      };
    }
    if (answer.status === 'unavailable') {
      const { hint, retryable } = unreadTranscriptAdvice(answer.failed);
      throw ctx.fail(
        'transcript_unavailable',
        `The feed links a transcript of this episode, but no file of it could be read: ${answer.failed
          .map(
            ({ httpStatus, reason, type }) =>
              `${type ?? 'undeclared type'} (${statusText(reason, httpStatus)})`,
          )
          .join(', ')}.`,
        { recovery: { hint }, retryable },
      );
    }

    const isRead = answer.status === 'read';
    const notice = joinNotices([
      sharedNotice,
      limitNotice,
      isRead ? pageNotice(answer, { fromS, limit, offset }) : undefined,
      staleNotice([{ feedId: feed.feedId, ...answer.feed }]),
    ]);
    if (notice) ctx.enrich.notice(notice);
    const heading = {
      ...identity,
      found: isRead,
      ...episodeCitation(answer),
      ...(answer.title !== undefined && { title: answer.title }),
      ...(answer.showTitle !== undefined && { show_title: answer.showTitle }),
      available_languages: answer.availableLanguages,
    };
    if (!isRead) {
      return {
        ...heading,
        passages: [],
        guidance: noTranscriptGuidance(answer.availableLanguages, language),
      };
    }
    return {
      ...heading,
      ...toTranscript(answer.failed, answer.source),
      passages: answer.passages.map((passage) => ({
        index: passage.index,
        ...toPassage(passage),
      })),
      total_passages: answer.totalPassages,
      ...(answer.nextOffset !== undefined && { next_offset: answer.nextOffset }),
    };
  },

  format: (result) => {
    const {
      available_languages: languages,
      next_offset: nextOffset,
      total_passages: total,
    } = result;
    const sections = [
      [
        `# ${nameText(result.title)}`,
        `Episode ${code(result.episode)}${result.input === undefined ? '' : ` | Input: ${code(result.input)}`} | Show: ${nameText(result.show_title)}`,
        [
          `Transcript found: ${result.found ? 'yes' : 'no'}`,
          ...(total === undefined ? [] : [plural(total, 'passage')]),
          ...(nextOffset === undefined ? [] : [`next offset ${nextOffset}`]),
        ].join(' · '),
        ...transcriptSourceLine(result),
        ...replacementLines(result.replaced_by),
        `Available languages: ${languages.length > 0 ? escapeMarkdownInline(languages.join(', ')) : 'none given'}`,
        ...(result.guidance === undefined ? [] : [escapeMarkdownInline(result.guidance)]),
      ].join('\n'),
      ...result.passages.map(passageBlock),
      ...failedFormatsSection(result),
    ];
    return [{ type: 'text', text: sections.join('\n\n') }];
  },
});
