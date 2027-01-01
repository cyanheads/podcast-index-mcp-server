/**
 * @fileoverview Query-time spellings of Catalan ela geminada. A folded space alone cannot
 * tell a middle dot from a real word boundary, so check publisher text before joining.
 * @module services/text/catalan
 */
import { type FoldedText, foldText, nameSpellings } from './normalize.js';
import { alternateText, nameAlternatives } from './spellings.js';

/**
 * Some publishers type a period instead of a middle dot. Leave periods alone in a query.
 * Replacing a dot with an invisible character preserves cue and excerpt offsets.
 */
export function joinCatalan(text: string, source: 'query' | 'publisher' = 'publisher'): string {
  if (!/[.·•ŀĿ]/u.test(text)) return text;
  return text.replace(/(?<=[aeiouàèéíïòóúü])(?:l[.·•]|ŀ)(?=l[aeiouàèéíïòóúü])/giu, (pair) => {
    if (source === 'query' && pair.endsWith('.')) return pair;
    return pair.length === 1 ? 'l' : 'l\u00ad';
  });
}

/** Folded text with both readings available to the matcher. */
export type SearchText = FoldedText & { joined?: FoldedText; alternate?: FoldedText };

/** Name spellings and passage pairs need no source offsets. */
export type SearchFieldText = {
  text: string;
  joined?: { text: string };
  alternate?: { text: string };
};

/** Notes, descriptions and speech never get the other spellings reserved for names. */
export function searchText(raw: string): SearchText {
  const text: SearchText = foldText(raw);
  const alternate = alternateText(text.text);
  if (alternate) text.alternate = { text: alternate, offsetOf: text.offsetOf };
  const joined = joinCatalan(raw);
  if (joined !== raw) text.joined = foldText(joined);
  return text;
}

/** Include the joined form in the same name spellings as the stored title or author. */
export function searchNames(name: string, language?: string | null) {
  const joined = joinCatalan(name);
  const spellings = nameSpellings(name, language);
  if (joined !== name) spellings.push(...nameSpellings(joined, language));
  spellings.push(...nameAlternatives(name, spellings));
  return spellings.map((spelling) => ({ text: ` ${spelling} ` }));
}
