/**
 * @fileoverview Sends documents to a `FeedIndex` as the feed worker does, without a thread.
 * @module tests/helpers/feed-index
 */

import {
  FeedIndex,
  type FileOperation,
  type FileOperations,
  type FileQuestion,
  type LoadRequest,
  type LoadResult,
  type PublisherFile,
} from '@/services/feeds/feed-index.js';
import { parseQuery } from '@/services/text/query-parser.js';

export const FEED: PublisherFile = { kind: 'feed', url: 'https://feeds.example.com/hive.xml' };
export const TRANSCRIPT: PublisherFile = {
  declaredType: 'text/vtt',
  kind: 'transcript',
  url: 'https://files.example.com/1.vtt',
};

/** A caller that is still there. */
export const present = () => {};

/** A request to load a document, read at 1,000 ms unless said otherwise. */
export function loadOf(
  text: string,
  request: Partial<LoadRequest> & Pick<LoadRequest, 'questions'>,
): LoadRequest {
  const { buffer } = Uint8Array.from(new TextEncoder().encode(text));
  return { body: buffer, file: FEED, readAtMs: 1_000, validators: {}, ...request };
}

/** The answers of a load, or an error that says why there are none. */
export function answersOf(result: LoadResult | undefined) {
  if (!result?.ok) throw new Error(`Not read: ${result?.reason ?? 'no copy'}`);
  return result.answers;
}

/** Sends a document to a new index with one question, and returns the answer. */
export function ask<Operation extends FileOperation>(
  text: string,
  question: { operation: Operation } & FileOperations[Operation]['request'],
  file = FEED,
): FileOperations[Operation]['result'] {
  const questions = [question as FileQuestion];
  const [answer] = answersOf(new FeedIndex().load(loadOf(text, { file, questions }), present));
  return answer as FileOperations[Operation]['result'];
}

/** Lists the episodes of a feed: the first 100, newest first, unless said otherwise. */
export function list(
  xml: string,
  {
    query,
    ...rest
  }: Partial<Omit<FileOperations['list']['request'], 'query'>> & { query?: string } = {},
) {
  return ask(xml, {
    count: 100,
    operation: 'list',
    order: 'newest',
    skip: 0,
    ...rest,
    ...(query !== undefined && { query: parseQuery(query) }),
  });
}
