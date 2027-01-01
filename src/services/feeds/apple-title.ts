/**
 * @fileoverview Compare the title in an Apple episode URL with publisher titles.
 * Apple may omit marks and shorten the final word. Its episode number isn't a feed GUID.
 * @module services/feeds/apple-title
 */

import { foldKey, joinApostrophes } from '@/services/text/normalize.js';
import type { ParsedEpisode } from './types.js';

/** The key has no punctuation or spaces. The length test uses the decoded slug, before folding. */
export interface AppleTitle {
  allowPrefix: boolean;
  key: string;
}

function titleKey(text: string): string {
  // Apple drops even symbols that distinguish search terms such as C++ and C#.
  return foldKey(joinApostrophes(text.normalize('NFD').replace(/\p{M}/gu, ''))).replace(
    /[^\p{L}\p{N}]/gu,
    '',
  );
}

/** A missing or punctuation-only segment gives no evidence about which episode to read. */
export function appleTitle(segment: string): AppleTitle | undefined {
  const key = titleKey(segment);
  if (!key) return;
  return { key, allowPrefix: Array.from(segment).length >= 30 };
}

/** Compare every requested title to one normalized copy of each episode title. */
export function titleMatches(episodes: readonly ParsedEpisode[], titles: readonly AppleTitle[]) {
  const matches = new Map<AppleTitle, { exact: boolean; items: ParsedEpisode[] }>();
  if (!titles.length) return matches;
  for (const episode of episodes) {
    if (!episode.title) continue;
    const key = titleKey(episode.title);
    for (const title of titles) {
      const exact = key === title.key;
      if (!exact && !(title.allowPrefix && key.startsWith(title.key))) continue;
      const found = matches.get(title);
      if (!found || (exact && !found.exact)) matches.set(title, { exact, items: [episode] });
      else if (found.exact === exact) found.items.push(episode);
    }
  }
  return matches;
}
