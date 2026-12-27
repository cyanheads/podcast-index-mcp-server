/**
 * @fileoverview Look up alternate spellings using the existing index. It dropped punctuation,
 * so only the original title, credits or description can confirm a candidate.
 * @module services/catalog/catalan-search
 */
import { joinCatalan, searchNames, searchText } from '@/services/text/catalan.js';
import { titleKey } from '@/services/text/normalize.js';
import {
  matchesText,
  type ParsedQuery,
  toFts5,
  withJoinedTerms,
} from '@/services/text/query-parser.js';
import type { Checkpoint } from '@/services/worker-client.js';
import type { StoreReader } from './store-reader.js';

interface Candidate {
  author: string | null;
  description: string | null;
  language: string | null;
  pos: number;
  title: string | null;
}

/** Alternate spellings in index order and any false matches of a dotted word. */
export interface AdditionalHits {
  exact: number[];
  named: number[];
  positions: number[];
  rejected: number[];
  verified: number[];
}

/** Candidates can have any part of a phrase dotted, so look up the affected words first. */
function alternatives(term: string, joined?: Map<string, string>): string[] {
  const plain = joined?.get(term) ?? term;
  if (!plain.includes('ll')) return [];
  const result = plain !== term ? [plain] : [];
  for (const word of plain.split(' ')) {
    for (const { index } of word.matchAll(/(?<=[aeiou]l)(?=l[aeiou])/g)) {
      result.push(`${word.slice(0, index)} ${word.slice(index)}`);
    }
  }
  return result;
}

/** Verify alternate spellings and literal hits where the index lost a middle dot. */
export function additionalHits(
  store: StoreReader,
  query: ParsedQuery,
  columns: string,
  checkpoint: Checkpoint,
): AdditionalHits | undefined {
  const terms = [
    ...new Set(query.groups.flat().flatMap((term) => alternatives(term, query.joined))),
  ];
  if (!terms.length) return;
  const { require } = toFts5({ groups: [terms], excluded: [] }, columns);
  const { require: literal } = toFts5({ groups: query.groups, excluded: [] }, columns);
  const expanded = withJoinedTerms({ ...query, excluded: [] });
  const exact =
    query.title &&
    Array.from(query.joined ?? []).reduce(
      (value, [term, plain]) => value.replaceAll(term, plain),
      query.title,
    );
  const hits: AdditionalHits = { positions: [], named: [], exact: [], rejected: [], verified: [] };
  const dotted = query.groups.flat().filter((term) => query.joined?.has(term));
  const checks = [{ match: `${require} NOT ${literal}`, original: false }];
  if (dotted.length) {
    const filter = toFts5({ groups: [dotted], excluded: [] }, columns);
    checks.push({ match: `${literal} AND ${filter.require}`, original: true });
  }
  for (const { match, original } of checks) {
    let from = 0;
    for (;;) {
      checkpoint();
      const rows = store.all<Candidate>(
        'SELECT s.pos,s.title,s.author,s.description,s.language FROM search CROSS JOIN show s ON s.pos=search.rowid WHERE search MATCH ? AND search.rowid>CAST(? AS INTEGER) ORDER BY search.rowid LIMIT 128',
        match,
        from,
      );
      for (const { pos, title, author, language, description } of rows) {
        from = pos;
        const names = [
          ...(title && columns !== 'author' ? searchNames(title, language) : []),
          ...(author && columns !== 'title' ? searchNames(author, language) : []),
        ];
        const named = matchesText(expanded, names);
        if (
          !named &&
          (!description ||
            !columns.includes('description') ||
            !matchesText(expanded, [...names, searchText(description)]))
        ) {
          if (original) hits.rejected.push(pos);
          continue;
        }
        if (original) {
          hits.verified.push(pos);
          continue;
        }
        if (named) hits.named.push(pos);
        hits.positions.push(pos);
        if (title && columns !== 'author' && exact && titleKey(joinCatalan(title)) === exact)
          hits.exact.push(pos);
      }
      if (rows.length < 128) break;
    }
  }
  return hits.positions.length || dotted.length ? hits : undefined;
}
