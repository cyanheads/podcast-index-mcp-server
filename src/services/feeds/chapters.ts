/**
 * @fileoverview Reads the Podcasting 2.0 JSON chapters file.
 * @module services/feeds/chapters
 */

import { oneLine } from '@/services/text/html.js';
import { httpUrl } from '@/services/text/http-url.js';
import { parseSeconds } from './dates.js';
import { isRecord } from './decode.js';
import type { Chapter, ChaptersParseResult } from './types.js';

/**
 * Chapters in time order. One the file marks `toc: false` is left out, since
 * the format reserves it for artwork changes and says not to show it, and so is
 * one without a readable start. `ok` is false when the text is not a chapters
 * file.
 */
export function parseChapters(text: string): ChaptersParseResult {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (!isRecord(document) || !Array.isArray(document.chapters)) return { ok: false };

  const chapters: Chapter[] = [];
  for (const entry of document.chapters as unknown[]) {
    if (!isRecord(entry) || entry.toc === false) continue;
    const startS = parseSeconds(entry.startTime);
    if (startS === undefined) continue;
    const chapter: Chapter = { startS };
    const endS = parseSeconds(entry.endTime);
    if (endS !== undefined && endS > startS) chapter.endS = endS;
    const title = typeof entry.title === 'string' ? oneLine(entry.title.toWellFormed()) : '';
    if (title) chapter.title = title;
    const url = typeof entry.url === 'string' ? httpUrl(entry.url) : undefined;
    if (url) chapter.url = url;
    chapters.push(chapter);
  }
  return { chapters: chapters.sort((a, b) => a.startS - b.startS), ok: true };
}
