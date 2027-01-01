/**
 * @fileoverview The catalog store's tables, and every rule that turns a source value into a
 * stored key or an index tag. The build writes through these functions and the queries look
 * up through the same ones, so the two cannot disagree.
 * @module services/catalog/schema
 */

import { baseLanguage } from '@/services/text/language-names.js';
import {
  foldKey,
  hash48,
  isSearchable,
  nameSpellings,
  normalizeText,
  titleKey,
} from '@/services/text/normalize.js';
import { indexedAlternatives, nameAlternatives } from '@/services/text/spellings.js';

/**
 * Raise on any change to the tables, the tags, a function below, or the text folding and language
 * normalizing they rest on (`services/text/`): a store of another version is not opened.
 */
export const SCHEMA_VERSION = 4;

/** Tables only. {@link CREATE_INDEXES} follows once the rows are in. */
export const CREATE_TABLES = `
-- pos is the position in the default order: 1 is the best-ranked show.
CREATE TABLE show(pos INTEGER PRIMARY KEY, feed_id INTEGER NOT NULL, title TEXT, author TEXT, description TEXT,
  website TEXT, feed_url TEXT NOT NULL, original_url TEXT, image_url TEXT, guid BLOB, apple_id INTEGER,
  language TEXT, categories TEXT, title_hash INTEGER);
-- newest, oldest and episodes hold as of as_of: when Podcast Index last stored the feed's episodes.
CREATE TABLE facts(pos INTEGER PRIMARY KEY, newest INTEGER, oldest INTEGER, added INTEGER, as_of INTEGER,
  episodes INTEGER NOT NULL, popularity INTEGER NOT NULL, recommended_by INTEGER NOT NULL, explicit INTEGER NOT NULL,
  duration_s INTEGER);
CREATE TABLE replacement(retired INTEGER PRIMARY KEY, target INTEGER NOT NULL);
CREATE TABLE url_key(hash INTEGER NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY(hash, pos)) WITHOUT ROWID;
CREATE TABLE recommendation(target INTEGER NOT NULL, source INTEGER NOT NULL, author INTEGER NOT NULL, PRIMARY KEY(target, source)) WITHOUT ROWID;
-- The source names a as the likely original. a_is_original is 0 where the dates of the two shows speak against that.
CREATE TABLE lookalike(a INTEGER NOT NULL, b INTEGER NOT NULL, label TEXT NOT NULL, confidence REAL NOT NULL,
  a_is_original INTEGER NOT NULL, PRIMARY KEY(a, b)) WITHOUT ROWID;
CREATE TABLE facet(kind TEXT NOT NULL, value TEXT NOT NULL, shows INTEGER NOT NULL, PRIMARY KEY(kind, value)) WITHOUT ROWID;
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE VIRTUAL TABLE search USING fts5(title, author, description, tags, content='', columnsize=0,
  tokenize="unicode61 remove_diacritics 0 categories 'L* N* Co Mn Mc'");
`;

export const CREATE_INDEXES: readonly string[] = [
  'CREATE UNIQUE INDEX show_feed_id ON show(feed_id)',
  'CREATE INDEX show_guid ON show(guid) WHERE guid IS NOT NULL',
  'CREATE INDEX show_apple_id ON show(apple_id) WHERE apple_id IS NOT NULL',
  'CREATE INDEX show_title_hash ON show(title_hash) WHERE title_hash IS NOT NULL',
  'CREATE INDEX facts_newest ON facts(newest DESC, pos)',
  'CREATE INDEX facts_added ON facts(added DESC, pos)',
  'CREATE INDEX facts_recommended_by ON facts(recommended_by DESC, pos) WHERE recommended_by > 0',
  'CREATE INDEX recommendation_source ON recommendation(source)',
  'CREATE INDEX lookalike_b ON lookalike(b)',
];

/** `facet.kind`: the values `podcast_list_reference` lists, each with its show count. */
export type FacetKind = 'category' | 'language';

/** Podcast Index's labels for a pair of feeds that carry the same episodes. */
export const LOOKALIKE_LABELS = [
  'copy',
  'host_migration',
  'same_owner_mirror',
  'duplicate_listing',
  'unclear',
] as const;
export type LookalikeLabel = (typeof LOOKALIKE_LABELS)[number];

/** Popularity as the default order sees it. One show holds 29 and would otherwise lead every list. */
export const MAX_RANKED_POPULARITY = 9;

/** `show.categories` as a list. */
export function splitCategories(stored: string | null): string[] {
  return stored ? stored.split('|') : [];
}

/** The inverse of {@link splitCategories}. No source category holds the separator. */
export function joinCategories(categories: readonly string[]): string | null {
  return categories.length > 0 ? categories.join('|') : null;
}

/** A category's letters and digits in lower case, which is what two spellings of one category share. */
export function categoryKey(category: string): string {
  return category.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * Stands between the spellings of a name, so that no phrase runs from one into the next. A
 * private-use character: FTS5 takes it for a word, and folding drops it from every query.
 */
const SPELLING_BREAK = '\u{e000}';

/**
 * The `title` or `author` column of `search`: a name in every spelling people search for, the one as
 * written first. `It's` is held as `it s` and `its`, and `Bees & Wax` as `bees wax` and `bees and wax`.
 */
export function searchableName(name: string, language?: string | null): string {
  const spellings = nameSpellings(name, language);
  return [...spellings, ...nameAlternatives(name, spellings)].join(` ${SPELLING_BREAK} `);
}

/** Descriptions get keyboard variants only, never the compound spellings of names. */
export function searchableDescription(description: string): string {
  const text = normalizeText(description);
  return [text, ...indexedAlternatives(text)].join(` ${SPELLING_BREAK} `);
}

/** Keep punctuation when checking spacing, so an elision cannot turn into a word. */
export function spacingKey(title: string): string {
  return title.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
}

/** A separate lookup leaves exact-title caps and operator interpretation independent. */
export function spacingTag(title: string): string {
  return `s${hash48(spacingKey(title))}`;
}

/** On every show, so an expression of only exclusions has something to exclude from. */
export const ALL_TAG = 'xall';
export const CLEAN_TAG = 'xclean';
const EXPLICIT_TAG = 'xexplicit';

/** Matches the shows filed under one category. */
export function categoryTag(category: string): string {
  return `c${categoryKey(category)}`;
}

/** A language value that is nothing but letters names a language in every region. */
const ONLY_LETTERS = /^[\p{L}\p{M}]+$/u;

const baseLanguageTag = (base: string) => `l${base}`;

/** Hex, because a tag is one token and dropping the punctuation would make `["en-us"` equal `en-us`. */
const exactLanguageTag = (language: string) => `f${Buffer.from(language).toString('hex')}`;

/**
 * Matches the shows a language filter means: every region of a value that is all letters,
 * and otherwise only shows whose whole stored value is this one.
 * @param language A value from `normalizeLanguage`.
 */
export function languageTag(language: string): string {
  return ONLY_LETTERS.test(language) ? baseLanguageTag(language) : exactLanguageTag(language);
}

/** The `tags` column of one show, each tag a single FTS5 token. */
export function showTags(show: {
  categories: readonly string[];
  explicit: boolean;
  language: string | null;
}): string {
  const tags = [ALL_TAG, show.explicit ? EXPLICIT_TAG : CLEAN_TAG];
  for (const category of show.categories) tags.push(categoryTag(category));
  if (show.language) {
    const base = baseLanguage(show.language);
    if (base) tags.push(baseLanguageTag(base));
    tags.push(exactLanguageTag(show.language));
  }
  return tags.join(' ');
}

/** `show.title_hash`: equal for titles with one {@link titleKey}. `null` for a title without a letter or digit. */
export function titleHash(title: string): number | null {
  return isSearchable(title) ? hash48(titleKey(title)) : null;
}

/** `recommendation.author`: one number per recommending author, and per feed where the author is blank. */
export function authorIdentity(author: string, feedId: number): number {
  return isSearchable(author) ? hash48(foldKey(author)) : -feedId;
}

/**
 * What two addresses of one feed share: no scheme or fragment, the host in lower case, no
 * trailing slash. The query string stays, so a caller also tries the address without it.
 */
export function urlKey(url: string): string {
  let key = url.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const fragment = key.indexOf('#');
  if (fragment !== -1) key = key.slice(0, fragment);
  let end = key.length;
  while (key[end - 1] === '/') end--;
  key = key.slice(0, end);
  const path = key.search(/[/?]/);
  if (path < 0) return key.toLowerCase();
  const tail = key
    .slice(path)
    .replace(/%[\da-f]{2}|[ \u0080-\u{10ffff}]+/giu, (part) =>
      part.startsWith('%') ? part.toUpperCase() : encodeURIComponent(part.toWellFormed()),
    );
  return key.slice(0, path).toLowerCase() + tail;
}

/** `url_key.hash`. A hit is confirmed by comparing {@link urlKey} of both addresses. */
export function urlHash(url: string): number {
  return hash48(urlKey(url));
}

/** A UUID in any spelling, its five groups captured. */
export const UUID =
  /^(?:urn:uuid:)?([0-9a-f]{8})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{12})$/i;

/** `show.guid`: 16 bytes for a UUID in any spelling, else the publisher's text as written. */
export function encodeGuid(guid: string): Uint8Array | string {
  const parts = UUID.exec(guid);
  return parts ? new Uint8Array(Buffer.from(parts.slice(1).join(''), 'hex')) : guid;
}

/** The text of a stored GUID, a UUID in its usual hyphenated lower-case form. */
export function decodeGuid(stored: Uint8Array | string): string {
  if (typeof stored === 'string') return stored;
  return Buffer.from(stored)
    .toString('hex')
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}
