/**
 * @fileoverview The parsed feeds and transcripts this server holds in memory, and which
 * questions each answers. A plain synchronous class, run by the feed worker and tested
 * directly. A body arrives together with the questions waiting on it, so an answer never
 * depends on the file still being cached a moment later.
 * @module services/feeds/feed-index
 */

import type { ParsedQuery } from '@/services/text/query-parser.js';
import type { Checkpoint } from '@/services/worker-client.js';
import { parseChapters } from './chapters.js';
import { decodeBody } from './decode.js';
import {
  detailsOf,
  type EpisodesQuestion,
  type FeedEpisodes,
  type FeedList,
  findEpisodes,
  type ListQuestion,
  listEpisodes,
} from './feed-episodes.js';
import type {
  FeedDetails,
  PassageRange,
  PassageSearch,
  TranscriptPage,
} from './feed-operations.js';
import { parseFeed } from './feed-parser.js';
import { readPassages, searchPassages } from './passage-queries.js';
import { parseTranscript } from './transcript-parser.js';
import type {
  Chapter,
  FeedFailureReason,
  ParsedFeed,
  Passage,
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

/** What can be asked of a file. Each operation belongs to one kind. */
export interface FileOperations {
  /** Of a chapters file. */
  chapters: { request: object; result: Chapter[] };
  /** Of a feed. */
  details: { request: { nowMs?: number }; result: FeedDetails };
  /** Of a feed. */
  episodes: { request: EpisodesQuestion; result: FeedEpisodes };
  /** Of a feed: matches `skip` to `skip + count`. */
  list: { request: ListQuestion; result: FeedList };
  /** Of a transcript. */
  passages: { request: PassageRange; result: TranscriptPage & { format: TranscriptFormat } };
  /** Of a transcript. */
  search: {
    request: { count: number; matchOffset?: number; query: ParsedQuery };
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
  | { answer: FileAnswer; bodyBytes: number; finalUrl: string; hit: true; readAtMs: number }
  | { hit: false; readAtMs?: number; validators?: Validators };

/** A file that has just arrived, with the questions waiting on it. */
export interface LoadRequest {
  body: ArrayBuffer;
  contentType?: string;
  file: PublisherFile;
  /** Final URL after redirects, used to resolve relative `rel="next"` links. Defaults to `file.url`. */
  finalUrl?: string;
  questions: readonly FileQuestion[];
  readAtMs: number;
  validators: Validators;
}

export type LoadResult =
  | { answers: FileAnswer[]; bodyBytes: number; finalUrl: string; ok: true }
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
  bodyBytes: number;
  content: Content;
  finalUrl: string;
  readAtMs: number;
  sizeBytes: number;
  validators: Validators;
}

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
    const { bodyBytes, content, finalUrl, readAtMs, validators } = entry;
    if (readAtMs < sinceMs) return { hit: false, readAtMs, validators };
    return {
      answer: answer(content, question, checkpoint),
      bodyBytes,
      finalUrl,
      hit: true,
      readAtMs,
    };
  }

  /** Parses a body, keeps the result if it is one, and answers the questions waiting on it. */
  load(request: LoadRequest, checkpoint: Checkpoint): LoadResult {
    const { body, file, questions, readAtMs, validators } = request;
    const bodyBytes = body.byteLength;
    const finalUrl = request.finalUrl ?? file.url;
    const parsed = parse(request, finalUrl);
    if (!parsed.ok) return parsed;
    const { content, sizeBytes } = parsed;
    this.#caches[file.kind].set(fileKey(file), {
      bodyBytes,
      content,
      finalUrl,
      readAtMs,
      sizeBytes,
      validators,
    });
    return answerAll(content, questions, checkpoint, bodyBytes, finalUrl);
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
    return answerAll(entry.content, questions, checkpoint, entry.bodyBytes, entry.finalUrl);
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

function parse({ body, contentType, file }: LoadRequest, finalUrl: string): Parsed {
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
        const result = parseFeed(text, finalUrl);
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
  bodyBytes: number,
  finalUrl: string,
): LoadResult {
  return {
    answers: questions.map((question) => answer(content, question, checkpoint)),
    bodyBytes,
    finalUrl,
    ok: true,
  };
}

function answer(content: Content, question: FileQuestion, checkpoint: Checkpoint): FileAnswer {
  checkpoint();
  switch (question.operation) {
    case 'chapters':
      if (content.kind === 'chapters') return content.chapters;
      break;
    case 'details':
      if (content.kind === 'feed') return detailsOf(content.feed, question.nowMs);
      break;
    case 'episodes':
      if (content.kind === 'feed') {
        return findEpisodes(content.feed, question.ids, {
          ...(question.excludeIds && { excludeIds: question.excludeIds }),
          ...(question.showPeople && { showPeople: question.showPeople }),
        });
      }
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
          ...searchPassages(content.passages, question, checkpoint),
        };
      }
      break;
  }
  throw new Error(`A ${content.kind} file cannot answer "${question.operation}".`);
}
