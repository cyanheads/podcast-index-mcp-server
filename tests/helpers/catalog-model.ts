/**
 * @fileoverview What a catalog built from given source rows has to answer, worked out in plain
 * JavaScript from the rules in `docs/design.md`. It shares no code with the server, not even
 * the folding of text, so an error there cannot hide here. Its folding covers Latin text only.
 * @module tests/helpers/catalog-model
 */

import type {
  AlsoRecommendedShow,
  OtherFeed,
  ShowList,
} from '@/services/catalog/catalog-queries.js';
import type { LookalikeLabel } from '@/services/catalog/schema.js';
import type { RelatedShow, Show } from '@/services/catalog/show-record.js';
import type { SearchField, SearchSort } from '@/services/catalog/show-search.js';
import {
  LOOKALIKES,
  RECOMMENDATIONS,
  type SourceLookalike,
  type SourceRecommendation,
  type SourceShow,
} from './source-catalog.js';

/** The terms of a query, written the way they are compared: lower case, no accents, single spaces. */
export interface ModelTerms {
  /** Every group has to match, by any of its terms. */
  all?: readonly (readonly string[])[];
  none?: readonly string[];
  /** Plain whole query for tests that include differently spaced titles. */
  spacing?: string;
  /** The whole query with `&` as "and", when it is plain words or one phrase. */
  title?: string;
  /** Additional search terms tested separately from the literal set. */
  variants?: readonly (readonly string[])[];
}

export interface ModelSearch {
  /** What the filters of the search let through. */
  keeps?: (row: ModelRow) => boolean;
  searchIn?: SearchField;
  sort?: SearchSort;
  terms?: ModelTerms;
}

/** One show: the source row, the record the catalog has to return, and what the orders compare. */
export interface ModelRow {
  added: number;
  /** Who recommends counts by author, and by feed where the author is blank. */
  authorIdentity: string;
  /** Unix seconds, or 0 without a usable date. */
  newest: number;
  show: Show;
  source: SourceShow;
}

const DAY = 86_400;
const SHARED_TITLE_LIMIT = 25;
const MAX_PINNED_TITLES = 3;

export const dayOf = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(0, 10);

/** What people type for the letters of European alphabets that are no plain letter with an accent. */
const TYPED: Record<string, string> = {
  ...{ ł: 'l', ø: 'o', đ: 'd', ð: 'd', ı: 'i', ə: 'e' },
  ...{ ß: 'ss', æ: 'ae', œ: 'oe', þ: 'th' },
};

/** Text as ` word word `, so that a term is a substring. */
export function wordsOf(text: string | null): string {
  const plain = (text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ς', 'σ')
    .normalize('NFC')
    .replaceAll('ё', 'е')
    .normalize('NFD')
    .replace(/([\p{Script=Latin}\p{Script=Greek}])[\u0300-\u036f]+/gu, '$1')
    .normalize('NFC')
    .replace(/[łøđðıəßæœþ]/g, (letter) => TYPED[letter] ?? letter)
    .replace(/[ʻʼ]/g, ' ');
  return ` ${(plain.match(/(?<![\p{L}\p{N}\p{M}'’])[a-z](?:\+\+(?!\+)|[#♯](?![#♯]|[!@$%^&*]*[\p{L}\p{N}]))|[\p{L}\p{N}\p{M}]+/gu) ?? []).join(' ').replaceAll('♯', '#')} `;
}

/** A title as whole titles are compared: `&` is "and" and `<number>%` / `<number> per cent` is `<number> percent`. */
const titleWordsOf = (title: string | null) =>
  wordsOf(
    (title ?? '')
      .normalize('NFKC')
      .replaceAll('&', ' and ')
      .replace(/(?<![\p{L}\p{N}\p{M}])(\p{Nd}+)\s*%/gu, '$1 percent '),
  ).replace(/ (\p{Nd}+) per cent(?= )/gu, ' $1 percent');

const LOCAL_CONJUNCTIONS: Readonly<Record<string, readonly string[]>> = {
  da: ['og'],
  de: ['und'],
  es: ['y', 'e'],
  fr: ['et'],
  it: ['e'],
  nb: ['og'],
  nl: ['en'],
  nn: ['og'],
  no: ['og'],
  pt: ['e'],
  sv: ['och'],
};

/**
 * A title or author as published, and as somebody types it who writes "and" (or the show's language
 * word) for `&`, leaves both out, writes "percent"/"per cent" for `<number>%`, or leaves apostrophes
 * out. An elision such as `d'une` stays: nobody writes `dune` for it.
 */
function spellingsOf(name: string | null, language?: string): string[] {
  const joined = (name ?? '').replace(
    /([\p{L}\p{N}]+)['’ʻʼ](?=(\p{L}))/gu,
    (written, before: string, next: string) =>
      /^(?:[cdjlmnst]|qu)$/i.test(before) && /[aeiouyh]/i.test(next) ? written : before,
  );
  const base = /[\p{L}\p{M}]+/u.exec(language ?? '')?.[0]?.toLowerCase() ?? '';
  const localized = LOCAL_CONJUNCTIONS[base] ?? [];
  const percent = /(?<![\p{L}\p{N}\p{M}])(\p{Nd}+)\s*%/gu;
  return [name ?? '', joined].flatMap((raw) => {
    const unified = raw.normalize('NFKC');
    const withPercent = unified.replace(percent, '$1 percent ');
    const forms =
      withPercent !== unified
        ? [unified, withPercent, unified.replace(percent, '$1 per cent ')]
        : [unified];
    return forms.flatMap((form) => {
      const withAnd = wordsOf(form.replaceAll('&', ' and '));
      return [
        wordsOf(form),
        withAnd,
        withAnd.replace(/ and(?= )/g, ''),
        ...(form.includes('&')
          ? localized.map((word) => wordsOf(form.replaceAll('&', ` ${word} `)))
          : []),
      ];
    });
  });
}

/** The character references that the made-up names are written with, beside the numbered ones. */
const REFERENCES: Record<string, string> = { amp: '&', copy: '©', gt: '>', lt: '<' };

/** A title or author on one line, each character reference in it read once. */
const nameOf = (text: string | null) =>
  (text ?? '')
    .replace(/&(?:#(\d+)|([a-z]+));/g, (written, code?: string, name = '') =>
      code ? String.fromCodePoint(Number(code)) : (REFERENCES[name] ?? written),
    )
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
const address = (text: string | null) => (text ?? '').replace(/\p{Cc}+/gu, '').trim();

/** A number column's value when it is a whole number a double holds, else 0. Digits become a number on storing. */
function wholeNumber(value: SourceShow['episodeCount']): number {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof number === 'bigint') return number <= Number.MAX_SAFE_INTEGER ? Number(number) : 0;
  return Number.isSafeInteger(number) && (number as number) > 0 ? (number as number) : 0;
}

/** Seconds that fall on a day after the first of 1970 and before the year 10000, else 0. */
const dateOf = (value: SourceShow['episodeCount']) => {
  const seconds = wholeNumber(value);
  return seconds > DAY && seconds < Date.UTC(10_000, 0) / 1_000 ? seconds : 0;
};

function guidOf(value: string | null): string {
  const text = (value ?? '').trim();
  const digits = text.toLowerCase().replace(/^urn:uuid:/, '');
  const hex = digits.replaceAll('-', '');
  return /^[\da-f]{32}$/.test(hex)
    ? hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
    : text;
}

/** The withdrawn codes and the one language name that the made-up shows use. */
const LANGUAGE_CODES: Record<string, string> = { english: 'en', in: 'id', iw: 'he', ji: 'yi' };
const languageOf = (value: string | null) =>
  (value ?? '')
    .trim()
    .toLowerCase()
    .replaceAll('_', '-')
    .replace(/^(?:in|iw|ji)(?![a-z])|^english$/, (code) => LANGUAGE_CODES[code] ?? code);

/** Leaves out what a publisher left blank. */
const given = <T extends object>(values: T) =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value)) as Partial<T>;

/** Popularity as the orders see it: 0 to 9, whatever the source holds. */
const tierOf = ({ show }: ModelRow) => Math.min(show.popularity, 9);

const byConfidence = (a: { confidence: number }, b: { confidence: number }) =>
  b.confidence - a.confidence;

/** A pair between shows the source holds. */
interface ModelPair {
  a: number;
  b: number;
  confidence: number;
  /** False when `a` was named for being listed first, and the dates say it was not. */
  isDirected: boolean;
  label: LookalikeLabel;
}

export interface ModelSources {
  lookalikes?: readonly SourceLookalike[];
  recommendations?: readonly SourceRecommendation[];
  shows: readonly SourceShow[];
}

export class CatalogModel {
  /** Every show in the default order. */
  readonly rows: readonly ModelRow[];
  readonly #lookalikes: readonly ModelPair[];
  /** Position in the default order, by feed ID. */
  readonly #rank: ReadonlyMap<number, number>;
  readonly #recommendations: { source: ModelRow; target: ModelRow }[];
  readonly #rowOf: ReadonlyMap<number, ModelRow>;

  constructor({ lookalikes = LOOKALIKES, recommendations = RECOMMENDATIONS, shows }: ModelSources) {
    const rows = new Map(shows.map((source) => [source.id, toRow(source)]));
    this.#rowOf = rows;
    this.#recommendations = recommendations.flatMap(({ feedId, sources }) => {
      const target = rows.get(feedId);
      return [...new Set(sources.map((source) => source.feedId))].flatMap((id) => {
        const source = rows.get(id);
        const counts = source && target && source.authorIdentity !== target.authorIdentity;
        return counts ? [{ source, target }] : [];
      });
    });
    for (const row of rows.values()) {
      const recommenders = this.#recommendations.filter(({ target }) => target === row);
      row.show.recommended_by = new Set(recommenders.map((r) => r.source.authorIdentity)).size;
    }
    this.rows = [...rows.values()].sort(
      (a, b) =>
        tierOf(b) - tierOf(a) ||
        b.show.recommended_by - a.show.recommended_by ||
        b.newest - a.newest ||
        a.source.id - b.source.id,
    );
    this.#rank = new Map(this.rows.map(({ source }, index) => [source.id, index]));
    this.#lookalikes = lookalikes
      .flatMap((pair): ModelPair[] => {
        const { a, b, confidence, label } = pair as ModelPair;
        const [first, second] = [rows.get(a)?.added, rows.get(b)?.added];
        if (first === undefined || second === undefined) return [];
        const isRefuted = pair.basis === 'first_stored' && second !== 0 && first > second;
        return [{ a, b, confidence, isDirected: !isRefuted, label }];
      })
      .toSorted(byConfidence);
    for (const { source, show } of rows.values()) {
      const [pair] = this.#byRank(
        this.#lookalikes.filter(
          ({ b, isDirected, label }) => b === source.id && label === 'copy' && isDirected,
        ),
        ({ a }) => a,
      ).toSorted(byConfidence);
      if (!pair) continue;
      const { title } = this.row(pair.a).show;
      show.copy_of = {
        feed_id: pair.a,
        ...given({ title }),
        confidence: pair.confidence,
      };
    }
  }

  row(feedId: number): ModelRow {
    const row = this.#rowOf.get(feedId);
    if (!row) throw new Error(`The source has no show ${feedId}.`);
    return row;
  }

  /** The feed IDs of every match, in order. */
  search({ keeps = () => true, searchIn = 'all', sort = 'best', terms = {} }: ModelSearch) {
    const { all = [], none = [], title } = terms;
    const fieldsOf = ({ show, source }: ModelRow, among: SearchField | 'names') => {
      const names = spellingsOf(show.title ?? null, show.language);
      const authors = spellingsOf(show.author ?? null, show.language);
      return {
        all: [...names, ...authors, wordsOf(source.description)],
        author: authors,
        names: [...names, ...authors],
        title: names,
      }[among];
    };
    const has = (fields: readonly string[], term: string) =>
      fields.some((field) => field.includes(` ${term} `));
    const hasAll = (fields: readonly string[]) =>
      all.every((group) => group.some((term) => has(fields, term)));

    const compact = (s: string) => s.toLowerCase().replaceAll(' ', '');
    const same =
      terms.spacing && searchIn !== 'author'
        ? this.rows.filter(
            (row) => row.show.title && compact(row.show.title) === compact(terms.spacing ?? ''),
          )
        : [];
    const spaced =
      same.length > SHARED_TITLE_LIMIT
        ? []
        : same
            .filter(
              (row) => keeps(row) && row.show.title?.toLowerCase() !== terms.spacing?.toLowerCase(),
            )
            .slice(0, MAX_PINNED_TITLES);
    const added = new Set<ModelRow>();
    const matches = this.rows.filter((row) => {
      const fields = fieldsOf(row, searchIn);
      if (!keeps(row) || none.some((term) => has(fields, term))) return false;
      if (hasAll(fields) || spaced.includes(row)) return true;
      if (!terms.variants?.every((group) => group.some((term) => has(fields, term)))) return false;
      added.add(row);
      return true;
    });
    const isTitled = ({ show }: ModelRow) =>
      title !== undefined && titleWordsOf(show.title ?? null) === ` ${title} `;
    const pins = searchIn !== 'author' && this.rows.filter(isTitled).length <= SHARED_TITLE_LIMIT;
    const idsOf = (rows: readonly ModelRow[]) => rows.map(({ source }) => source.id);
    /** Ties stay in the default order. */
    const sortedBy = (value: (row: ModelRow) => number) =>
      idsOf(matches.toSorted((a, b) => value(b) - value(a)));
    if (sort === 'newest_episode') return sortedBy((row) => row.newest);
    if (sort === 'recently_added') return sortedBy((row) => row.added);
    if (sort === 'most_recommended') return sortedBy((row) => row.show.recommended_by);

    const lists: Record<'named' | 'other' | 'pinned', ModelRow[]> = {
      named: [],
      other: [],
      pinned: [],
    };
    for (const row of matches) {
      if (spaced.includes(row) || added.has(row)) continue;
      const isNamed = searchIn !== 'all' || hasAll(fieldsOf(row, 'names'));
      if (pins && isTitled(row) && lists.pinned.length < MAX_PINNED_TITLES) {
        lists.pinned.push(row);
      } else {
        lists[isNamed ? 'named' : 'other'].push(row);
      }
    }
    const { named, other, pinned } = lists;
    const turns = Array.from({ length: Math.max(named.length, other.length) }, (_, turn) => [
      ...named.slice(turn, turn + 1),
      ...other.slice(turn, turn + 1),
    ]);
    return idsOf([...pinned, ...spaced, ...turns.flat(), ...added]);
  }

  related(feedId: number): RelatedShow {
    const { show } = this.row(feedId);
    const { author, episodes_as_of, language, newest_episode, title } = show;
    return {
      ...given({ author, episodes_as_of, language, newest_episode, title }),
      feed_id: feedId,
      categories: show.categories,
      episode_count: show.episode_count,
      popularity: show.popularity,
      recommended_by: show.recommended_by,
    };
  }

  recommendedBy(feedId: number): RelatedShow[] {
    const pairs = this.#recommendations.filter(({ target }) => target.source.id === feedId);
    return this.#byRank(pairs, ({ source }) => source.source.id).map(({ source }) =>
      this.related(source.source.id),
    );
  }

  recommends(feedId: number): RelatedShow[] {
    const pairs = this.#recommendations.filter(({ source }) => source.source.id === feedId);
    return this.#byRank(pairs, ({ target }) => target.source.id).map(({ target }) =>
      this.related(target.source.id),
    );
  }

  otherFeeds(feedId: number): OtherFeed[] {
    const pairs = this.#lookalikes.flatMap(({ a, b, confidence, isDirected, label }) => {
      if (a !== feedId && b !== feedId) return [];
      const other = a === feedId ? b : a;
      const original = a === feedId ? ('this_show' as const) : ('other_feed' as const);
      return [
        {
          ...this.related(other),
          ...given({ added: this.row(other).show.added }),
          label,
          confidence,
          ...(isDirected && { likely_original: original }),
        },
      ];
    });
    return this.#byRank(pairs, (pair) => pair.feed_id).toSorted(byConfidence);
  }

  /** What the podcasters who recommend any of these also recommend. */
  alsoRecommended(feedIds: readonly number[]): ShowList<AlsoRecommendedShow> {
    const inputs = new Set(feedIds);
    const toInputs = this.#recommendations.filter(({ target }) => inputs.has(target.source.id));
    const shows = this.rows.flatMap((row): AlsoRecommendedShow[] => {
      if (inputs.has(row.source.id)) return [];
      const shared = toInputs.filter((link) =>
        this.#recommendations.some(
          ({ source, target }) => target === row && source === link.source,
        ),
      );
      if (shared.length === 0) return [];
      const recommenders = this.rows.filter((one) => shared.some(({ source }) => source === one));
      return [
        {
          ...this.related(row.source.id),
          shared_recommenders: new Set(recommenders.map((one) => one.authorIdentity)).size,
          shared_with: [...inputs].filter((id) => shared.some((s) => s.target.source.id === id)),
          recommenders: recommenders.map(({ show }) => ({
            feed_id: show.feed_id,
            ...given({ title: show.title }),
          })),
        },
      ];
    });
    shows.sort((a, b) => b.shared_recommenders - a.shared_recommenders);
    return { total: shows.length, shows };
  }

  /** Every value of a filter with its number of shows, those with the most first. */
  facets(kind: 'category' | 'language'): { shows: number; value: string }[] {
    const counts = new Map<string, number>();
    for (const { show } of this.rows) {
      const values = kind === 'category' ? show.categories : show.language ? [show.language] : [];
      for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return [...counts]
      .map(([value, shows]) => ({ shows, value }))
      .sort((a, b) => b.shows - a.shows || (a.value < b.value ? -1 : 1));
  }

  #byRank<Item>(items: readonly Item[], idOf: (item: Item) => number): Item[] {
    const rank = (item: Item) => this.#rank.get(idOf(item)) ?? 0;
    return items.toSorted((a, b) => rank(a) - rank(b));
  }
}

function toRow(source: SourceShow): ModelRow {
  const newest = dateOf(source.newestItemPubdate);
  const oldest = dateOf(source.oldestItemPubdate);
  const added = dateOf(source.createdOn);
  const stored = dateOf(source.lastUpdate);
  /** Nobody stores the episodes of a show that is yet to be listed. */
  const asOf = stored >= added ? stored : 0;
  const appleId = wholeNumber(source.itunesId);
  const author = nameOf(source.itunesAuthor);
  return {
    added,
    authorIdentity: wordsOf(author).trim() || `feed ${source.id}`,
    newest,
    source,
    show: {
      ...given({
        title: nameOf(source.title),
        author,
        description: (source.description ?? '').trim(),
        website: address(source.link),
        image_url: address(source.imageUrl),
        podcast_guid: guidOf(source.podcastGuid),
        apple_id: appleId,
        apple_url: appleId && `https://podcasts.apple.com/podcast/id${appleId}`,
        language: languageOf(source.language),
        newest_episode: newest && dayOf(newest),
        oldest_episode: oldest && dayOf(oldest),
        episodes_as_of: asOf && dayOf(asOf),
        added: added && dayOf(added),
      }),
      feed_id: source.id,
      feed_url: source.url,
      podcast_index_url: `https://podcastindex.org/podcast/${source.id}`,
      categories: [...new Set(source.categories.filter(Boolean))],
      explicit: wholeNumber(source.explicit) > 0,
      episode_count: wholeNumber(source.episodeCount),
      popularity: wholeNumber(source.popularityScore),
      recommended_by: 0,
    } as Show,
  };
}

/** 2026-01-01T00:00:00Z. */
export const NEW_YEAR = 1_767_225_600;
