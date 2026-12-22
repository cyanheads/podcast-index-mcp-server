/**
 * @fileoverview The parsed feeds and transcripts this server holds in memory, and every
 * question asked of them. A plain synchronous class, run by the feed worker and tested
 * directly. A body arrives together with the questions waiting on it, so an answer never
 * depends on the file still being cached a moment later.
 * @module services/feeds/feed-index
 */

import { normalizeLanguage } from '@/services/catalog/schema.js';
import {
  collapseWhitespace,
  displayTerm,
  type FoldedText,
  foldKey,
  foldText,
  joinApostrophes,
} from '@/services/text/normalize.js';
import { findTerm, matchesText, type ParsedQuery } from '@/services/text/query-parser.js';
import { parseChapters } from './chapters.js';
import { decodeBody } from './decode.js';
import {
  byPublished,
  type EpisodeFilter,
  type EpisodeOrder,
  type EpisodeRecord,
  type FeedCounts,
  type FeedDetails,
  type ListedEpisode,
  type MatchField,
  type PassageMatch,
  type PassageRange,
  type PassageSearch,
  type TranscriptPage,
} from './feed-operations.js';
import { parseFeed } from './feed-parser.js';
import { parseTranscript } from './transcript-parser.js';
import type {
  Chapter,
  Credit,
  FeedFailureReason,
  ParsedEpisode,
  ParsedFeed,
  Passage,
  PassageCue,
  TranscriptFailureReason,
  TranscriptFormat,
} from './types.js';

const MB = 1_000_000;

/**
 * What an episode, and a smaller object such as a cue, a chapter or a credit, take beside their
 * text: 280 to 340 and 30 to 160 bytes, measured on both runtimes.
 */
const EPISODE_BYTES = 300;
const OBJECT_BYTES = 100;

const EXCERPT_CHARS = 240;
/** How much of an excerpt comes before the match. */
const EXCERPT_LEAD_CHARS = 80;
/** An excerpt is cut at a space, unless that would lose more than this: some scripts have few. */
const EXCERPT_WORD_CHARS = 40;

/** How many records are looked at between two checks that the caller is still there. */
const CHECKPOINT_EVERY = 256;

export type FileKind = 'chapters' | 'feed' | 'transcript';

/** A file a publisher put online, at an address found in the catalog or in a feed. */
export interface PublisherFile {
  /** The `type` its link declares, which settles what a transcript leaves open. */
  declaredType?: string;
  kind: FileKind;
  url: string;
}

/** What tells two files apart, for the cache and for reads that several calls share. */
export function fileKey({ declaredType = '', kind, url }: PublisherFile): string {
  return `${kind}\n${declaredType}\n${url}`;
}

/** What the server sent to recognize this version of a file by. */
export interface Validators {
  etag?: string;
  lastModified?: string;
}

export type FileFailureReason = FeedFailureReason | TranscriptFailureReason;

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

/** What can be asked of a file. Each operation belongs to one kind. */
export interface FileOperations {
  /** Of a chapters file. */
  chapters: { request: object; result: Chapter[] };
  /** Of a feed. */
  details: { request: object; result: FeedDetails };
  /** Of a feed. */
  episodes: { request: { ids: readonly string[] }; result: FeedEpisodes };
  /** Of a feed: matches `skip` to `skip + count`. */
  list: {
    request: EpisodeFilter & { count: number; order: EpisodeOrder; skip: number };
    result: FeedList;
  };
  /** Of a transcript. */
  passages: { request: PassageRange; result: TranscriptPage & { format: TranscriptFormat } };
  /** Of a transcript. */
  search: {
    request: { count: number; query: ParsedQuery };
    result: PassageSearch & { format: TranscriptFormat };
  };
}

export type FileOperation = keyof FileOperations;
export type FileAnswer = FileOperations[FileOperation]['result'];
export type FileQuestion = {
  [Operation in FileOperation]: { operation: Operation } & FileOperations[Operation]['request'];
}[FileOperation];

/** An answer from a cached copy, or what is known of a copy too old to answer from. */
export type CachedAnswer =
  | { answer: FileAnswer; hit: true; readAtMs: number }
  | { hit: false; readAtMs?: number; validators?: Validators };

/** A file that has just arrived, with the questions waiting on it. */
export interface LoadRequest {
  body: ArrayBuffer;
  contentType?: string;
  file: PublisherFile;
  questions: readonly FileQuestion[];
  readAtMs: number;
  validators: Validators;
}

export type LoadResult =
  | { answers: FileAnswer[]; ok: true }
  | {
      /** Set when the parser broke, which is this server's fault. It quotes nothing from the file. */
      fault?: string;
      ok: false;
      reason: FileFailureReason;
    };

/** A cached copy the publisher says is still current. */
export interface RenewRequest extends Pick<LoadRequest, 'file' | 'questions' | 'readAtMs'> {
  /** Only what the publisher sent again. */
  validators: Validators;
}

type Content =
  | { chapters: Chapter[]; kind: 'chapters' }
  | { feed: ParsedFeed; kind: 'feed' }
  | { format: TranscriptFormat; kind: 'transcript'; passages: Passage[] };

interface Entry {
  content: Content;
  readAtMs: number;
  sizeBytes: number;
  validators: Validators;
}

/** Throws once nobody waits for the answer. */
type Checkpoint = () => void;

export interface FeedIndexOptions {
  /** How much the parsed feeds may take. */
  feedCacheBytes?: number;
  /** How much the transcripts and chapters may take together. */
  fileCacheBytes?: number;
}

export class FeedIndex {
  readonly #caches: Readonly<Record<FileKind, EntryCache>>;

  constructor({ feedCacheBytes = 128 * MB, fileCacheBytes = 32 * MB }: FeedIndexOptions = {}) {
    const files = new EntryCache(fileCacheBytes);
    this.#caches = { chapters: files, feed: new EntryCache(feedCacheBytes), transcript: files };
  }

  /** Answers from a copy read at or after `sinceMs`. */
  ask(
    file: PublisherFile,
    question: FileQuestion,
    sinceMs: number,
    checkpoint: Checkpoint,
  ): CachedAnswer {
    const entry = this.#caches[file.kind].get(fileKey(file));
    if (!entry) return { hit: false };
    const { content, readAtMs, validators } = entry;
    if (readAtMs < sinceMs) return { hit: false, readAtMs, validators };
    return { answer: answer(content, question, checkpoint), hit: true, readAtMs };
  }

  /** Parses a body, keeps the result if it is one, and answers the questions waiting on it. */
  load(request: LoadRequest, checkpoint: Checkpoint): LoadResult {
    const { file, questions, readAtMs, validators } = request;
    const parsed = parse(request);
    if (!parsed.ok) return parsed;
    const { content, sizeBytes } = parsed;
    this.#caches[file.kind].set(fileKey(file), { content, readAtMs, sizeBytes, validators });
    return answerAll(content, questions, checkpoint);
  }

  /** Marks a cached copy as read just now. `undefined` when it has been dropped meanwhile. */
  renew(
    { file, questions, readAtMs, validators }: RenewRequest,
    checkpoint: Checkpoint,
  ): LoadResult | undefined {
    const entry = this.#caches[file.kind].get(fileKey(file));
    if (!entry) return;
    entry.readAtMs = readAtMs;
    entry.validators = { ...entry.validators, ...validators };
    return answerAll(entry.content, questions, checkpoint);
  }
}

/** Entries up to a total size. The least recently used go first. */
class EntryCache {
  readonly #entries = new Map<string, Entry>();
  readonly #maxBytes: number;
  #sizeBytes = 0;

  constructor(maxBytes: number) {
    this.#maxBytes = maxBytes;
  }

  get(key: string): Entry | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return;
    /** A map keeps the order of insertion, so this makes it the last to go. */
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry;
  }

  set(key: string, entry: Entry): void {
    this.#delete(key);
    /** One that would push everything else out and still not fit. */
    if (entry.sizeBytes > this.#maxBytes) return;
    /** A copy, since the parser's strings are slices, and one slice keeps its whole document alive. */
    this.#entries.set(key, { ...entry, content: structuredClone(entry.content) });
    this.#sizeBytes += entry.sizeBytes;
    for (const oldest of this.#entries.keys()) {
      if (this.#sizeBytes <= this.#maxBytes) break;
      this.#delete(oldest);
    }
  }

  #delete(key: string): void {
    this.#sizeBytes -= this.#entries.get(key)?.sizeBytes ?? 0;
    this.#entries.delete(key);
  }
}

// Bodies to content

type Parsed =
  { content: Content; ok: true; sizeBytes: number } | Extract<LoadResult, { ok: false }>;

/** What a file is called when its parser breaks on it. */
const BROKEN = {
  chapters: 'unreadable',
  feed: 'not_a_feed',
  transcript: 'unreadable',
} as const satisfies Record<FileKind, FileFailureReason>;

function parse({ body, contentType, file }: LoadRequest): Parsed {
  try {
    const text = decodeBody(new Uint8Array(body), contentType);
    switch (file.kind) {
      case 'chapters': {
        const result = parseChapters(text);
        if (!result.ok) return { ok: false, reason: 'unreadable' };
        const { chapters } = result;
        return {
          content: { chapters, kind: 'chapters' },
          ok: true,
          sizeBytes: textBytes(text) + chapters.length * OBJECT_BYTES,
        };
      }
      case 'feed': {
        const result = parseFeed(text);
        if (!result.ok) return result;
        const { feed } = result;
        return { content: { feed, kind: 'feed' }, ok: true, sizeBytes: feedBytes(text, feed) };
      }
      case 'transcript': {
        const result = parseTranscript(text, file.declaredType);
        if (!result.ok) return result;
        const { format, passages } = result;
        const cues = passages.reduce((sum, passage) => sum + passage.cues.length, 0);
        return {
          content: { format, kind: 'transcript', passages },
          ok: true,
          sizeBytes: textBytes(text) + cues * OBJECT_BYTES,
        };
      }
    }
  } catch (error) {
    /** One strange document must cost its own file only, and be seen for the bug it is. */
    return { fault: describeFault(error), ok: false, reason: BROKEN[file.kind] };
  }
}

/** An error's name, code and place. Its message is left out, since it can quote the file. */
export function describeFault(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const { message, stack = '' } = error;
  /** The stack opens with the message, and a line of that can look like a frame. */
  const messageAt = stack.indexOf(message);
  const frames = (messageAt < 0 ? '' : stack.slice(messageAt + message.length))
    .split('\n')
    .filter((line) => /^\s*at .+:\d+:\d+\)?$/.test(line));
  const name = 'code' in error ? `${error.name} (${error.code})` : error.name;
  return [name, ...frames.slice(0, 5).map((frame) => frame.trim())].join(' ');
}

/** What a document's text takes at most: one byte per character only while all are Latin-1. */
function textBytes(text: string): number {
  return text.length * (/[\u{100}-\u{10ffff}]/u.test(text) ? 2 : 1);
}

function feedBytes(text: string, { episodes }: ParsedFeed): number {
  let objects = 0;
  for (const { chapters, people, soundbites, transcripts } of episodes) {
    objects += (chapters?.length ?? 0) + people.length + soundbites.length + transcripts.length;
  }
  return textBytes(text) + episodes.length * EPISODE_BYTES + objects * OBJECT_BYTES;
}

// Questions

function answerAll(
  content: Content,
  questions: readonly FileQuestion[],
  checkpoint: Checkpoint,
): LoadResult {
  return { answers: questions.map((question) => answer(content, question, checkpoint)), ok: true };
}

function answer(content: Content, question: FileQuestion, checkpoint: Checkpoint): FileAnswer {
  checkpoint();
  switch (question.operation) {
    case 'chapters':
      if (content.kind === 'chapters') return content.chapters;
      break;
    case 'details':
      if (content.kind === 'feed') return detailsOf(content.feed);
      break;
    case 'episodes':
      if (content.kind === 'feed') return findEpisodes(content.feed, question.ids);
      break;
    case 'list':
      if (content.kind === 'feed') return listEpisodes(content.feed, question, checkpoint);
      break;
    case 'passages':
      if (content.kind === 'transcript') {
        return { format: content.format, ...readPassages(content.passages, question) };
      }
      break;
    case 'search':
      if (content.kind === 'transcript') {
        return {
          format: content.format,
          ...searchPassages(content.passages, question.query, question.count, checkpoint),
        };
      }
      break;
  }
  throw new Error(`A ${content.kind} file cannot answer "${question.operation}".`);
}

function detailsOf({
  episodes,
  funding,
  license,
  location,
  medium,
  people,
  trailers,
}: ParsedFeed): FeedDetails {
  return {
    episodesInFeed: episodes.length,
    funding,
    people,
    trailers,
    ...(license && { license }),
    ...(location && { location }),
    ...(medium && { medium }),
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

function findEpisodes(feed: ParsedFeed, ids: readonly string[]): FeedEpisodes {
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

/**
 * An episode's searchable text. Each name is a field of its own, so no phrase runs from one to
 * the next, and so is the second spelling that {@link spellingsOf} gives a name or a title.
 */
interface EpisodeText {
  names: readonly FoldedText[];
  notes: FoldedText;
  titles: readonly FoldedText[];
}

/** A title or name as written and, as the catalog's index has it too, without its apostrophes. */
function spellingsOf(name: string): FoldedText[] {
  const joined = joinApostrophes(name);
  return joined === name ? [foldText(name)] : [foldText(name), foldText(joined)];
}

function listEpisodes(
  feed: ParsedFeed,
  { count, order, query, skip, ...filter }: FileOperations['list']['request'],
  checkpoint: Checkpoint,
): FeedList {
  const { episodes } = feed;
  const isBounded = filter.sinceMs !== undefined || filter.untilMs !== undefined;
  const showNames = query ? feed.people.flatMap(({ name }) => spellingsOf(name)) : [];
  const textOf = ({ notes = '', people, title = '' }: ParsedEpisode): EpisodeText => ({
    names: people.length > 0 ? people.flatMap(({ name }) => spellingsOf(name)) : showNames,
    notes: foldText(notes),
    titles: spellingsOf(title),
  });

  const matches: ParsedEpisode[] = [];
  let undatedLeftOut = 0;
  for (const [index, episode] of episodes.entries()) {
    if (index % CHECKPOINT_EVERY === 0) checkpoint();
    if (!passesFilter(episode, filter)) continue;
    if (query) {
      const text = textOf(episode);
      if (!matchesText(query, [...text.titles, text.notes, ...text.names])) continue;
    }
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
        ...(query ? explain(query, episode, textOf(episode)) : opening(episode)),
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

const holds = (field: FoldedText, term: string) =>
  matchesText({ excluded: [], groups: [[term]] }, [field]);

/** Where in an episode the query was found, and the notes around it. */
function explain(
  { groups }: ParsedQuery,
  { notes }: ParsedEpisode,
  text: EpisodeText,
): Pick<ListedEpisode, 'excerpt' | 'matchedIn'> {
  const terms = groups.flat();
  const fields = { notes: [text.notes], people: text.names, title: text.titles };
  const matchedIn = (['title', 'people', 'notes'] as const satisfies MatchField[]).filter((name) =>
    fields[name].some((field) => terms.some((term) => holds(field, term))),
  );
  return {
    ...(notes && { excerpt: excerptAround(notes, firstTerm(text.notes, terms) ?? 0) }),
    ...(matchedIn.length > 0 && { matchedIn }),
  };
}

const opening = ({ notes }: ParsedEpisode) => (notes ? { excerpt: excerptAround(notes, 0) } : {});

/** Where the earliest of these terms begins in the original text. */
function firstTerm(field: FoldedText, terms: readonly string[]): number | undefined {
  const offsets = terms
    .filter((term) => holds(field, term))
    .map((term) => findTerm(field, term) ?? 0);
  return offsets.length > 0 ? Math.min(...offsets) : undefined;
}

/** The address of a link or an image, as `notesToMarkdown` writes it after the label. */
const LINK_ADDRESS = /(?<=\])\(<[^>\n]*>\)/g;

/** The notes less their links' addresses, which would fill an excerpt. One that holds the match stays. */
function withoutAddresses(notes: string, at: number): { at: number; text: string } {
  let removedBefore = 0;
  const text = notes.replace(LINK_ADDRESS, (address: string, start: number) => {
    const end = start + address.length;
    if (start <= at && at < end) return address;
    if (end <= at) removedBefore += address.length;
    return '';
  });
  return { at: at - removedBefore, text };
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

// Transcripts

function readPassages(
  passages: readonly Passage[],
  { fromS, limit, offset }: PassageRange,
): TranscriptPage {
  const start = offset > 0 || fromS === undefined ? offset : passageAt(passages, fromS);
  const end = start + limit;
  return {
    isTimed: passages.some(({ startS }) => startS !== undefined),
    passages: passages.slice(start, end).map(({ endS, speaker, startS, text }, index) => ({
      index: start + index,
      text,
      ...(endS !== undefined && { endS }),
      ...(speaker && { speaker }),
      ...(startS !== undefined && { startS }),
    })),
    totalPassages: passages.length,
    ...(end < passages.length && { nextOffset: end }),
  };
}

/**
 * The passage a moment falls in: the last to start by then, before one that starts later. In
 * a file joined from several, whose clock starts over, that is the first such passage.
 */
function passageAt(passages: readonly Passage[], second: number): number {
  let current = 0;
  for (const [index, { startS }] of passages.entries()) {
    if (startS === undefined) continue;
    const { endS = 0, startS: currentS = 0 } = passages[current] ?? {};
    const isPast = startS > second && currentS <= second;
    const startsOver = startS < currentS && currentS <= second && second < endS;
    if (isPast || startsOver) return current;
    if (startS <= second) current = index;
  }
  return current;
}

function searchPassages(
  passages: readonly Passage[],
  query: ParsedQuery,
  count: number,
  checkpoint: Checkpoint,
): PassageSearch {
  const terms = [...new Set(query.groups.flat())];
  /** Terms of several tokens, which can begin in one passage and end in the next. */
  const phrases = terms.filter((term) => term.includes(' '));
  const folded = passages.map(({ text }) => foldText(text));

  /** This passage and the next as one text, when one speaker says both and one of these terms runs across them. */
  const joined = (index: number, running: readonly string[]): FoldedText | undefined => {
    const [here, next] = [folded[index], folded[index + 1]];
    if (running.length === 0 || !here || !next) return;
    if ((passages[index]?.speaker || '') !== (passages[index + 1]?.speaker || '')) return;
    const text: FoldedText = { offsets: [], text: here.text + next.text.slice(1) };
    const crosses = (term: string) => holds(text, term) && !holds(here, term) && !holds(next, term);
    return running.some(crosses) ? text : undefined;
  };

  const matches: PassageMatch[] = [];
  let nextPassage: number | undefined;
  let totalMatches = 0;
  for (const [index, passage] of passages.entries()) {
    if (index % CHECKPOINT_EVERY === 0) checkpoint();
    const isWhole = matchesText(query, [folded[index] as FoldedText]);
    const across = isWhole ? undefined : joined(index, phrases);
    if (!isWhole && !(across && matchesText(query, [across]))) continue;
    totalMatches++;
    if (matches.length < count) {
      matches.push(
        toMatch(across ? joinPassages(passage, passages[index + 1]) : passage, index, terms),
      );
    } else nextPassage ??= index;
  }

  const passagesWith = (term: string) => {
    checkpoint();
    const running = term.includes(' ') ? [term] : [];
    return folded.filter((field, index) => holds(field, term) || joined(index, running)).length;
  };
  const noMatch = totalMatches > 0 ? [] : countTerms(terms, passagesWith);
  return {
    matches,
    totalMatches,
    totalPassages: passages.length,
    ...(nextPassage !== undefined && { nextPassage }),
    ...(noMatch.length > 0 && { noMatch }),
  };
}

/** Each term with the passages that hold it, a phrase that none holds followed by its words. */
function countTerms(
  terms: readonly string[],
  passagesWith: (term: string) => number,
): NonNullable<PassageSearch['noMatch']> {
  const counts = new Map<string, number>();
  const count = (term: string): number => {
    const passages = counts.get(term) ?? passagesWith(term);
    counts.set(term, passages);
    return passages;
  };
  for (const term of terms) {
    if (count(term) > 0) continue;
    /** A word of an unspaced script is one word, although each of its characters is a token. */
    for (const word of displayTerm(term).split(' ')) count(foldKey(word));
  }
  return Array.from(counts, ([term, passages]) => ({ passages, word: displayTerm(term) }));
}

function joinPassages(first: Passage, second: Passage | undefined): Passage {
  if (!second) return first;
  const shift = first.text.length + 1;
  const { endS, ...rest } = first;
  return {
    ...rest,
    cues: [...first.cues, ...second.cues.map((cue) => ({ ...cue, offset: cue.offset + shift }))],
    text: `${first.text} ${second.text}`,
    ...(second.endS !== undefined && { endS: second.endS }),
  };
}

function toMatch(
  { cues, endS, speaker, startS, text }: Passage,
  passage: number,
  terms: readonly string[],
): PassageMatch {
  const at = timeAt(cues, firstTerm(foldText(text), terms) ?? 0) ?? startS;
  return {
    passage,
    text,
    ...(endS !== undefined && { endS }),
    ...(speaker && { speaker }),
    ...(at !== undefined && { startS: at }),
  };
}

/** The start of the cue at an offset, or the last start given before it. */
function timeAt(cues: readonly PassageCue[], offset: number): number | undefined {
  let time: number | undefined;
  for (const cue of cues) {
    if (cue.offset > offset) break;
    time = cue.startS ?? time;
  }
  return time;
}
