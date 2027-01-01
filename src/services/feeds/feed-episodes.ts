/**
 * @fileoverview What is asked of a parsed feed: the show's own details, whole episodes by ID,
 * and a list or search of its episodes. Plain synchronous functions, run by the feed worker.
 * @module services/feeds/feed-episodes
 */

import { createHash } from 'node:crypto';
import { searchText, searchNames as spellingsOf } from '@/services/text/catalan.js';
import { normalizeLanguage } from '@/services/text/language-names.js';
import { collapseWhitespace, type FoldedText } from '@/services/text/normalize.js';
import {
  expandedTerms,
  firstTerm,
  hasCapitalNotInTitle,
  holds,
  matchesText,
  type ParsedQuery,
  withJoinedTerms,
} from '@/services/text/query-parser.js';
import { isAlternative } from '@/services/text/spellings.js';
import type { Checkpoint } from '@/services/worker-client.js';
import { type AppleTitle, titleMatches } from './apple-title.js';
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
  /** Unique episode IDs on this page (excluding `excludeIds`). Present only for paged feeds. */
  episodeIds?: string[];
  /** Set when an episode title contains capital `NOT` matching `query.asTitle`. */
  hasNotTitle?: true;
  /** A later title may force the literal reading after the deadline to read this page again. */
  literal?: Pick<FeedList, 'counts' | 'rows'>;
  /** Resolved `rel="next"` URL of this page, when present. */
  nextPageUrl?: string;
  /** Total `<item>`/`<entry>` count on this page before deduplication. Present only for paged feeds. */
  rawEpisodeCount?: number;
  rows: FeedRow[];
  /** Page-1 channel language, carried forward for extra pages of a paged feed. */
  showLanguage?: string;
  /** Page-1 channel credits, carried forward for extra pages of a paged feed. */
  showPeople?: Credit[];
  title?: string;
}

/** An episode as its feed has it. `inlineChapters` are those written into the feed itself. */
export type FeedEpisode = Omit<EpisodeRecord, 'chapters' | 'feedId' | 'feedUrl' | 'showTitle'> & {
  inlineChapters?: Chapter[];
};

/** Episodes by ID, with what a miss is explained by. */
export interface FeedEpisodes extends Pick<FeedCounts, 'episodesInFeed' | 'oldestMs'> {
  /** Unique episode IDs on this page (excluding `excludeIds`). Present only for paged feeds. */
  episodeIds?: string[];
  /** One per ID, in that order. `undefined` when the feed does not list it. */
  episodes: (FeedEpisode | undefined)[];
  /** Fallback GUID matches for MD5 queries on paged feeds, promoted only if MD5 misses all read pages. */
  fallbackEpisodes?: (FeedEpisode | undefined)[];
  language?: string;
  /** Resolved `rel="next"` URL of this page, when present. */
  nextPageUrl?: string;
  /** Total `<item>`/`<entry>` count on this page before deduplication. Present only for paged feeds. */
  rawEpisodeCount?: number;
  /** Page-1 channel credits, carried forward for extra pages of a paged feed. */
  showPeople?: Credit[];
  title?: string;
  /** Per requested title, keep one full record only while the match is unique. */
  titles?: Map<number, TitleMatch>;
}

/** A list or search of one feed: matches `skip` to `skip + count`. */
export type ListQuestion = EpisodeFilter & {
  nowMs?: number;
  /** Apply skip in the worker only if the feed fits on a single page. */
  mergePages?: boolean;
  count: number;
  /** Episode IDs already seen on earlier pages of this feed. */
  excludeIds?: readonly string[];
  order: EpisodeOrder;
  /** The catalog show's language, or on extra pages page 1's effective language. */
  showLanguage?: string;
  /** Present on extra pages: page 1's channel credits, overriding this page's channel metadata. */
  showPeople?: readonly Credit[];
  skip: number;
};

/** One page's strongest matches for an Apple episode link. */
export interface TitleMatch {
  candidates: Pick<FeedEpisode, 'id' | 'publishedMs'>[];
  episode?: FeedEpisode;
  exact: boolean;
}

/** One episode lookup target: GUID, share digest or the title from an Apple link. */
export type EpisodeQuery =
  string | { fallbackId?: string; md5: string } | { appleTitle: AppleTitle };

export interface EpisodesQuestion {
  /** Episode IDs already seen on earlier pages of this feed. */
  excludeIds?: readonly string[];
  ids: readonly EpisodeQuery[];
  /** Present on extra pages: page 1's channel credits, overriding this page's channel metadata. */
  showPeople?: readonly Credit[];
}

export function detailsOf(
  {
    aiContent,
    description,
    episodes,
    funding,
    license,
    location,
    medium,
    newFeedUrl,
    nextPageUrl,
    people,
    showType,
    trailers,
  }: ParsedFeed,
  nowMs?: number,
): FeedDetails {
  const { newestMs, newestToDateMs } = dateRangeOf(episodes, nowMs);
  return {
    episodesInFeed: episodes.length,
    funding,
    people,
    trailers,
    ...(aiContent !== undefined && { aiContent }),
    ...(description && { description }),
    ...(showType && { showType }),
    ...(nextPageUrl && { hasMorePages: true }),
    ...(license && { license }),
    ...(location && { location }),
    ...(medium && { medium }),
    ...(newFeedUrl && { newFeedUrl }),
    ...(newestToDateMs !== undefined && { newestToDateMs }),
    ...(newestMs !== undefined && { newestMs }),
  };
}

/** Stands for a transcript whose link has no type, so that an empty list always means no transcript. */
const UNDECLARED_TYPE = 'not declared';

const hasChapters = ({ chapters, chaptersUrl }: ParsedEpisode) =>
  chapters !== undefined || chaptersUrl !== undefined;

/** An episode's own credits, else the show's, which then hold for it. */
const creditsOf = (showPeople: readonly Credit[], { people }: ParsedEpisode): readonly Credit[] =>
  people.length > 0 ? people : showPeople;

/** The first and the last date in a feed. Neither when no episode has one. */
function dateRangeOf(
  episodes: readonly ParsedEpisode[],
  nowMs?: number,
): Pick<FeedCounts, 'newestMs' | 'oldestMs' | 'newestToDateMs'> {
  const range: Pick<FeedCounts, 'newestMs' | 'oldestMs' | 'newestToDateMs'> = {};
  let elapsed: number | undefined;
  for (const { publishedMs } of episodes) {
    if (publishedMs === undefined) continue;
    range.newestMs = Math.max(range.newestMs ?? publishedMs, publishedMs);
    range.oldestMs = Math.min(range.oldestMs ?? publishedMs, publishedMs);
    if (nowMs !== undefined && publishedMs <= nowMs)
      elapsed = Math.max(elapsed ?? publishedMs, publishedMs);
  }
  if (
    nowMs !== undefined &&
    range.newestMs !== undefined &&
    range.newestMs > nowMs &&
    elapsed !== undefined
  )
    range.newestToDateMs = elapsed;
  return range;
}

export function findEpisodes(
  feed: ParsedFeed,
  ids: readonly EpisodeQuery[],
  { excludeIds, showPeople }: Pick<EpisodesQuestion, 'excludeIds' | 'showPeople'> = {},
): FeedEpisodes {
  const isContinuation = showPeople !== undefined;
  const excluded = excludeIds && excludeIds.length > 0 ? new Set(excludeIds) : undefined;
  const episodes = excluded ? feed.episodes.filter(({ id }) => !excluded.has(id)) : feed.episodes;
  const effectivePeople = showPeople ?? feed.people;
  /** The parser collapses whitespace in an ID and decodes nothing, so neither does this. */
  const wanted = ids.map((query) =>
    typeof query === 'string'
      ? { id: collapseWhitespace(query) }
      : 'appleTitle' in query
        ? query
        : {
            ...(query.fallbackId !== undefined && {
              fallbackId: collapseWhitespace(query.fallbackId),
            }),
            md5: query.md5.toLowerCase(),
          },
  );
  const exactFound = new Map<string, ParsedEpisode | undefined>();
  const md5Found = new Map<string, ParsedEpisode | undefined>();
  for (const target of wanted) {
    if ('id' in target) exactFound.set(target.id, undefined);
    else if ('md5' in target) {
      md5Found.set(target.md5, undefined);
      if (target.fallbackId !== undefined) exactFound.set(target.fallbackId, undefined);
    }
  }
  if (exactFound.size || md5Found.size) {
    for (const episode of episodes) {
      if (exactFound.has(episode.id)) exactFound.set(episode.id, episode);
      if (!md5Found.size) continue;
      const digest = createHash('md5').update(episode.id).digest('hex');
      if (md5Found.has(digest) && md5Found.get(digest) === undefined) {
        md5Found.set(digest, episode);
      }
    }
  }
  const matches = titleMatches(
    episodes,
    wanted.flatMap((target) => ('appleTitle' in target ? [target.appleTitle] : [])),
  );
  const titles = new Map<number, TitleMatch>();
  for (const [index, target] of wanted.entries()) {
    if (!('appleTitle' in target)) continue;
    const found = matches.get(target.appleTitle);
    if (!found) continue;
    const { items, exact } = found;
    const first = items[0];
    titles.set(index, {
      exact,
      candidates: items.map(({ id, publishedMs }) => ({
        id,
        ...(publishedMs !== undefined && { publishedMs }),
      })),
      ...(first && items.length === 1 && { episode: toFeedEpisode(effectivePeople, first) }),
    });
  }
  const { oldestMs } = dateRangeOf(episodes);
  const isPaged = feed.nextPageUrl !== undefined || isContinuation;
  let fallbackEpisodes: FeedEpisodes['fallbackEpisodes'];
  function lookup(target: (typeof wanted)[number], index: number): FeedEpisode | undefined {
    if ('appleTitle' in target) return;
    const found = 'id' in target ? exactFound.get(target.id) : md5Found.get(target.md5);
    if (found) return toFeedEpisode(effectivePeople, found);
    if (!('md5' in target) || target.fallbackId === undefined) return;
    const fallback = exactFound.get(target.fallbackId);
    if (!fallback) return;
    const episode = toFeedEpisode(effectivePeople, fallback);
    if (!isPaged) return episode;
    // A later page can still supply the preferred digest match.
    fallbackEpisodes ??= Array<FeedEpisode | undefined>(wanted.length).fill(undefined);
    fallbackEpisodes[index] = episode;
    return;
  }
  const results = wanted.map(lookup);
  return {
    ...(titles.size && { titles }),
    episodes: results,
    ...(fallbackEpisodes && { fallbackEpisodes }),
    episodesInFeed: episodes.length,
    ...(feed.language && { language: feed.language }),
    ...(oldestMs !== undefined && { oldestMs }),
    ...(feed.title && { title: feed.title }),
    ...(isPaged && {
      episodeIds: episodes.map(({ id }) => id),
      rawEpisodeCount: feed.episodes.length,
      ...(feed.nextPageUrl && { nextPageUrl: feed.nextPageUrl }),
      ...(!isContinuation && { showPeople: feed.people }),
    }),
  };
}

function toFeedEpisode(showPeople: readonly Credit[], episode: ParsedEpisode): FeedEpisode {
  const { audio, chapters, chaptersUrl, imageUrl, license, location, notes } = episode;
  const people = [...creditsOf(showPeople, episode)];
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
    aiContent,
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
    ...(aiContent !== undefined && { aiContent }),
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

const namesOf = (people: readonly Credit[], language?: string) =>
  people.flatMap(({ name }) => spellingsOf(name, language));

const textOf = (
  { notes = '', people, title = '' }: ParsedEpisode,
  language?: string,
): EpisodeText => ({
  names: namesOf(people, language),
  notes: searchText(notes),
  titles: spellingsOf(title, language),
});

/** What the show's credits settle of a query, for every episode that has none of its own. */
interface ShowMatch {
  alternateName: boolean;
  /** Whether they hold one of its terms. */
  isFound: boolean;
  /** What such an episode's own text has yet to match. Absent when they hold an excluded term. */
  left?: Pick<ParsedQuery, 'excluded' | 'groups'>;
}

/** Matches the show's credits, which is done once for a query and never for each episode. */
function matchShow(
  { excluded, groups }: ParsedQuery,
  people: readonly Credit[],
  language?: string,
): ShowMatch {
  const names = namesOf(people, language);
  const isHeld = (term: string) => names.some((name) => holds(name, term));
  const left = groups.filter((group) => !group.some(isHeld));
  return {
    alternateName: groups.some((group) =>
      group.some((term) => isAlternative(term) && isHeld(term)),
    ),
    isFound: left.length < groups.length,
    ...(!excluded.some(isHeld) && { left: { excluded, groups: left } }),
  };
}

/** Whether an episode matches a query, by its own text and, without credits of its own, the show's. */
function isMatch(
  query: ParsedQuery,
  episode: ParsedEpisode,
  show: ShowMatch,
  language?: string,
): boolean {
  const asked = episode.people.length > 0 ? query : show.left;
  if (!asked) return false;
  const { names, notes, titles } = textOf(episode, language);
  return matchesText(asked, [...titles, notes, ...names]);
}

function hasMatchingNotEpisodeTitle(
  episodes: readonly ParsedEpisode[],
  asTitle: ParsedQuery,
  notTargets: readonly string[],
  language: string | undefined,
  checkpoint: Checkpoint,
): boolean {
  for (const [index, { title }] of episodes.entries()) {
    if (index % CHECKPOINT_EVERY === 0) checkpoint();
    if (!title) continue;
    if (!hasCapitalNotInTitle(title, notTargets, language)) continue;
    if (matchesText(asTitle, spellingsOf(title, language))) return true;
  }
  return false;
}

export function listEpisodes(
  feed: ParsedFeed,
  {
    count,
    excludeIds,
    order,
    query,
    showLanguage,
    showPeople,
    skip,
    mergePages,
    nowMs,
    ...filter
  }: ListQuestion,
  checkpoint: Checkpoint,
): FeedList {
  const isContinuation = showPeople !== undefined;
  const excluded = excludeIds && excludeIds.length > 0 ? new Set(excludeIds) : undefined;
  const episodes = excluded ? feed.episodes.filter(({ id }) => !excluded.has(id)) : feed.episodes;
  const effectivePeople = showPeople ?? feed.people;
  const isBounded = filter.sinceMs !== undefined || filter.untilMs !== undefined;
  const effectiveLanguage = isContinuation ? showLanguage : (feed.language ?? showLanguage);
  const language = (effectiveLanguage && normalizeLanguage(effectiveLanguage)) || undefined;
  const hasNotTitle =
    query?.asTitle !== undefined &&
    query.notTargets !== undefined &&
    hasMatchingNotEpisodeTitle(episodes, query.asTitle, query.notTargets, language, checkpoint);
  const isPaged = feed.nextPageUrl !== undefined || isContinuation;
  const start = mergePages && isPaged ? 0 : skip;
  const common = {
    episodesInFeed: episodes.length,
    episodesWithChapters: 0,
    episodesWithNumber: 0,
    episodesWithTranscript: 0,
    ...dateRangeOf(episodes, nowMs),
  };
  for (const episode of episodes) {
    if (hasChapters(episode)) common.episodesWithChapters++;
    if (episode.number !== undefined) common.episodesWithNumber++;
    if (episode.transcripts.length > 0) common.episodesWithTranscript++;
  }
  function select(activeQuery?: ParsedQuery): Pick<FeedList, 'counts' | 'rows'> {
    const expanded = activeQuery && expandedTerms(withJoinedTerms(activeQuery));
    const search = expanded && {
      query: expanded,
      show: matchShow(expanded, effectivePeople, language),
    };

    const matches: ParsedEpisode[] = [];
    let undatedLeftOut = 0;
    for (const [index, episode] of episodes.entries()) {
      if (index % CHECKPOINT_EVERY === 0) checkpoint();
      if (!passesFilter(episode, filter)) continue;
      if (search && !isMatch(search.query, episode, search.show, language)) continue;
      if (isBounded && episode.publishedMs === undefined) undatedLeftOut++;
      else matches.push(episode);
    }
    matches.sort(byPublished(order));

    return {
      counts: {
        ...common,
        matches: matches.length,
        undatedLeftOut,
      },
      rows: matches.slice(start, skip + count).map((episode, index) => {
        if (index % CHECKPOINT_EVERY === 0) checkpoint();
        return {
          ...toSummary(episode),
          ...(search ? explain(search.query, episode, search.show, language) : opening(episode)),
        };
      }),
    };
  }
  return {
    ...select(hasNotTitle ? query.asTitle : query),
    ...(hasNotTitle && { hasNotTitle: true }),
    ...(!hasNotTitle && query?.asTitle && { literal: select(query.asTitle) }),
    ...(feed.title && { title: feed.title }),
    ...(isPaged && {
      episodeIds: episodes.map(({ id }) => id),
      rawEpisodeCount: feed.episodes.length,
      ...(feed.nextPageUrl && { nextPageUrl: feed.nextPageUrl }),
      ...(!isContinuation && {
        showPeople: feed.people,
        ...(feed.language && { showLanguage: feed.language }),
      }),
    }),
  };
}

/** Everything but the query. An undated episode is let through, to be counted. */
function passesFilter(
  { number, publishedMs, season, transcripts, type = 'full' }: ParsedEpisode,
  filter: Omit<EpisodeFilter, 'query'>,
): boolean {
  if (filter.number !== undefined && number !== filter.number) return false;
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
  language?: string,
): Pick<ListedEpisode, 'alternateName' | 'excerpt' | 'matchedIn' | 'peopleFrom'> {
  const terms = groups.flat();
  const { notes } = episode;
  const text = textOf(episode, language);
  const isIn = (fields: readonly SearchedText[]) =>
    fields.some((field) => terms.some((term) => holds(field, term)));
  const found = {
    notes: isIn([text.notes]),
    people: episode.people.length > 0 ? isIn(text.names) : show.isFound,
    title: isIn(text.titles),
  } satisfies Record<MatchField, boolean>;
  const matchedIn = MATCH_FIELDS.filter((field) => found[field]);
  const alternateName =
    (episode.people.length === 0 && show.alternateName) ||
    terms.some(
      (term) =>
        isAlternative(term) && [...text.titles, ...text.names].some((field) => holds(field, term)),
    );
  return {
    ...(alternateName && { alternateName: true as const }),
    ...(notes && { excerpt: excerptAround(notes, firstTerm(text.notes, terms) ?? 0) }),
    ...(matchedIn.length > 0 && { matchedIn }),
    ...(found.people && { peopleFrom: episode.people.length > 0 ? 'episode' : 'show' }),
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
