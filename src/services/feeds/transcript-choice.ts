/**
 * @fileoverview Which of an episode's declared transcript files to open, and in what order.
 * @module services/feeds/transcript-choice
 */

import { baseLanguage, normalizeLanguage } from '@/services/text/language-names.js';
import type { TranscriptLink } from './types.js';

export interface TranscriptChoice {
  /** The files to try, best first, each address once. `language` is a lowercase tag. */
  files: TranscriptLink[];
  /** The languages of every declared file, chosen or not, each once. */
  languages: string[];
}

/** Captions carry times and speakers, JSON often does, and the rest may be bare text. */
const FORMATS = [/vtt|srt|subrip/i, /json/i, /html/i];

function formatRank({ type, url }: TranscriptLink): number {
  const rank = FORMATS.findIndex((format) => format.test(type ?? url));
  return rank === -1 ? FORMATS.length : rank;
}

/** Whether a file is in the language a caller names. As in show search, `en` covers every region of English. */
function isIn(language: string, wanted: string): boolean {
  return (wanted === baseLanguage(wanted) ? baseLanguage(language) : language) === wanted;
}

/**
 * Picks and orders the files. One that declares no language is in the show's, by the tag's own
 * rule, and is kept whatever the caller asks for when that is unknown too. When the caller
 * names no language, files in the show's own come before translations.
 */
export function chooseTranscripts(
  links: readonly TranscriptLink[],
  { showLanguage, wanted }: { showLanguage?: string | undefined; wanted?: string | undefined },
): TranscriptChoice {
  const spoken = showLanguage && normalizeLanguage(showLanguage);
  const files = links.map(({ language, ...link }): TranscriptLink => {
    const known = language ? normalizeLanguage(language) : spoken;
    return { ...link, ...(known && { language: known }) };
  });
  const isTranslation = ({ language }: TranscriptLink) =>
    spoken && language ? baseLanguage(language) !== baseLanguage(spoken) : false;

  const target = wanted && normalizeLanguage(wanted);
  const seen = new Set<string>();
  return {
    files: files
      .filter(({ language }) => !target || !language || isIn(language, target))
      .sort(
        (a, b) =>
          Number(isTranslation(a)) - Number(isTranslation(b)) || formatRank(a) - formatRank(b),
      )
      .filter(({ url }) => !seen.has(url) && seen.add(url)),
    languages: [...new Set(files.flatMap(({ language }) => language ?? []))],
  };
}
