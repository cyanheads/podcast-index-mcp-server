/**
 * @fileoverview The `shows` input: its schema, and reading it as references, with blanks and
 * repeats dropped and what is past the per-call limit set aside.
 * @module mcp-server/tools/show-input
 */

import { z } from '@cyanheads/mcp-ts-core';
import { parseShowReference, type ShowReference } from '@/services/catalog/show-reference.js';
import { collapseWhitespace } from '@/services/text/normalize.js';

/** The most entries an array input takes. What a call reads of them is up to each tool. */
export const MAX_ENTRIES = 1_000;

/** @param handled What happens to the first entries and the rest, as the description's last sentence. */
export function showsSchema(handled: string) {
  return z
    .array(z.string())
    .min(1)
    .max(MAX_ENTRIES)
    .describe(
      `Shows, each as a feed ID, podcast GUID, feed URL, Apple Podcasts ID or link, podcastindex.org link, or share link that holds the Apple ID, such as pod.link/1584274529. Not a title: find that with podcast_search_shows. ${handled}`,
    );
}

/** The message of the error for a call none of whose entries has an accepted form. */
export const NO_SHOW_REFERENCE =
  'None of the entries in shows is a feed ID, podcast GUID, feed URL, Apple Podcasts ID or link, or podcastindex.org link.';

/** One show a caller named. */
export interface ShowInput {
  /** As sent, on one line. */
  input: string;
  reference: ShowReference;
}

/** The entries a call reads, and those left for the next one, both in input order. */
export interface ShowInputs {
  deferred: string[];
  /** Whether any entry, deferred ones included, has an accepted form. */
  hasReference: boolean;
  taken: ShowInput[];
}

export function readShowInputs(shows: readonly string[], maximum: number): ShowInputs {
  const inputs = [...new Set(shows.map(collapseWhitespace))].filter(Boolean).map((input) => ({
    input,
    reference: parseShowReference(input),
  }));
  return {
    taken: inputs.slice(0, maximum),
    deferred: inputs.slice(maximum).map(({ input }) => input),
    hasReference: inputs.some(({ reference }) => reference.kind !== 'unrecognized'),
  };
}
