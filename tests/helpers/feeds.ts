/**
 * @fileoverview Builds small synthetic feeds and reads them back.
 * @module tests/helpers/feeds
 */

import { parseFeed } from '@/services/feeds/feed-parser.js';
import type { ParsedEpisode, ParsedFeed } from '@/services/feeds/types.js';

export const NAMESPACES =
  'xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:atom="http://www.w3.org/2005/Atom"';

/** An RSS 2.0 feed with these elements in its channel. */
export function rss(channel: string, namespaces = NAMESPACES): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" ${namespaces}><channel>${channel}</channel></rss>`;
}

/** The feed a document parses to. */
export function feedOf(xml: string): ParsedFeed {
  const result = parseFeed(xml);
  if (!result.ok) throw new Error(`Not read as a feed: ${result.reason}`);
  return result.feed;
}

/** The only episode of a feed. */
export function onlyEpisode(xml: string): ParsedEpisode {
  const { episodes } = feedOf(xml);
  const [episode] = episodes;
  if (!episode || episodes.length > 1) throw new Error(`${episodes.length} episodes`);
  return episode;
}
