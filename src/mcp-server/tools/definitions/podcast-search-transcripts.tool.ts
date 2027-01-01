/**
 * @fileoverview Tool that finds where something was said in chosen episodes, from the
 * transcripts their publishers provide.
 * @module mcp-server/tools/definitions/podcast-search-transcripts
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import type { TranscriptSearch } from '@/services/feeds/feed-operations.js';
import { getFeedService, withCallDeadline } from '@/services/feeds/feed-service.js';
import { parseQuery } from '@/services/text/query-parser.js';
import {
  type AnsweredEpisode,
  answerEpisodes,
  episodesSchema,
  invalidEpisodeInputsFailure,
  readEpisodeInputs,
} from '../episode-input.js';
import {
  episodeCitation,
  episodeMissGuidance,
  failedFormatsSection,
  listSection,
  matchBlock,
  noFeedRead,
  noTranscriptGuidance,
  passageSchema,
  staleNotice,
  toPassage,
  toTranscript,
  transcriptSchema,
  transcriptSourceLine,
  unreadTranscriptAdvice,
} from '../episode-output.js';
import { limitSchema, offsetSchema, resolveLimit, wholeNumberSchema } from '../limits.js';
import {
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
import { isTranscriptLanguage } from '../transcript-language.js';

const NAME = 'podcast_search_transcripts';
const MAX_EPISODES = 25;
/** Passages of a non-Latin script take 2 KB on each surface, so this many of 25 episodes are 1 MB. */
const MAX_MATCHES = 20;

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
    title: z.string().optional().describe('Episode title, as published.'),
    show_title: z.string().optional().describe('Show title, from the feed, else from the catalog.'),
    status: z
      .enum([
        'searched',
        'no_transcript',
        'unavailable',
        'not_listed',
        'not_in_catalog',
        'feed_unavailable',
        'invalid_reference',
      ])
      .describe(
        'Only searched means the words were looked for. no_transcript: the feed links none, or none in language. unavailable: it links some, but no file could be read. not_listed: the pages read did not identify one episode. not_in_catalog: no show has that feed ID or Apple ID. feed_unavailable: the feed could not be read. invalid_reference: not a {feed_id}/{guid} value or a pod.link, episodes.fm or Apple Podcasts episode link (?i= with a title).',
      ),
    ...transcriptSchema.shape,
    replaced_by: replacementSchema,
    available_languages: z
      .array(z.string())
      .optional()
      .describe('With no_transcript, the languages it does have transcripts in.'),
    total_matches: wholeNumberSchema()
      .optional()
      .describe('Passages that match, returned or not. Present when searched.'),
    next_match_offset: wholeNumberSchema()
      .optional()
      .describe('Matches to skip for the next page of this search. Absent when none remain.'),
    matches: z
      .array(
        passageSchema
          .extend({
            start_s: z
              .number()
              .optional()
              .describe(
                'When the first matched word is said, in seconds: the start of its cue. Cite this for the matched words.',
              ),
            passage_start_s: z
              .number()
              .optional()
              .describe(
                'Where the passage, and so text, begins, in seconds: its start_s in podcast_get_transcript. Cite this for the opening words.',
              ),
            end_s: z
              .number()
              .optional()
              .describe(
                'End of the passage, in seconds, or of the next one when a phrase runs into it.',
              ),
            passage: wholeNumberSchema().describe(
              'Index of the passage, usable as offset in podcast_get_transcript. When a phrase runs into the next passage, this is the first of the two, and text and end_s cover both.',
            ),
          })
          .describe('One match, covering two passages when a phrase crosses their boundary.'),
      )
      .describe('This page of matches in spoken order. Empty after the last match.'),
    no_match: z
      .array(
        z
          .object({
            word: z.string().describe('A word or phrase of the query.'),
            passages: wholeNumberSchema().describe('Passages that hold it on its own.'),
          })
          .describe('One term.'),
      )
      .optional()
      .describe(
        'When searched without a match: each word or phrase of the query on its own. A phrase in no passage is followed by its words.',
      ),
    guidance: z.string().optional().describe('When not searched: why, and what to try instead.'),
  })
  .describe('What one reference names.');
type Result = z.infer<typeof resultSchema>;

function toResult(
  entry: AnsweredEpisode<TranscriptSearch>,
  language: string | undefined,
  offset: number,
): Result {
  const { episode, input } = entry;
  const identity = { episode, ...(input !== undefined && { input }) };
  if (!('answer' in entry)) {
    const { miss, ...unresolved } = entry;
    return { ...unresolved, status: miss, matches: [] };
  }
  const { answer, feed } = entry;
  if (answer.status === 'not_listed' || answer.status === 'feed_unavailable') {
    return {
      ...identity,
      ...(feed.title !== undefined && { show_title: feed.title }),
      status: answer.status,
      matches: [],
      guidance: episodeMissGuidance(feed.feedId, answer),
    };
  }
  const heading = {
    ...identity,
    ...episodeCitation(answer),
    ...(answer.title !== undefined && { title: answer.title }),
    ...(answer.showTitle !== undefined && { show_title: answer.showTitle }),
    status: answer.status,
  };
  switch (answer.status) {
    case 'no_transcript':
      return {
        ...heading,
        ...(answer.availableLanguages.length > 0 && {
          available_languages: answer.availableLanguages,
        }),
        matches: [],
        guidance: noTranscriptGuidance(answer.availableLanguages, language),
      };
    case 'unavailable':
      return {
        ...heading,
        ...toTranscript(answer.failed),
        matches: [],
        guidance: `The feed links a transcript, but no file of it could be read, so nothing was searched. ${unreadTranscriptAdvice(answer.failed).hint}`,
      };
    case 'searched':
      return {
        ...heading,
        ...toTranscript(answer.failed, answer.source),
        total_matches: answer.totalMatches,
        ...(answer.nextPassage !== undefined && {
          next_match_offset: offset + answer.matches.length,
        }),
        matches: answer.matches.map(({ passage, passageStartS, ...match }) => ({
          ...toPassage(match),
          ...(passageStartS !== undefined && { passage_start_s: passageStartS }),
          passage,
        })),
        ...(answer.noMatch && { no_match: answer.noMatch }),
      };
  }
}

const quoted = (words: readonly string[]) => words.map((word) => `"${word}"`).join(', ');

/**
 * Why passages were searched and none matched: which words and phrases are there at all, and
 * the search to make next. A bare zero would read as "it was never said".
 */
function zeroNotice(results: readonly Result[], hasExclusion: boolean): string | undefined {
  const searched = results.filter(({ status }) => status === 'searched');
  const empty = searched.filter(({ total_matches: total }) => total === 0);
  if (empty.length === 0) return;
  const counts = Map.groupBy(
    empty.flatMap(({ no_match: noMatch }) => noMatch ?? []),
    ({ word }) => word,
  );
  /** A transcript that holds a phrase does not count its words, so theirs may be no total. */
  const terms = [...counts]
    .filter(([, counted]) => counted.length === empty.length)
    .map(([word, counted]) => ({
      /** Whether one call can return every passage with it: the maximum is per transcript. */
      isListable: counted.every(({ passages }) => passages <= MAX_MATCHES),
      passages: counted.reduce((sum, { passages }) => sum + passages, 0),
      word,
    }));
  const present = terms
    .filter(({ passages }) => passages > 0)
    .toSorted((a, b) => a.passages - b.passages);
  /** A word in more passages, such as "and", would bring up any part of the episode. */
  const rarest = present.find(({ isListable }) => isListable);
  const missing = terms.filter(({ passages }) => passages === 0).map(({ word }) => word);
  const phrases = missing.filter((term) => term.includes(' '));
  const absent = missing.filter((term) => !term.includes(' '));
  /** Phrases all of whose words were said, though not together. */
  const apart = phrases.filter((phrase) =>
    phrase.split(' ').every((part) => present.some(({ word }) => word === part)),
  );
  const next = [
    ...(rarest && terms.length > 1 ? [`for "${rarest.word}" alone`] : []),
    ...(apart.length > 0 ? [`for ${quoted(apart)} without the quotes`] : []),
    ...(!rarest && apart.length === 0 && absent.length === 0 && present.length > 1
      ? ['for one of them with a rarer word said near it']
      : []),
  ];
  const where =
    searched.length === 1
      ? 'No passage of the transcript'
      : `In ${empty.length} of the ${searched.length} transcripts searched, no passage`;
  return [
    `${where} matches the whole query. That does not mean it was never said.`,
    ...(phrases.length > 0
      ? [
          `The ${phrases.length === 1 ? 'phrase' : 'phrases'} ${quoted(phrases)} ${phrases.length === 1 ? 'is' : 'are'} in none.`,
        ]
      : []),
    ...(present.length > 0
      ? [
          `Alone, ${present.map(({ passages, word }) => `"${word}" is in ${plural(passages, 'passage')}`).join(' and ')}.`,
        ]
      : []),
    ...(absent.length > 0
      ? [
          `${quoted(absent)} ${absent.length === 1 ? 'is' : 'are'} in none: transcripts misspell names, so try another spelling or a word said near it.`,
        ]
      : []),
    ...(next.length > 0 ? [`Search again ${next.join(', or ')}.`] : []),
    ...(hasExclusion ? ['Passages with an excluded word were left out: try without them.'] : []),
  ].join(' ');
}

export const podcastSearchTranscripts = tool(NAME, {
  title: 'Search Podcast Transcripts',
  description:
    'Find where something was said in up to 25 episodes. Use episode values from podcast_list_episodes (has_transcript finds transcript links) or pod.link, episodes.fm and title-bearing Apple Podcasts episode links. Matches give the speaker and times when known, and the transcript URL to cite. A quoted phrase can join two adjacent passages with the same speaker label or both unlabeled. Continue the search with match_offset. For context use podcast_get_transcript with start_s as from_s, or offset at the first passage or one or two earlier. Read both passages to check a crossing quote. Zero matches cannot establish that something was never said. no_match counts terms separately. no_transcript and unavailable mean nothing was searched.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    episodes: episodesSchema('The first 25 are searched; the rest come back in deferred.'),
    query: z
      .string()
      .describe(
        'Use one to three distinctive words, ignoring case and accents. All must match in one passage unless a quoted phrase crosses into the next with the same speaker label or both unlabeled. Catalan l·l also matches ll. An unquoted hyphenated word also finds its joined form. Quote a term to skip that expansion and Arabic spelling alternatives. There is no stemming, so use mite OR mites. "a phrase" matches in order, -word excludes, and OR joins only the two terms beside it, so quote a phrase there: varroa OR "mite treatment".',
      ),
    language: z
      .string()
      .optional()
      .describe(
        'Search only transcripts in this language. "en" matches every region, "en-US" only itself. Include a letter or digit, or leave blank to take the best available file.',
      ),
    match_offset: offsetSchema(
      'Matches to skip per episode. Pass next_match_offset with the same query, language and page size. Start at zero for a new search.',
    ),
    matches_per_episode: limitSchema({
      default: 5,
      cap: MAX_MATCHES,
      noun: 'Matching passages returned per episode',
      note: 'total_matches counts them all.',
    }),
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
      reason: 'invalid_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The query has no word to search for, over 32 terms, or over 1,000 characters.',
      recovery:
        'Send up to 32 plain words or "quoted phrases", with OR between alternatives and -word to exclude.',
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
    const query = parseQuery(input.query);
    const language = input.language?.trim() || undefined;
    if (language && !isTranscriptLanguage(language)) {
      throw ctx.fail('invalid_language', 'language needs a letter or digit, for example "en".', {
        field: 'language',
      });
    }
    const { applied: matchesPerEpisode, notice: limitNotice } = resolveLimit(ctx, {
      tool: NAME,
      field: 'matches_per_episode',
      requested: input.matches_per_episode,
      cap: MAX_MATCHES,
      next: 'total_matches counts them all.',
    });
    const signal = withCallDeadline(ctx.signal);
    const { entries, sharedNotice } = await answerEpisodes(taken, signal, (episodes) =>
      getFeedService().searchTranscripts(
        {
          episodes,
          query,
          matchesPerEpisode,
          matchOffset: input.match_offset,
          ...(language !== undefined && { language }),
        },
        { context: ctx, signal },
      ),
    );
    const answered = entries.filter((entry) => 'answer' in entry);
    const unread = answered.flatMap(({ answer, feed }) =>
      answer.status === 'feed_unavailable' ? [{ feedId: feed.feedId, ...answer.feed }] : [],
    );
    if (unread.length === entries.length) {
      throw ctx.fail('feed_unavailable', ...noFeedRead(unread));
    }

    const results = entries.map((entry) => toResult(entry, language, input.match_offset));
    const next = results.find(
      (result) => result.next_match_offset !== undefined,
    )?.next_match_offset;
    const exhausted = results.filter(
      ({ total_matches: total, matches }) =>
        total !== undefined && total > 0 && matches.length === 0,
    );
    const searched = results.filter(({ status }) => status === 'searched').length;
    const unsearched = results.length - searched;
    /** Where to read on in each transcript with more matches than were returned. */
    const more = answered.flatMap(({ answer, episode }) =>
      answer.status === 'searched' && answer.nextPassage !== undefined
        ? [`${episode} from offset ${answer.nextPassage}`]
        : [],
    );
    ctx.log.info('Searched podcast transcripts', {
      requested: taken.length,
      searched,
      unread: unread.length,
      matches: results.reduce((sum, { total_matches: total = 0 }) => sum + total, 0),
    });

    const notice = joinNotices([
      sharedNotice,
      ...query.rereadings,
      ...(query.spellingNotices ?? []),
      limitNotice,
      unsearched > 0
        ? `${searched === 0 ? 'Nothing was searched, so this says nothing about what was said' : `${unsearched} of ${plural(results.length, 'episode')} ${unsearched === 1 ? 'was' : 'were'} not searched`}: see guidance on ${unsearched === 1 ? 'that result' : 'those results'}.`
        : undefined,
      zeroNotice(results, query.excluded.length > 0),
      exhausted.length > 0
        ? `match_offset ${input.match_offset} is past the last match for ${exhausted.map(({ episode }) => episode).join(', ')}. Use a smaller match_offset to see those matches.`
        : undefined,
      next !== undefined
        ? `Continue this search with match_offset ${next} for episodes with more matches. ${matchesPerEpisode < MAX_MATCHES ? 'Raise matches_per_episode for a larger page. ' : ''}For context, read on with podcast_get_transcript: ${more.join('; ')}.`
        : undefined,
      staleNotice(
        answered.flatMap(({ answer, feed }) =>
          answer.status === 'feed_unavailable' || answer.status === 'not_listed'
            ? []
            : [{ feedId: feed.feedId, ...answer.feed }],
        ),
      ),
      deferredNotice(deferred, 'episodes', `${MAX_EPISODES} references were searched`),
    ]);
    if (notice) ctx.enrich.notice(notice);
    return { results, deferred };
  },

  format: ({ results, deferred }) => {
    const sections = [
      `**${plural(results.length, 'episode')}**`,
      ...results.flatMap((result) => [
        [
          `## ${nameText(result.title)}`,
          `Episode ${code(result.episode)}${result.input === undefined ? '' : ` | Input: ${code(result.input)}`} | Show: ${nameText(result.show_title)} | Status: ${result.status}${result.total_matches === undefined ? '' : ` | ${plural(result.total_matches, 'matching passage')}`}`,
          ...(result.next_match_offset === undefined
            ? []
            : [`next match offset ${result.next_match_offset}`]),
          ...transcriptSourceLine(result),
          ...replacementLines(result.replaced_by),
          ...(result.available_languages
            ? [
                `Available languages: ${escapeMarkdownInline(result.available_languages.join(', '))}`,
              ]
            : []),
          ...(result.guidance === undefined ? [] : [escapeMarkdownInline(result.guidance)]),
        ].join('\n'),
        ...result.matches.map(matchBlock),
        ...(result.no_match
          ? [
              listSection(
                'Passages that hold each word on its own',
                result.no_match.map(
                  ({ passages, word }) =>
                    `${escapeMarkdownInline(word)}: ${passages.toLocaleString('en-US')}`,
                ),
              ),
            ]
          : []),
        ...failedFormatsSection(result),
      ]),
      deferredLine(deferred),
    ];
    return [{ type: 'text', text: sections.join('\n\n') }];
  },
});
