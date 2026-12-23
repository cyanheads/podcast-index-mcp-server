/**
 * @fileoverview What is asked of a parsed transcript: one page of its passages, or the passages
 * a query matches. Plain synchronous functions, run by the feed worker.
 * @module services/feeds/passage-queries
 */

import { displayTerm, type FoldedText, foldKey, foldText } from '@/services/text/normalize.js';
import { firstTerm, holds, matchesText, type ParsedQuery } from '@/services/text/query-parser.js';
import type { Checkpoint } from '@/services/worker-client.js';
import {
  CHECKPOINT_EVERY,
  type PassageMatch,
  type PassageRange,
  type PassageSearch,
  type TranscriptPage,
} from './feed-operations.js';
import { timesOf } from './transcript-speakers.js';
import type { Passage, PassageCue } from './types.js';

export function readPassages(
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
 * The passage a moment falls in: the last to start by then, before one that starts later, and the
 * first of several that start at once, as the voices of one caption do. In a file joined from
 * several, whose clock starts over, that is the first such passage.
 */
function passageAt(passages: readonly Passage[], second: number): number {
  let current = 0;
  for (const [index, { startS }] of passages.entries()) {
    if (startS === undefined) continue;
    const { endS = 0, startS: currentS = 0 } = passages[current] ?? {};
    const isPast = startS > second && currentS <= second;
    const startsOver = startS < currentS && currentS <= second && second < endS;
    if (isPast || startsOver) return current;
    if (startS <= second && startS !== passages[current]?.startS) current = index;
  }
  return current;
}

export function searchPassages(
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
  const joined = (index: number, running: readonly string[]): { text: string } | undefined => {
    const [here, next] = [folded[index], folded[index + 1]];
    if (running.length === 0 || !here || !next) return;
    if ((passages[index]?.speaker || '') !== (passages[index + 1]?.speaker || '')) return;
    const text = { text: here.text + next.text.slice(1) };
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
  const { cues, speaker, startS, text } = first;
  const shift = text.length + 1;
  /** An end before any start in the first is from a clock that started over, as in a joined file. */
  const latestStartS = Math.max(...cues.map((cue) => cue.startS ?? 0));
  const { endS } = timesOf(latestStartS, second.endS);
  return {
    cues: [...cues, ...second.cues.map((cue) => ({ ...cue, offset: cue.offset + shift }))],
    text: `${text} ${second.text}`,
    ...(endS !== undefined && { endS }),
    ...(speaker && { speaker }),
    ...(startS !== undefined && { startS }),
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
    ...(startS !== undefined && { passageStartS: startS }),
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
