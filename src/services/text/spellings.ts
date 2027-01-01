/**
 * @fileoverview Additional search words kept separate from literal text and identity keys.
 * @module services/text/spellings
 */

import { foldKey, joinApostrophes, unifyForms } from './normalize.js';

/** Private-use prefix is indexed by unicode61 but never produced by folding publisher text. */
const ALIAS = '\uE003';

/** A token that can only have come from an additional indexed spelling. */
export function isAlternative(term: string): boolean {
  return term.startsWith(ALIAS);
}

const HYPHENATED = /(?<![\p{L}\p{N}\p{M}])[\p{L}\p{N}\p{M}]+(?:[-‐‑][\p{L}\p{N}\p{M}]+)+/gu;
const INITIALS = /(?<![\p{L}\p{N}.])\p{L}{1,2}(?:\.\p{L}{1,2})+(?![\p{L}\p{N}]|\.[\p{L}\p{N}])/gu;
const ARABIC = /[يكأإآٱةۃۀۂہ٠-٩۰-۹]/u;
const CAN_EXPAND = /[يیکكأإآٱاةۃۀۂہه٠-٩۰-۹0-9]/u;

function canonical(word: string): string {
  return word
    .replaceAll('ي', 'ی')
    .replaceAll('ك', 'ک')
    .replace(/[أإٱ]|(?<=\p{L})آ/gu, 'ا')
    .replace(/[ۀۂہ]/gu, 'ه')
    .replaceAll('ۃ', 'ة')
    .replace(/[٠-٩۰-۹]/gu, (digit) => String(digit.charCodeAt(0) & 15));
}

function alternateWord(word: string): string {
  const key = canonical(word);
  return key === word ? word : ALIAS + key;
}

/** Keep token positions identical for cue and excerpt offsets. */
export function alternateText(folded: string): string | undefined {
  if (!ARABIC.test(folded)) return;
  const alternate = folded.replace(/[^ ]+/g, alternateWord);
  return alternate === folded ? undefined : alternate;
}

/** Only index changed words. Quotes and literal ranking must never see an added spelling. */
export function indexedAlternatives(folded: string): string[] {
  if (!ARABIC.test(folded)) return [];
  const alternatives: string[] = [];
  for (const [word] of folded.matchAll(/[^ ]+/g)) {
    const alternate = alternateWord(word);
    if (alternate !== word) alternatives.push(alternate);
  }
  return alternatives;
}

function joined(word: string) {
  return /\p{L}/u.test(word) ? word.replace(/[-‐‑]/gu, '') : word;
}

/** Each compound contributes one extra word, regardless of the number of separators. */
export function nameAlternatives(name: string, spellings: readonly string[]): string[] {
  const result = new Set(spellings.flatMap(indexedAlternatives));
  if (/[.\-‐‑．－]/u.test(name)) {
    const raw = unifyForms(name);
    for (const source of new Set([raw, joinApostrophes(raw)])) {
      for (const { 0: word } of source.matchAll(HYPHENATED)) {
        const compact = joined(word);
        if (compact !== word) result.add(ALIAS + canonical(foldKey(compact)));
      }
      for (const { 0: word } of source.matchAll(INITIALS)) {
        result.add(ALIAS + canonical(foldKey(word.replaceAll('.', ''))));
      }
    }
  }
  return [...result];
}

/** Unquoted words only. Widen a term within its own OR group, including under a minus. */
export function termAlternatives(
  raw: string,
  term: string,
  notices: Set<string>,
  queryTerms: ReadonlySet<string>,
): string[] {
  const alternatives = new Set<string>();
  const compact = raw.replace(HYPHENATED, joined);
  const key = compact === raw ? term : foldKey(compact);
  if (key !== term) {
    alternatives.add(key);
    notices.add(
      `Also searched for “${compact}” as a possible spelling of “${raw}”. Quote the term to skip this spelling.`,
    );
  }
  if (!key.includes(' ') && /\p{L}/u.test(key)) alternatives.add(ALIAS + key);
  if (CAN_EXPAND.test(key)) {
    const normalized = canonical(key);
    if (normalized !== key) alternatives.add(normalized);
    alternatives.add(ALIAS + normalized);
    if (/\p{Script=Arabic}/u.test(key)) {
      notices.add(
        'Unquoted words also match Arabic and Persian keyboard variants. Quote a term to keep its spelling.',
      );
      for (const alternative of [
        key.replace(/^[آا]/u, (a) => (a === 'آ' ? 'ا' : 'آ')),
        key.replace(/[ةۃهہ]$/u, (h) => (/[ةۃ]/u.test(h) ? 'ه' : 'ة')),
      ]) {
        if (alternative !== key && !queryTerms.has(alternative))
          notices.add(`For a different reading, try “${key} OR ${alternative}”.`);
      }
    }
  }
  return [...alternatives];
}
