/**
 * @fileoverview What the tools that read publishers' feeds share: the output schemas for an
 * episode, its credits and its transcript passages, their Markdown twins, and the wording for
 * a feed, episode or transcript that could not be read.
 * @module mcp-server/tools/episode-output
 */

import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import type {
  EpisodeMiss,
  EpisodeSummary,
  FailedTranscript,
  FeedCopy,
  FeedFailure,
  TranscriptPassage,
  TranscriptSource,
} from '@/services/feeds/feed-operations.js';
import {
  EPISODE_TYPES,
  type FeedFailureReason,
  TRANSCRIPT_FAILURE_REASONS,
  TRANSCRIPT_FORMATS,
} from '@/services/feeds/types.js';
import { wholeNumberSchema } from './limits.js';
import { block, code, nameText, plural } from './show-output.js';
import { isTranscriptLanguage } from './transcript-language.js';

// Times

/** A moment as ISO 8601 UTC, to the second. */
export function isoTime(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
}

/** The UTC day of a moment. */
export function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Only a future UTC day calls for a separate elapsed date. */
export const newestToDateSchema = z
  .string()
  .optional()
  .describe(
    'Latest publication date at or before the call, UTC YYYY-MM-DD, on the pages read. Only given when newest_in_feed is a future UTC day and an earlier date has arrived.',
  );

/** Projects the feed-wide dates before any list filters. */
export function feedDates(
  { newestMs, newestToDateMs }: { newestMs?: number; newestToDateMs?: number },
  today: string,
): { newest_in_feed?: string; newest_to_date_in_feed?: string } {
  if (newestMs === undefined) return {};
  const newest = isoDay(newestMs);
  return {
    newest_in_feed: newest,
    ...(newest > today &&
      newestToDateMs !== undefined && { newest_to_date_in_feed: isoDay(newestToDateMs) }),
  };
}

/** Feed IDs here are unique even when several input references name one show. */
export function futureFeedNotice(
  feeds: readonly { feedId: number; newestMs?: number; newestToDateMs?: number }[],
  today: string,
): string | undefined {
  const dates = feeds.flatMap((feed) => {
    const { newest_in_feed: newest, newest_to_date_in_feed: elapsed } = feedDates(feed, today);
    return newest && newest > today
      ? [
          `feed ${feed.feedId} (${newest}${elapsed ? '' : ', no date on the pages read has arrived'})`,
        ]
      : [];
  });
  return dates.length ? `Future publication dates: ${dates.join(', ')}.` : undefined;
}

/** A position in audio, or a length of it: `0:12:30 (750 s)`. */
export function timeText(seconds: number): string {
  const whole = Math.floor(seconds);
  const pad = (value: number) => String(value).padStart(2, '0');
  const clock = `${Math.floor(whole / 3600)}:${pad(Math.floor(whole / 60) % 60)}:${pad(whole % 60)}`;
  return `${clock} (${seconds} s)`;
}

const yesNo = (value: boolean | undefined) =>
  value === undefined ? 'Not given' : value ? 'yes' : 'no';

/** A link under a label the server writes, or that the feed gives none. */
export function linkText(label: string, url: string | undefined): string {
  return url === undefined ? `${label}: Not given` : markdownLink(label, url);
}

// Episodes

/** The publisher's declaration applies only to the channel or item carrying it. */
export const aiContentSchema = z
  .boolean()
  .optional()
  .describe(
    'Whether the publisher declares use of AI-generated content in production. Absent when unknown.',
  );

/** What a list row and a whole episode have in common. */
export const episodeSchema = z
  .object({
    episode: z
      .string()
      .describe(
        '{feed_id}/{guid}. Pass it unchanged to podcast_search_transcripts, podcast_get_transcript or podcast_get_episodes.',
      ),
    feed_id: wholeNumberSchema().describe('Podcast Index feed ID of its show.'),
    show_title: z.string().optional().describe('Show title, from the feed, else from the catalog.'),
    title: z.string().optional().describe('Episode title, as published.'),
    published: z.string().optional().describe('Publication time, ISO 8601 UTC.'),
    duration_s: z.number().optional().describe('Length in seconds, as the feed declares it.'),
    season: z.number().optional().describe('Season number.'),
    number: z.number().optional().describe('Episode number.'),
    type: z
      .enum(EPISODE_TYPES)
      .optional()
      .describe('Absent when the feed does not declare it, which means a full episode.'),
    explicit: z.boolean().optional().describe('Absent when the feed does not declare it.'),
    ai_content: aiContentSchema,
    transcript_formats: z
      .array(z.string())
      .describe(
        'Media types of the transcripts the feed links, "not declared" for a link without one; the files are not opened. Empty: no transcript.',
      ),
    transcript_languages: z
      .array(z.string())
      .describe(
        'Languages declared for those transcripts. Often empty, since few feeds declare any.',
      ),
    has_chapters: z
      .boolean()
      .describe('Whether podcast_get_episodes can return chapters for it with include_chapters.'),
    page_url: z.string().optional().describe('The episode’s web page, to cite.'),
  })
  .describe('One episode.');
export type EpisodeRow = z.infer<typeof episodeSchema>;

/** The feed's episode page and date, independent of the transcript file. */
export function episodeCitation({
  pageUrl,
  publishedMs,
}: Pick<EpisodeSummary, 'pageUrl' | 'publishedMs'>) {
  return {
    ...(publishedMs !== undefined && { published: isoTime(publishedMs) }),
    ...(pageUrl !== undefined && { page_url: pageUrl }),
  };
}

export function toEpisodeRow(episode: EpisodeSummary): EpisodeRow {
  const { durationS, explicit, feedId, number, season, showTitle } = episode;
  return {
    episode: `${feedId}/${episode.id}`,
    feed_id: feedId,
    ...(showTitle !== undefined && { show_title: showTitle }),
    ...(episode.title !== undefined && { title: episode.title }),
    ...episodeCitation(episode),
    ...(durationS !== undefined && { duration_s: durationS }),
    ...(season !== undefined && { season }),
    ...(number !== undefined && { number }),
    ...(episode.type !== undefined && { type: episode.type }),
    ...(explicit !== undefined && { explicit }),
    ...(episode.aiContent !== undefined && { ai_content: episode.aiContent }),
    transcript_formats: episode.transcriptTypes,
    transcript_languages: episode.transcriptLanguages,
    has_chapters: episode.hasChapters,
  };
}

function transcriptsText(formats: readonly string[], languages: readonly string[]): string {
  if (formats.length === 0) return 'none';
  const spoken = languages.length > 0 ? languages.join(', ') : 'language not given';
  return escapeMarkdownInline(`${formats.join(', ')} (${spoken})`);
}

/** An episode's common fields as the lines of one paragraph, below a heading with its title. */
export function episodeLines(
  row: {
    [Field in keyof EpisodeRow]?: EpisodeRow[Field] | undefined;
  },
): string[] {
  const { duration_s: durationS, feed_id: feedId } = row;
  return [
    [
      ...(row.episode === undefined ? [] : [`Episode ${code(row.episode)}`]),
      `Show: ${nameText(row.show_title)}${feedId === undefined ? '' : ` (feed ${code(feedId)})`}`,
    ].join(' | '),
    [
      `Published: ${row.published ?? 'Not given'}`,
      `Duration: ${durationS === undefined ? 'Not given' : timeText(durationS)}`,
      `Season: ${row.season ?? 'Not given'}`,
      `Number: ${row.number ?? 'Not given'}`,
      `Type: ${row.type ?? 'Not given'}`,
      `Explicit: ${yesNo(row.explicit)}`,
      ...(row.ai_content === undefined ? [] : [`AI content: ${yesNo(row.ai_content)}`]),
    ].join(' | '),
    [
      `Transcripts: ${transcriptsText(row.transcript_formats ?? [], row.transcript_languages ?? [])}`,
      `Chapters: ${yesNo(row.has_chapters)}`,
      linkText('Episode page', row.page_url),
    ].join(' | '),
  ];
}

// Credits, places and terms, of a show or of an episode

export const peopleSchema = z.array(
  z
    .object({
      name: z.string().describe('Name, as published.'),
      role: z
        .string()
        .optional()
        .describe(
          'Role in lowercase, such as "guest". Absent when not declared, which means host.',
        ),
      link: z.string().optional().describe('A page about the person.'),
    })
    .describe('One person.'),
);

export const locationSchema = z.object({
  name: z.string().optional().describe('Place name, as published.'),
  geo: z.string().optional().describe('Coordinates as a geo: URI.'),
  osm: z.string().optional().describe('OpenStreetMap object, such as R113314.'),
});

export const licenseSchema = z.object({
  text: z.string().optional().describe('License identifier or name, as published.'),
  url: z.string().optional().describe('The license’s page.'),
});

/** A heading, then one list item per row, or `none`. */
export function listSection(heading: string, items: readonly string[]): string {
  return items.length > 0
    ? [`${heading}:`, ...items.map((item) => `- ${item}`)].join('\n')
    : `${heading}: none`;
}

export function personText({ link, name, role }: z.infer<typeof peopleSchema>[number]): string {
  return [
    escapeMarkdownInline(name),
    ...(role === undefined ? [] : [`role: ${escapeMarkdownInline(role)}`]),
    ...(link === undefined ? [] : [markdownLink('Link', link)]),
  ].join(' | ');
}

/** Both on one line, each with every part the feed gives. */
export function placeAndTermsLine(
  location: z.infer<typeof locationSchema> | undefined,
  license: z.infer<typeof licenseSchema> | undefined,
): string {
  const place = location && [
    ...(location.name === undefined ? [] : [escapeMarkdownInline(location.name)]),
    ...(location.geo === undefined ? [] : [`geo ${code(location.geo)}`]),
    ...(location.osm === undefined ? [] : [`OpenStreetMap ${code(location.osm)}`]),
  ];
  const terms = license && [
    ...(license.text === undefined ? [] : [escapeMarkdownInline(license.text)]),
    ...(license.url === undefined ? [] : [markdownLink('License', license.url)]),
  ];
  return `Location: ${place?.join(', ') ?? 'Not given'} | License: ${terms?.join(', ') ?? 'Not given'}`;
}

// Files a host refused

export const httpStatusSchema = wholeNumberSchema()
  .optional()
  .describe(
    'With unreachable, the HTTP error the host answered with. 408, 425, 429 and 5xx may pass; any other will not. Absent when it gave no answer.',
  );

/** `http_status`, to spread into a row: left out when no HTTP error was the reason. */
export const httpStatusField = (httpStatus: number | undefined) =>
  httpStatus === undefined ? {} : { http_status: httpStatus };

/** The statuses below 500 that say to come back later: too slow, too early, too many requests. */
const PASSING_STATUSES: ReadonlySet<number> = new Set([408, 425, 429]);

/** Whether a host's answer means that it would answer the same again. */
const isLastingAnswer = (httpStatus: number | undefined) =>
  httpStatus !== undefined && httpStatus < 500 && !PASSING_STATUSES.has(httpStatus);

/** `unreachable, HTTP 404`, or the status alone. */
export function statusText(status: string, httpStatus: number | undefined): string {
  return httpStatus === undefined ? status : `${status}, HTTP ${httpStatus}`;
}

// Feeds that could not be read, or not just now

const FEED_PROBLEMS: Readonly<Record<FeedFailureReason, string>> = {
  unreachable: 'its host could not be reached, sent nothing for 10 seconds, or took more than 25',
  timed_out: 'there was no time left to read it',
  too_large:
    'it is over this server’s limit of 50 MB, 50,000 episodes, a million characters in one episode or 10 seconds of parsing',
  truncated: 'the document broke off before its end',
  not_a_feed: 'its address returns something other than a podcast feed',
};

/** What each status of a feed says, for the schemas that carry one. */
export const FEED_STATUS_TEXT =
  'ok: read within the last 15 minutes. stale: an older copy, from read_at. Not read: unreachable (no connection, nothing sent for 10 seconds, not complete after 25, or the HTTP error in http_status), timed_out (this call’s 30 seconds ran out first), too_large (over 50 MB, 50,000 episodes, a million characters in one episode or 10 seconds of parsing), truncated (the document broke off before its end), not_a_feed (the address returns something else).';

/** A feed there is no copy of. */
export type UnreadFeed = FeedFailure & { feedId: number };

/** Whether there was a copy of a feed to answer from. */
export function wasRead<Report extends FeedCopy | FeedFailure>(
  report: Report,
): report is Extract<Report, FeedCopy> {
  return report.status === 'ok' || report.status === 'stale';
}

/** Each feed once, with what went wrong. */
export function unreadFeedsText(feeds: readonly UnreadFeed[]): string {
  const problems = new Map(
    feeds.map(({ feedId, httpStatus, status }) => [
      feedId,
      httpStatus === undefined
        ? FEED_PROBLEMS[status]
        : `its host answered with HTTP ${httpStatus}`,
    ]),
  );
  return Array.from(problems, ([feedId, problem]) => `feed ${feedId} (${problem})`).join(', ');
}

/** Whether calling again would end the same way. */
const isLasting = ({ httpStatus, status }: UnreadFeed) =>
  status === 'too_large' || status === 'not_a_feed' || isLastingAnswer(httpStatus);

const OTHER_FEED = 'podcast_get_related_shows may list another feed of the same show.';

/** What to do about feeds that could not be read: some may answer later, others will not. */
export function unreadFeedsAdvice(feeds: readonly UnreadFeed[]): string {
  const passing = new Set(feeds.filter((feed) => !isLasting(feed)).map(({ feedId }) => feedId));
  if (passing.size === 0) return `Calling again will not change that. ${OTHER_FEED}`;
  return feeds.some(isLasting)
    ? `Call again in a minute for ${Array.from(passing, (feedId) => `feed ${feedId}`).join(', ')}; that will not change the others. ${OTHER_FEED}`
    : `Call again in a minute. If it repeats, ${OTHER_FEED}`;
}

/** The message and data of a `feed_unavailable` error, for a call none of whose feeds was read. */
export function noFeedRead(
  feeds: readonly UnreadFeed[],
): [message: string, data: { recovery: { hint: string }; retryable: boolean }] {
  return [
    `No feed could be read: ${unreadFeedsText(feeds)}.`,
    { recovery: { hint: unreadFeedsAdvice(feeds) }, retryable: !feeds.every(isLasting) },
  ];
}

/** Says which answers rest on an older copy, or nothing when every feed was read just now. */
export function staleNotice(
  copies: readonly (FeedCopy & { feedId: number })[],
): string | undefined {
  const stale = new Map(
    copies
      .filter(({ status }) => status === 'stale')
      .map(({ feedId, readAtMs }) => [feedId, readAtMs]),
  );
  if (stale.size === 0) return;
  const listed = [...stale].map(([feedId, readAtMs]) => `feed ${feedId} at ${isoTime(readAtMs)}`);
  return `${stale.size === 1 ? 'One feed' : `${stale.size} feeds`} could not be read just now, so an earlier copy was used, and anything published since is missing. Last read: ${listed.join(', ')}.`;
}

/** What to tell a caller whose episode was looked for in its feed and not returned. */
export function episodeMissGuidance(feedId: number, miss: EpisodeMiss): string {
  if (miss.status === 'feed_unavailable') {
    const feeds = [{ feedId, ...miss.feed }];
    return `The show’s feed could not be read, which says nothing about the episode: ${unreadFeedsText(feeds)}. ${unreadFeedsAdvice(feeds)}`;
  }
  const { episodesInFeed, feed, hasMorePages, oldestMs } = miss;
  const copy = feed.status === 'stale' ? ` in the copy read at ${isoTime(feed.readAtMs)}` : '';
  if (miss.candidates) {
    if (hasMorePages) {
      return miss.pageStop === 'limit'
        ? `The Apple title could not be confirmed in feed ${feedId}${copy}. Linked pages remain beyond the page or size limit. Check the publisher’s site and use the episode reference from podcast_list_episodes.`
        : `The Apple title could not be confirmed in feed ${feedId}${copy}. Some linked pages were not read. Call again to check for other episodes with the same title.`;
    }
    if (miss.candidates.length > 1) {
      const choices = miss.candidates.map(
        ({ id, publishedMs }) =>
          `${feedId}/${id}${publishedMs === undefined ? '' : ` (${isoTime(publishedMs)})`}`,
      );
      return `The Apple title matches several episodes${copy}. Use the episode reference for the one you meant: ${choices.join(', ')}.`;
    }
    return `The title in the Apple link did not identify an episode in feed ${feedId}${copy}. Feeds do not carry Apple’s episode number. Search by title with podcast_list_episodes using shows ["${feedId}"].`;
  }
  const oldest = oldestMs === undefined ? '' : `, the oldest from ${isoDay(oldestMs)}`;
  if (hasMorePages) {
    if (miss.pageStop === 'limit')
      return `Feed ${feedId} did not list this episode in the ${plural(episodesInFeed, 'episode')} read${copy}${oldest}. Linked pages were not read because the page or size limit was reached. Check the publisher’s feed or website for earlier episodes.`;
    return `Feed ${feedId} did not list this episode in the ${plural(episodesInFeed, 'episode')} read${copy}${oldest}, and linked pages were not read. The episode may be on one of them. Call again to try to read further, or call podcast_list_episodes with shows ["${feedId}"] for the episodes listed so far.`;
  }
  return `Feed ${feedId} does not list this episode${copy}. It holds ${plural(episodesInFeed, 'episode')}${oldest}; publishers drop old episodes and sometimes change their GUIDs. Call podcast_list_episodes with shows ["${feedId}"] for the episodes it lists now.`;
}

// Transcripts

/** The file an answer came from, and those tried before it. */
export const transcriptSchema = z.object({
  published: episodeSchema.shape.published,
  page_url: episodeSchema.shape.page_url,
  format: z.enum(TRANSCRIPT_FORMATS).optional().describe('What the file read turned out to be.'),
  language: z.string().optional().describe('The file’s declared language, else the show’s.'),
  source_url: z.string().optional().describe('The transcript file read, to cite.'),
  failed_formats: z
    .array(
      z
        .object({
          url: z.string().describe('The file.'),
          type: z.string().optional().describe('Its declared media type.'),
          reason: z
            .enum(TRANSCRIPT_FAILURE_REASONS)
            .describe(
              'empty: it holds no text. unreadable: it is not a transcript. unreachable: no connection, nothing sent for 10 seconds, not complete after 25, or the HTTP error in http_status. timed_out: this call’s 30 seconds ran out first. too_large: over 10 MB, 250,000 captions or lines, or 10 seconds of parsing.',
            ),
          http_status: httpStatusSchema,
        })
        .describe('One file.'),
    )
    .optional()
    .describe(
      'Declared transcript files that could not be read, of the five at most that are tried. Absent when none failed.',
    ),
});
type Transcript = z.infer<typeof transcriptSchema>;

export function toTranscript(
  failed: readonly FailedTranscript[],
  source?: TranscriptSource,
): Transcript {
  return {
    ...(source && {
      format: source.format,
      ...(source.language !== undefined && { language: source.language }),
      source_url: source.url,
    }),
    ...(failed.length > 0 && {
      failed_formats: failed.map(({ httpStatus, ...file }) => ({
        ...file,
        ...httpStatusField(httpStatus),
      })),
    }),
  };
}

/** The publisher's episode citation, followed by the file read when there is one. */
export function transcriptSourceLine({
  format,
  language,
  source_url: url,
  published,
  page_url,
}: Transcript): string[] {
  return [
    ...(published === undefined ? [] : [`Published: ${published}`]),
    ...(page_url === undefined ? [] : [markdownLink('Episode page', page_url)]),
    ...(url === undefined
      ? []
      : [
          `${markdownLink('Transcript', url)} | Format: ${format} | Language: ${nameText(language)}`,
        ]),
  ];
}

export function failedFormatsSection({ failed_formats: failed }: Transcript): string[] {
  return failed === undefined
    ? []
    : [
        listSection(
          'Transcript files that could not be read',
          failed.map(({ http_status: httpStatus, reason, type, url }) =>
            [
              markdownLink('File', url),
              `Type: ${nameText(type)}`,
              `Reason: ${statusText(reason, httpStatus)}`,
            ].join(' | '),
          ),
        ),
      ];
}

/** What to do about an episode none of whose transcript files could be read. */
export function unreadTranscriptAdvice(failed: readonly FailedTranscript[]): {
  hint: string;
  retryable: boolean;
} {
  const retryable = failed.some(
    ({ httpStatus, reason }) =>
      reason === 'timed_out' || (reason === 'unreachable' && !isLastingAnswer(httpStatus)),
  );
  const notes =
    'all podcast_get_episodes with include_chapters true for the show notes and chapters.';
  return { hint: retryable ? `Call again in a minute, or c${notes}` : `C${notes}`, retryable };
}

/** What to tell a caller when there is no transcript to open. */
export function noTranscriptGuidance(
  availableLanguages: readonly string[],
  language: string | undefined,
): string {
  if (language === undefined || availableLanguages.length === 0) {
    return 'The feed links no transcript for this episode, so what was said in it cannot be searched or read here. podcast_get_episodes returns its show notes, and its chapters with include_chapters.';
  }
  const choices = availableLanguages.filter(isTranscriptLanguage);
  return choices.length > 0
    ? `No transcript of this episode is in "${language}". It has: ${choices.join(', ')}. Call again with one of those as language, or without language.`
    : 'The feed links a transcript but supplies no usable language tag. Call again without language.';
}

/** Who speaks, when, and where it stands in the transcript. */
export const passageSchema = z
  .object({
    start_s: z.number().optional().describe('Start, in seconds from the beginning.'),
    end_s: z.number().optional().describe('End of the passage, in seconds.'),
    speaker: z
      .string()
      .optional()
      .describe('The publisher’s label, often a number rather than a name.'),
    text: z.string().describe('The whole passage, as transcribed.'),
  })
  .describe('One passage.');

/** A passage as the feed service returns it, under the names {@link passageSchema} has. */
export function toPassage({
  endS,
  speaker,
  startS,
  text,
}: Omit<TranscriptPassage, 'index'>): z.infer<typeof passageSchema> {
  return {
    ...(startS !== undefined && { start_s: startS }),
    ...(endS !== undefined && { end_s: endS }),
    ...(speaker !== undefined && { speaker }),
    text,
  };
}

/** From when to when a passage runs, or nothing when the file gives neither. */
function spanText(startS: number | undefined, endS: number | undefined): string | undefined {
  if (startS === undefined && endS === undefined) return;
  const start = startS === undefined ? 'start not given' : timeText(startS);
  const end = endS === undefined ? 'end not given' : timeText(endS);
  return `${start} to ${end}`;
}

/** What was said, under a line with who said it and these details. */
function speechBlock(
  { speaker, text }: Pick<z.infer<typeof passageSchema>, 'speaker' | 'text'>,
  ...details: readonly string[]
): string {
  const by = speaker === undefined ? 'Speaker not given' : `**${escapeMarkdownInline(speaker)}**`;
  return [[by, ...details].join(' · '), block(text)].join('\n');
}

/** A passage under its speaker, its times and its index. */
export function passageBlock(passage: z.infer<typeof passageSchema> & { index: number }): string {
  const { end_s: endS, index, start_s: startS } = passage;
  return speechBlock(passage, spanText(startS, endS) ?? 'no times', `passage ${index}`);
}

/**
 * A passage with the words a search looked for, under its speaker, the time of those words, its
 * index and its own times.
 */
export function matchBlock(
  match: z.infer<typeof passageSchema> & { passage: number; passage_start_s?: number | undefined },
): string {
  const { end_s: endS, passage, passage_start_s: passageStartS, start_s: startS } = match;
  const span = spanText(passageStartS, endS);
  return span === undefined
    ? speechBlock(match, 'no times', `passage ${passage}`)
    : speechBlock(
        match,
        startS === undefined ? 'match time not given' : `match at ${timeText(startS)}`,
        `passage ${passage}, ${span}`,
      );
}
