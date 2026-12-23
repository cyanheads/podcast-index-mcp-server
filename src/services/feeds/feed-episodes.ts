/**
 * @fileoverview What is asked of a parsed feed: the show's own details, whole episodes by ID,
 * and a list or search of its episodes. Plain synchronous functions, run by the feed worker.
 * @module services/feeds/feed-episodes
 */

import { normalizeLanguage } from '@/services/text/language-names.js';
import {
  collapseWhitespace,
  type FoldedText,
  foldText,
  nameSpellings,
} from '@/services/text/normalize.js';
import { firstTerm, holds, matchesText, type ParsedQuery } from '@/services/text/query-parser.js';
import type { Checkpoint } from '@/services/worker-client.js';
import {
  byPublished,
  CHECKPOINT_EVERY,
  type EpisodeFilter,
  type EpisodeOrder,
  type EpisodeRecord,
  type FeedCounts,
  type FeedDetails,
  type ListedEpisode,
  MATCH_FIELDS,
  type MatchField,
} from './feed-operations.js';
import type { Chapter, Credit, ParsedEpisode, ParsedFeed } from './types.js';

const EXCERPT_CHARS = 240;
/** How much of an excerpt comes before the match. */
const EXCERPT_LEAD_CHARS = 80;
/** An excerpt is cut at a space, unless that would lose more than this: some scripts have few. */
const EXCERPT_WORD_CHARS = 40;

/** A row of one feed, before the service adds whose it is. */
export type FeedRow = Omit<ListedEpisode, 'feedId' | 'showTitle'>;

/** The matches of one feed, in the order asked for. */
export interface FeedList {
  counts: FeedCounts;
  rows: FeedRow[];
  title?: string;
}

/** An episode as its feed has it. `inlineChapters` are those written into the feed itself. */
export type FeedEpisode = Omit<EpisodeRecord, 'chapters' | 'feedId' | 'feedUrl' | 'showTitle'> & {
  inlineChapters?: Chapter[];
};

/** Episodes by ID, with what a miss is explained by. */
export interface FeedEpisodes extends Pick<FeedCounts, 'episodesInFeed' | 'oldestMs'> {
  /** One per ID, in that order. `undefined` when the feed does not list it. */
  episodes: (FeedEpisode | undefined)[];
  language?: string;
  title?: string;
}

/** A list or search of one feed: matches `skip` to `skip + count`. */
export type ListQuestion = EpisodeFilter & { count: number; order: EpisodeOrder; skip: number };

export function detailsOf({
  episodes,
  funding,
  license,
  location,
  medium,
  people,
  trailers,
}: ParsedFeed): FeedDetails {
  const { newestMs } = dateRangeOf(episodes);
  return {
    episodesInFeed: episodes.length,
    funding,
    people,
    trailers,
    ...(license && { license }),
    ...(location && { location }),
    ...(medium && { medium }),
    ...(newestMs !== undefined && { newestMs }),
  };
}

/** Stands for a transcript whose link has no type, so that an empty list always means no transcript. */
const UNDECLARED_TYPE = 'not declared';

const hasChapters = ({ chapters, chaptersUrl }: ParsedEpisode) =>
  chapters !== undefined || chaptersUrl !== undefined;

/** An episode's own credits, else the show's, which then hold for it. */
const creditsOf = (feed: ParsedFeed, { people }: ParsedEpisode): readonly Credit[] =>
  people.length > 0 ? people : feed.people;

/** The first and the last date in a feed. Neither when no episode has one. */
function dateRangeOf(
  episodes: readonly ParsedEpisode[],
): Pick<FeedCounts, 'newestMs' | 'oldestMs'> {
  const range: { newestMs?: number; oldestMs?: number } = {};
  for (const { publishedMs } of episodes) {
    if (publishedMs === undefined) continue;
    range.newestMs = Math.max(range.newestMs ?? publishedMs, publishedMs);
    range.oldestMs = Math.min(range.oldestMs ?? publishedMs, publishedMs);
  }
  return range;
}

export function findEpisodes(feed: ParsedFeed, ids: readonly string[]): FeedEpisodes {
  /** The parser collapses whitespace in an ID and decodes nothing, so neither does this. */
  const wanted = ids.map(collapseWhitespace);
  const found = new Map<string, ParsedEpisode | undefined>(wanted.map((id) => [id, undefined]));
  for (const episode of feed.episodes) {
    if (found.has(episode.id)) found.set(episode.id, episode);
  }
  const { oldestMs } = dateRangeOf(feed.episodes);
  return {
    episodes: wanted.map((id) => {
      const episode = found.get(id);
      return episode && toFeedEpisode(feed, episode);
    }),
    episodesInFeed: feed.episodes.length,
    ...(feed.language && { language: feed.language }),
    ...(oldestMs !== undefined && { oldestMs }),
    ...(feed.title && { title: feed.title }),
  };
}

function toFeedEpisode(feed: ParsedFeed, episode: ParsedEpisode): FeedEpisode {
  const { audio, chapters, chaptersUrl, imageUrl, license, location, notes } = episode;
  const people = [...creditsOf(feed, episode)];
  return {
    ...toSummary(episode),
    people,
    soundbites: episode.soundbites,
    transcripts: episode.transcripts,
    ...(audio && { audio }),
    ...(chapters && { inlineChapters: chapters }),
    ...(chaptersUrl && { chaptersUrl }),
    ...(imageUrl && { imageUrl }),
    ...(license && { license }),
    ...(location && { location }),
    ...(notes && { notes }),
    ...(people.length > 0 && { peopleFrom: episode.people.length > 0 ? 'episode' : 'show' }),
  };
}

function toSummary(episode: ParsedEpisode): FeedRow {
  const {
    durationS,
    explicit,
    id,
    number,
    pageUrl,
    publishedMs,
    season,
    title,
    transcripts,
    type,
  } = episode;
  return {
    hasChapters: hasChapters(episode),
    id,
    transcriptLanguages: [
      ...new Set(
        transcripts.flatMap(({ language }) => (language ? normalizeLanguage(language) : [])),
      ),
    ],
    transcriptTypes: [
      ...new Set(transcripts.map(({ type }) => type?.toLowerCase() ?? UNDECLARED_TYPE)),
    ],
    ...(durationS !== undefined && { durationS }),
    ...(explicit !== undefined && { explicit }),
    ...(number !== undefined && { number }),
    ...(pageUrl && { pageUrl }),
    ...(publishedMs !== undefined && { publishedMs }),
    ...(season !== undefined && { season }),
    ...(title && { title }),
    ...(type && { type }),
  };
}

// Listing and searching episodes

/** Folded text to look for terms in. */
type SearchedText = Pick<FoldedText, 'text'>;

/**
 * An episode's own searchable text. Each name is a field of its own, so no phrase runs from one to
 * the next, and so is each further spelling that {@link spellingsOf} gives a name or a title.
 */
interface EpisodeText {
  names: readonly SearchedText[];
  notes: FoldedText;
  titles: readonly SearchedText[];
}

/** A title or name in every spelling the catalog's index has for one. */
const spellingsOf = (name: string): SearchedText[] =>
  nameSpellings(name).map((spelling) => ({ text: ` ${spelling} ` }));

const namesOf = (people: readonly Credit[]) => people.flatMap(({ name }) => spellingsOf(name));

const textOf = ({ notes = '', people, title = '' }: ParsedEpisode): EpisodeText => ({
  names: namesOf(people),
  notes: foldText(notes),
  titles: spellingsOf(title),
});

/** What the show's credits settle of a query, for every episode that has none of its own. */
interface ShowMatch {
  /** Whether they hold one of its terms. */
  isFound: boolean;
  /** What such an episode's own text has yet to match. Absent when they hold an excluded term. */
  left?: Pick<ParsedQuery, 'excluded' | 'groups'>;
}

/** Matches the show's credits, which is done once for a query and never for each episode. */
function matchShow({ excluded, groups }: ParsedQuery, people: readonly Credit[]): ShowMatch {
  const names = namesOf(people);
  const isHeld = (term: string) => names.some((name) => holds(name, term));
  const left = groups.filter((group) => !group.some(isHeld));
  return {
    isFound: left.length < groups.length,
    ...(!excluded.some(isHeld) && { left: { excluded, groups: left } }),
  };
}

/** Whether an episode matches a query, by its own text and, without credits of its own, the show's. */
function isMatch(query: ParsedQuery, episode: ParsedEpisode, show: ShowMatch): boolean {
  const asked = episode.people.length > 0 ? query : show.left;
  if (!asked) return false;
  const { names, notes, titles } = textOf(episode);
  return matchesText(asked, [...titles, notes, ...names]);
}

export function listEpisodes(
  feed: ParsedFeed,
  { count, order, query, skip, ...filter }: ListQuestion,
  checkpoint: Checkpoint,
): FeedList {
  const { episodes } = feed;
  const isBounded = filter.sinceMs !== undefined || filter.untilMs !== undefined;
  const search = query && { query, show: matchShow(query, feed.people) };

  const matches: ParsedEpisode[] = [];
  let undatedLeftOut = 0;
  for (const [index, episode] of episodes.entries()) {
    if (index % CHECKPOINT_EVERY === 0) checkpoint();
    if (!passesFilter(episode, filter)) continue;
    if (search && !isMatch(search.query, episode, search.show)) continue;
    if (isBounded && episode.publishedMs === undefined) undatedLeftOut++;
    else matches.push(episode);
  }
  matches.sort(byPublished(order));

  return {
    counts: {
      episodesInFeed: episodes.length,
      episodesWithChapters: episodes.filter(hasChapters).length,
      episodesWithTranscript: episodes.filter(({ transcripts }) => transcripts.length > 0).length,
      matches: matches.length,
      undatedLeftOut,
      ...dateRangeOf(episodes),
    },
    rows: matches.slice(skip, skip + count).map((episode, index) => {
      if (index % CHECKPOINT_EVERY === 0) checkpoint();
      return {
        ...toSummary(episode),
        ...(search ? explain(search.query, episode, search.show) : opening(episode)),
      };
    }),
    ...(feed.title && { title: feed.title }),
  };
}

/** Everything but the query. An undated episode is let through, to be counted. */
function passesFilter(
  { publishedMs, season, transcripts, type = 'full' }: ParsedEpisode,
  filter: Omit<EpisodeFilter, 'query'>,
): boolean {
  if (filter.season !== undefined && season !== filter.season) return false;
  if (filter.type !== undefined && type !== filter.type) return false;
  if (filter.hasTranscript !== undefined && transcripts.length > 0 !== filter.hasTranscript) {
    return false;
  }
  if (publishedMs === undefined) return true;
  return (
    publishedMs >= (filter.sinceMs ?? Number.NEGATIVE_INFINITY) &&
    publishedMs <= (filter.untilMs ?? Number.POSITIVE_INFINITY)
  );
}

/** Where in an episode the query was found, and the notes around it. */
function explain(
  { groups }: ParsedQuery,
  episode: ParsedEpisode,
  show: ShowMatch,
): Pick<ListedEpisode, 'excerpt' | 'matchedIn'> {
  const terms = groups.flat();
  const { notes } = episode;
  const text = textOf(episode);
  const isIn = (fields: readonly SearchedText[]) =>
    fields.some((field) => terms.some((term) => holds(field, term)));
  const found = {
    notes: isIn([text.notes]),
    people: episode.people.length > 0 ? isIn(text.names) : show.isFound,
    title: isIn(text.titles),
  } satisfies Record<MatchField, boolean>;
  const matchedIn = MATCH_FIELDS.filter((field) => found[field]);
  return {
    ...(notes && { excerpt: excerptAround(notes, firstTerm(text.notes, terms) ?? 0) }),
    ...(matchedIn.length > 0 && { matchedIn }),
  };
}

const opening = ({ notes }: ParsedEpisode) => (notes ? { excerpt: excerptAround(notes, 0) } : {});

/** The end of a label and the start of the address of a link or an image, as `notesToMarkdown` writes them. */
const ADDRESS_OPENING = '](<';

/**
 * Where the address whose text begins at `from` ends, its `>)` included. `notesToMarkdown` puts a
 * backslash before a `<`, `>` or `\` in one, so a bare `<` means that this is no address, and no
 * character is read for two of them. A loop needs no stack, however long the address is.
 */
function endOfAddress(notes: string, from: number): number | undefined {
  for (let i = from; i < notes.length; i++) {
    const character = notes[i];
    if (character === '\\') i++;
    else if (character === '>') return notes[i + 1] === ')' ? i + 2 : undefined;
    else if (character === '<' || character === '\n') break;
  }
  return undefined;
}

/** The notes less their links' addresses, which would fill an excerpt. One that holds the match stays. */
function withoutAddresses(notes: string, at: number): { at: number; text: string } {
  const kept: string[] = [];
  let keptTo = 0;
  let removedBefore = 0;
  let label = notes.indexOf(ADDRESS_OPENING);
  for (; label !== -1; label = notes.indexOf(ADDRESS_OPENING, label + 1)) {
    const start = label + 1;
    const end = endOfAddress(notes, label + ADDRESS_OPENING.length);
    if (end === undefined || (start <= at && at < end)) continue;
    kept.push(notes.slice(keptTo, start));
    keptTo = end;
    if (end <= at) removedBefore += end - start;
  }
  return { at: at - removedBefore, text: kept.join('') + notes.slice(keptTo) };
}

/** Up to 240 characters of the notes, with the match near their start. */
function excerptAround(notes: string, matchAt: number): string {
  const { at, text } = withoutAddresses(notes, matchAt);
  /** Two are left for the ellipses. */
  const room = EXCERPT_CHARS - 2;
  let from = startOfCharacter(
    text,
    Math.max(0, Math.min(at - EXCERPT_LEAD_CHARS, text.length - room)),
  );
  if (from > 0) {
    const gap = text.slice(from - 1, Math.min(at, from + EXCERPT_WORD_CHARS)).search(/\s/);
    if (gap !== -1) from += gap;
  }
  let to = startOfCharacter(text, Math.min(text.length, from + room));
  if (to < text.length) {
    const lastWord = /\s\S*$/.exec(text.slice(Math.max(at, to - EXCERPT_WORD_CHARS), to + 1));
    if (lastWord) to += 1 - lastWord[0].length;
  }
  const line = collapseWhitespace(text.slice(from, to));
  return `${from > 0 ? '…' : ''}${line}${to < text.length ? '…' : ''}`;
}

/** `index`, or one less when it would fall inside a surrogate pair. */
function startOfCharacter(text: string, index: number): number {
  return /[\u{dc00}-\u{dfff}]/u.test(text.charAt(index)) ? index - 1 : index;
}
