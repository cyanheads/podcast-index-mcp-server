/**
 * @fileoverview Reads a podcast feed (RSS 2.0, RSS 1.0 or Atom) in one lenient
 * pass. Only the elements named in {@link ITEM_FIELDS} and {@link FEED_FIELDS}
 * are ever buffered, so an owner's or author's contact details cannot reach a
 * cache, a result, a log or an error.
 * @module services/feeds/feed-parser
 */

import { hash } from 'node:crypto';
import { decodeXML, escapeText } from 'entities';
import { type Handler, Parser } from 'htmlparser2';
import { HTML_ELEMENTS, oneLine } from '@/services/text/html.js';
import { httpUrl, resolveHttpUrl } from '@/services/text/http-url.js';
import { collapseWhitespace, foldKey } from '@/services/text/normalize.js';
import { notesToMarkdown } from '@/services/text/notes-markdown.js';
import { TooLargeError } from '@/services/text/too-large-error.js';
import { parseDate, parseSeconds } from './dates.js';
import {
  type Audio,
  type Chapter,
  type Credit,
  EPISODE_TYPES,
  type FeedParseResult,
  type Funding,
  type License,
  type Location,
  type ParsedEpisode,
  type ParsedFeed,
  type Soundbite,
  type Trailer,
  type TranscriptLink,
} from './types.js';

/** Elements nested deeper than this are not a feed. */
const MAX_DEPTH = 256;

/** More than any podcast needs: the longest of 4.8 million lists 9,156 episodes. */
const MAX_EPISODES = 50_000;
const MAX_FIELDS_PER_ITEM = 10_000;
const PIECES_PER_JOIN = 10_000;
/** On one element. A feed's root has the most, a few dozen. */
const MAX_ATTRIBUTES = 256;
/** In a title, a name, an address or any other value of one line. Of 27,000 real episodes, the longest has 336. */
const MAX_LINE_CHARS = 10_000;
/**
 * In one episode, its notes included, or in what a show says of itself. Replies repeat a show's
 * credits for each episode. The longest of the same 27,000 has 30,848.
 */
const MAX_RECORD_CHARS = 1_000_000;
/** Longer than any language tag. */
const MAX_LANGUAGE_CHARS = 100;

const ROOTS: ReadonlySet<string> = new Set(['rss', 'rdf:rdf', 'feed', 'atom:feed']);
const ITEM_ELEMENTS: ReadonlySet<string> = new Set(['item', 'entry']);

/** What is kept of a field: its text on one line, its text as HTML, or its attributes alone. */
type FieldKind = 'line' | 'html' | 'attributes';

type FieldKinds = ReadonlyMap<string, FieldKind>;

const NOTES = ['content:encoded', 'description', 'itunes:summary', 'content', 'summary'] as const;

const fieldsOf = (kind: FieldKind, names: readonly string[]) =>
  names.map((name) => [name, kind] as const);

/** Everything read from an item. Names are lowercase, under the conventional prefix. */
const ITEM_FIELDS: FieldKinds = new Map([
  ...fieldsOf(
    'line',
    'dc:date guid id itunes:duration itunes:episode itunes:episodetype itunes:explicit itunes:season itunes:title link podcast:episode podcast:license podcast:location podcast:person podcast:season podcast:soundbite pubdate published title updated'.split(
      ' ',
    ),
  ),
  ...fieldsOf('html', [...NOTES, 'itunes:subtitle']),
  ...fieldsOf('line', ['podcast:txt']),
  ...fieldsOf(
    'attributes',
    'enclosure itunes:image podcast:chapters podcast:transcript psc:chapters'.split(' '),
  ),
]);

/** Everything read from the channel, or from the root of an Atom feed. */
const FEED_FIELDS: FieldKinds = new Map([
  ...fieldsOf('html', NOTES),
  ...fieldsOf('line', ['itunes:type', 'podcast:txt']),
  ...fieldsOf(
    'line',
    'dc:language itunes:new-feed-url itunes:title language podcast:funding podcast:license podcast:location podcast:medium podcast:person podcast:trailer title'.split(
      ' ',
    ),
  ),
  ...fieldsOf('attributes', ['atom:link', 'link']),
]);

const NO_FIELDS: FieldKinds = new Map();

/** The conventional prefix of each namespace, whose URI is compared by {@link namespaceKey}. */
const PREFIX_BY_NAMESPACE: ReadonlyMap<string, string> = new Map([
  ['www.itunes.com/dtds/podcast-1.0.dtd', 'itunes'],
  ['podcastindex.org/namespace/1.0', 'podcast'],
  ['github.com/podcastindex-org/podcast-namespace/blob/main/docs/1.0.md', 'podcast'],
  ['purl.org/rss/1.0/modules/content', 'content'],
  ['purl.org/dc/elements/1.1', 'dc'],
  ['podlove.org/simple-chapters', 'psc'],
  ['www.w3.org/2005/atom', 'atom'],
  ['www.w3.org/1999/02/22-rdf-syntax-ns#', 'rdf'],
  ['www.w3.org/1999/xhtml', ''],
  ['purl.org/rss/1.0', ''],
]);
const CONVENTIONAL_PREFIXES: ReadonlySet<string> = new Set(PREFIX_BY_NAMESPACE.values());

/** One captured element. */
interface Field {
  /** Names are lowercase. Values are as written, so they are read with {@link attribute}. */
  attributes: Readonly<Record<string, string>>;
  text: string;
}
/** The captured elements of a channel or item by name, each list in document order. */
type Fields = Map<string, Field[]>;

/** The field being captured. */
interface Capture extends Field {
  depth: number;
  /** Depth of the nested element whose content is being skipped. */
  hiddenDepth?: number | undefined;
  /** Whether its own text is plain text, as an Atom field of type `text` holds. */
  isPlain: boolean;
  kind: FieldKind;
  name: string;
  /** What follows `text`, not joined to it yet. */
  pieces: string[];
}

/** Adds to the text of a capture, which is joined every {@link PIECES_PER_JOIN} pieces. */
function append(capture: Capture, piece: string): void {
  if (capture.pieces.push(piece) === PIECES_PER_JOIN) joinPieces(capture);
}

function joinPieces(capture: Capture): string {
  capture.text += capture.pieces.join('');
  capture.pieces = [];
  return capture.text;
}

/** The root, a channel or an item: an element whose children are fields. */
interface Container {
  /**
   * The depth its fields open at. It is deeper than its first field's while a
   * field with no end tag is still open around the later ones.
   */
  childDepth: number;
  depth: number;
  fieldCount: number;
  fieldKinds: FieldKinds;
  fields: Fields;
  parent?: Container;
}

/**
 * Parses a decoded feed document. A failure is `truncated` when the document
 * ended inside its root element, `not_a_feed` when the root is not that of a
 * feed, and `too_large` past any of the limits above. A malformed feed is read as far
 * as its structure allows.
 * @param baseUrl The fetched page's final URL, used to resolve relative `rel="next"` links.
 */
export function parseFeed(xml: string, baseUrl?: string): FeedParseResult {
  const reader = new FeedReader(baseUrl);
  try {
    // The root's end tag has to turn up in `write`: `end()` would only imply the missing ones.
    new Parser(reader, {
      decodeEntities: false,
      lowerCaseAttributeNames: true,
      lowerCaseTags: true,
      xmlMode: true,
    }).write(xml);
    return reader.finish();
  } catch (error) {
    if (error instanceof TooLargeError) return { ok: false, reason: 'too_large' };
    throw error;
  }
}

/**
 * Follows the parser's position, captures fields, and turns each item into an
 * episode as it ends.
 */
class FeedReader implements Partial<Handler> {
  readonly #baseUrl: string | undefined;
  readonly #episodes: ParsedEpisode[] = [];
  readonly #feedFields: Fields = new Map();
  #container: Container = {
    childDepth: 2,
    depth: 1,
    fieldCount: 0,
    fieldKinds: NO_FIELDS,
    fields: new Map(),
  };
  /** Of the element whose start tag is being read. */
  #attributeCount = 0;
  #capture: Capture | undefined;
  #inCdata = false;
  #isAtom = false;
  /** Resolved names of the open elements. */
  readonly #open: string[] = [];
  #outcome: 'complete' | 'not_a_feed' | undefined;
  #parser: Parser | undefined;

  /** The conventional prefix each prefix in scope stands for. */
  readonly #prefixes = new Map<string, string>(
    [...CONVENTIONAL_PREFIXES].map((prefix) => [prefix, prefix]),
  );
  /** What each declaration in scope replaced, undone as its element ends. */
  readonly #replaced: { depth: number; meaning: string | undefined; prefix: string }[] = [];

  constructor(baseUrl?: string) {
    this.#baseUrl = baseUrl;
  }

  onparserinit(parser: Parser): void {
    this.#parser = parser;
  }

  finish(): FeedParseResult {
    if (this.#outcome === 'complete') {
      numberRepeats(this.#episodes);
      const show = toShow(this.#feedFields, this.#baseUrl);
      checkSize(show);
      return { feed: { ...show, episodes: this.#episodes }, ok: true };
    }
    const isCut = this.#open.length > 0;
    return { ok: false, reason: this.#outcome ?? (isCut ? 'truncated' : 'not_a_feed') };
  }

  /** Called before the parser keeps the attribute, so an element is given up while it is still small. */
  onattribute(): void {
    if (++this.#attributeCount > MAX_ATTRIBUTES) throw new TooLargeError();
  }

  onopentag(tag: string, attributes: Record<string, string>): void {
    this.#attributeCount = 0;
    if (this.#outcome) return;
    const depth = this.#open.length + 1;
    this.#declareNamespaces(attributes, depth);
    const name = this.#resolve(tag);
    if (depth === 1 ? !ROOTS.has(name) : depth > MAX_DEPTH) {
      this.#stop('not_a_feed');
      return;
    }
    this.#open.push(name);
    if (depth === 1) this.#openRoot(name, attributes);
    else this.#openElement(name, attributes, depth);
  }

  ontext(text: string): void {
    const capture = this.#capture;
    if (!capture || capture.hiddenDepth !== undefined || capture.kind === 'attributes') return;
    // Text of nested markup is already escaped the way HTML needs it.
    const isEscaped =
      capture.kind === 'html' && (capture.isPlain || this.#open.length > capture.depth);
    if (this.#inCdata) append(capture, isEscaped ? escapeText(text) : text);
    else append(capture, isEscaped ? text : decodeXML(text));
  }

  oncdatastart(): void {
    this.#inCdata = true;
  }

  oncdataend(): void {
    this.#inCdata = false;
  }

  onclosetag(): void {
    if (this.#outcome) return;
    const depth = this.#open.length;
    const name = this.#open.pop() ?? '';
    for (let last = this.#replaced.at(-1); last?.depth === depth; last = this.#replaced.at(-1)) {
      this.#setPrefix(last.prefix, last.meaning);
      this.#replaced.pop();
    }
    if (this.#capture) this.#closeInCapture(this.#capture, name, depth);
    if (depth === this.#container.depth) this.#leaveContainer();
    if (depth === 1) this.#stop('complete');
    else if (depth < this.#container.childDepth) this.#container.childDepth = depth;
  }

  #stop(outcome: 'complete' | 'not_a_feed'): void {
    this.#outcome = outcome;
    this.#parser?.pause();
  }

  // Namespaces

  #declareNamespaces(attributes: Record<string, string>, depth: number): void {
    for (const name of Object.keys(attributes)) {
      if (!name.startsWith('xmlns') || (name.length > 5 && name[5] !== ':')) continue;
      const prefix = name.slice(6);
      const known = PREFIX_BY_NAMESPACE.get(namespaceKey(attributes[name] ?? ''));
      let meaning = known ?? (CONVENTIONAL_PREFIXES.has(prefix) ? prefix : undefined);
      // The elements of a feed and of its notes have no prefix, whatever default they are under.
      if (prefix === '' && (depth === 1 || meaning === 'atom')) meaning = '';
      this.#replaced.push({ depth, meaning: this.#prefixes.get(prefix), prefix });
      this.#setPrefix(prefix, meaning);
    }
  }

  /** One that means nothing is not kept. */
  #setPrefix(prefix: string, meaning: string | undefined): void {
    if (meaning === undefined) this.#prefixes.delete(prefix);
    else this.#prefixes.set(prefix, meaning);
  }

  /** The name under its conventional prefix, or as written when its prefix means nothing here. */
  #resolve(tag: string): string {
    const colon = tag.indexOf(':');
    const prefix = colon < 0 ? '' : tag.slice(0, colon);
    let meaning = this.#prefixes.get(prefix);
    if (meaning === 'atom' && this.#isAtom) meaning = '';
    if (meaning === undefined || meaning === prefix) return tag;
    const local = tag.slice(colon + 1);
    return meaning === '' ? local : `${meaning}:${local}`;
  }

  // Structure

  #openRoot(name: string, attributes: Record<string, string>): void {
    this.#isAtom = name.endsWith('feed');
    if (!this.#isAtom) return;
    this.#container.fieldKinds = FEED_FIELDS;
    this.#container.fields = this.#feedFields;
    const language = attributes['xml:lang'];
    if (language) this.#feedFields.set('language', [{ attributes: {}, text: language }]);
  }

  #openElement(name: string, attributes: Record<string, string>, depth: number): void {
    // Never capture verification text, even inside a description or a malformed field.
    if (
      name === 'podcast:txt' &&
      (this.#capture || keyword(decodeXML(attributes.purpose ?? '')) !== 'ai-content')
    ) {
      if (this.#capture) this.#capture.hiddenDepth ??= depth;
      return;
    }
    if (this.#capture) {
      if (!this.#endsCapture(this.#capture, name, depth)) {
        this.#openInCapture(this.#capture, name, attributes, depth);
        return;
      }
      this.#store(this.#capture);
      this.#container.childDepth = depth;
    }
    if (depth !== this.#container.childDepth) return;

    const kind = this.#container.fieldKinds.get(name);
    if (kind) {
      const isPlain = attributes.type?.trim().toLowerCase() === 'text';
      this.#capture = { attributes, depth, isPlain, kind, name, pieces: [], text: '' };
    } else if (ITEM_ELEMENTS.has(name)) {
      if (this.#container.fieldKinds === ITEM_FIELDS) {
        // The item before has no end tag.
        this.#leaveContainer();
        this.#container.childDepth = depth;
      }
      this.#enterContainer(depth, ITEM_FIELDS, new Map());
    } else if (name === 'channel' && this.#container.fieldKinds === NO_FIELDS) {
      this.#enterContainer(depth, FEED_FIELDS, this.#feedFields);
    }
  }

  #enterContainer(depth: number, kinds: FieldKinds, fields: Fields): void {
    this.#container = {
      childDepth: depth + 1,
      depth,
      fieldCount: 0,
      fieldKinds: kinds,
      fields,
      parent: this.#container,
    };
  }

  #leaveContainer(): void {
    const { fieldKinds: kinds, fields, parent } = this.#container;
    // An item without a single field is not an episode.
    if (kinds === ITEM_FIELDS && fields.size > 0) {
      if (this.#episodes.length === MAX_EPISODES) throw new TooLargeError();
      const episode = toEpisode(fields);
      checkSize(episode);
      this.#episodes.push(episode);
    }
    if (parent) this.#container = parent;
  }

  // Captures

  /**
   * Whether an element opening inside a capture is a field or item of its own,
   * so the captured one is missing its end tag. A name HTML also uses counts
   * only directly inside it.
   */
  #endsCapture(capture: Capture, name: string, depth: number): boolean {
    if (capture.hiddenDepth !== undefined) return false;
    if (!ITEM_ELEMENTS.has(name) && !this.#container.fieldKinds.has(name)) return false;
    return depth === capture.depth + 1 || !HTML_ELEMENTS.has(name);
  }

  /**
   * Writes the tag of nested HTML back out for the notes, and keeps each chapter of a
   * `psc:chapters` list as a field of the item. Anything else nested is skipped whole.
   */
  #openInCapture(
    capture: Capture,
    name: string,
    attributes: Record<string, string>,
    depth: number,
  ): void {
    if (capture.hiddenDepth !== undefined) return;
    if (name === 'psc:chapter' && capture.name === 'psc:chapters') {
      this.#addField(name, { attributes, text: '' });
    } else if (!HTML_ELEMENTS.has(name)) {
      capture.hiddenDepth = depth;
    } else if (capture.kind === 'html') {
      append(capture, `<${name}`);
      for (const [key, value] of Object.entries(attributes)) {
        append(capture, ` ${key}="${value.replaceAll('"', '&quot;')}"`);
      }
      append(capture, '>');
    }
  }

  #closeInCapture(capture: Capture, name: string, depth: number): void {
    if (depth === capture.depth) this.#store(capture);
    else if (capture.hiddenDepth === undefined) {
      if (capture.kind === 'html') append(capture, `</${name}>`);
    } else if (capture.hiddenDepth === depth) capture.hiddenDepth = undefined;
  }

  #store(capture: Capture): void {
    const { attributes, name } = capture;
    this.#addField(name, { attributes, text: joinPieces(capture) });
    this.#capture = undefined;
  }

  #addField(name: string, field: Field): void {
    const { fields } = this.#container;
    if (++this.#container.fieldCount > MAX_FIELDS_PER_ITEM) throw new TooLargeError();
    const sameName = fields.get(name);
    if (sameName) sameName.push(field);
    else fields.set(name, [field]);
  }
}

/** A namespace URI without the case, scheme and trailing slash that feeds vary. */
function namespaceKey(uri: string): string {
  return uri
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/$/, '');
}

/**
 * Makes the IDs unique. Feeds list the newest episode first, so counting from
 * the bottom leaves an ID already handed out unchanged when a copy is added.
 */
function numberRepeats(episodes: readonly ParsedEpisode[]): void {
  const taken = new Set(episodes.map((episode) => episode.id));
  const copies = new Map<string, number>();
  for (const episode of episodes.toReversed()) {
    const { id } = episode;
    let copy = copies.get(id);
    if (copy !== undefined) {
      do episode.id = `${id}#${++copy}`;
      while (taken.has(episode.id));
      taken.add(episode.id);
    }
    copies.set(id, copy ?? 1);
  }
}

/** What a feed says of the show, apart from its episodes. */
type ParsedShow = Omit<ParsedFeed, 'episodes'>;

/**
 * Measures the values that are kept, not the source: a picture written into the notes or into
 * the address of the artwork can be of any size, and is dropped.
 * @throws {TooLargeError} When a line, or all of it together, is over its limit.
 */
function checkSize({
  notes = '',
  description = '',
  ...values
}: Partial<ParsedEpisode & ParsedShow>): void {
  let total = notes.length + description.length;
  const measure = (value: unknown): void => {
    if (typeof value === 'string') {
      total += value.length;
      if (value.length > MAX_LINE_CHARS) throw new TooLargeError();
    } else if (typeof value === 'object' && value !== null) {
      for (const inner of Object.values(value)) measure(inner);
    }
  };
  measure(values);
  if (total > MAX_RECORD_CHARS) throw new TooLargeError();
}

// Fields to values. One that is missing or unreadable is left out.

function toShow(fields: Fields, baseUrl?: string): ParsedShow {
  const aiContent = aiContentOf(fields);
  const description = notesOf(fields);
  const showType = firstOf(fields, ['itunes:type'], ({ text }) => {
    const type = keyword(text);
    return type === 'serial' || type === 'episodic' ? type : undefined;
  });
  const title = lineOf(fields, ['title', 'itunes:title']);
  const language = firstOf(fields, ['language', 'dc:language'], ({ text }) => toLanguage(text));
  const license = firstOf(fields, ['podcast:license'], toLicense);
  const location = locationOf(fields);
  const medium = lineOf(fields, ['podcast:medium']);
  const newFeedUrl = firstOf(fields, ['itunes:new-feed-url'], ({ text }) => httpUrl(text));
  const nextPageUrl = firstOf(fields, ['atom:link', 'link'], (field) =>
    toNextPageUrl(field, baseUrl),
  );
  return {
    funding: allOf(fields, 'podcast:funding', toFunding),
    people: allOf(fields, 'podcast:person', toCredit),
    trailers: allOf(fields, 'podcast:trailer', toTrailer),
    ...(aiContent !== undefined && { aiContent }),
    ...(description && { description }),
    ...(showType && { showType }),
    ...(title && { title }),
    ...(language && { language }),
    ...(license && { license }),
    ...(location && { location }),
    ...(medium && { medium }),
    ...(newFeedUrl && { newFeedUrl }),
    ...(nextPageUrl && { nextPageUrl }),
  };
}

/** Channel-level `rel="next"` link, per RFC 5005 / RFC 5988 (space-separated, case-insensitive). */
function toNextPageUrl(field: Field, baseUrl?: string): string | undefined {
  const rels = attribute(field, 'rel').trim().toLowerCase().split(/\s+/);
  if (!rels.includes('next')) return;
  return resolveHttpUrl(attribute(field, 'href'), baseUrl);
}

function toEpisode(fields: Fields): ParsedEpisode {
  const aiContent = aiContentOf(fields);
  const audio = audioOf(fields);
  const chapters = allOf(fields, 'psc:chapter', toChapter);
  const chaptersUrl = firstOf(fields, ['podcast:chapters'], linkedUrl);
  // Feeds write a length of 0 for "unknown".
  const durationS = firstOf(fields, ['itunes:duration'], ({ text }) => parseSeconds(text));
  const explicit = firstOf(fields, ['itunes:explicit'], ({ text }) => EXPLICIT.get(keyword(text)));
  const imageUrl = firstOf(fields, ['itunes:image'], linkedUrl);
  const license = firstOf(fields, ['podcast:license'], toLicense);
  const location = locationOf(fields);
  const number = firstOf(fields, ['itunes:episode', 'podcast:episode'], ({ text }) =>
    toNumber(text, /^\d{1,9}(?:\.\d{1,9})?$/),
  );
  const pageUrl = firstOf(fields, ['link'], toPageUrl);
  const publishedMs = firstOf(fields, ['pubdate', 'published', 'dc:date', 'updated'], ({ text }) =>
    parseDate(text),
  );
  const season = firstOf(fields, ['itunes:season', 'podcast:season'], ({ text }) =>
    toNumber(text, /^\d{1,9}$/),
  );
  const title = lineOf(fields, ['title', 'itunes:title']);
  const notes = notesOf(fields) ?? subtitleOf(fields, title);
  const type = firstOf(fields, ['itunes:episodetype'], ({ text }) =>
    EPISODE_TYPES.find((type) => type === keyword(text)),
  );

  // An entity left in a GUID is part of it, so it is not decoded as `oneLine` would.
  const id =
    firstOf(fields, ['guid', 'id'], ({ text }) => collapseWhitespace(text)) ||
    collapseWhitespace(audio?.url ?? pageUrl ?? '') ||
    `item-${hash('sha256', `${title ?? ''}\n${publishedMs ?? ''}`).slice(0, 16)}`;

  return {
    id,
    people: allOf(fields, 'podcast:person', toCredit),
    soundbites: allOf(fields, 'podcast:soundbite', toSoundbite),
    transcripts: allOf(fields, 'podcast:transcript', toTranscriptLink),
    ...(aiContent !== undefined && { aiContent }),
    ...(audio && { audio }),
    ...(chapters.length > 0 && { chapters: chapters.sort((a, b) => a.startS - b.startS) }),
    ...(chaptersUrl && { chaptersUrl }),
    ...(durationS && { durationS }),
    ...(explicit !== undefined && { explicit }),
    ...(imageUrl && { imageUrl }),
    ...(license && { license }),
    ...(location && { location }),
    ...(notes && { notes }),
    ...(number !== undefined && { number }),
    ...(pageUrl && { pageUrl }),
    ...(publishedMs !== undefined && { publishedMs }),
    ...(season !== undefined && { season }),
    ...(title && { title }),
    ...(type && { type }),
  };
}

/** The first value that can be read, trying the names in order. An empty string counts as unreadable. */
function firstOf<T>(
  fields: Fields,
  names: readonly string[],
  read: (field: Field) => T | undefined,
): T | undefined {
  for (const name of names) {
    for (const field of fields.get(name) ?? []) {
      const value = read(field);
      if (value !== undefined && value !== '') return value;
    }
  }
  return;
}

function lineOf(fields: Fields, names: readonly string[]): string | undefined {
  return firstOf(fields, names, ({ text }) => oneLine(text));
}

/** Every value of one name that can be read. */
function allOf<T>(fields: Fields, name: string, read: (field: Field) => T | undefined): T[] {
  return (fields.get(name) ?? []).map(read).filter((value) => value !== undefined);
}

function attribute({ attributes }: Field, name: string): string {
  return decodeXML(attributes[name] ?? '');
}

/** `text` as one of a fixed set of values, which feeds write in any case. */
function keyword(text: string): string {
  return text.trim().toLowerCase();
}

function toNumber(text: string, pattern: RegExp): number | undefined {
  const digits = text.trim();
  return pattern.test(digits) ? Number(digits) : undefined;
}

function toLanguage(text: string): string | undefined {
  const language = oneLine(text);
  return language.length > MAX_LANGUAGE_CHARS ? undefined : language;
}

const EXPLICIT: ReadonlyMap<string, boolean> = new Map([
  ['true', true],
  ['yes', true],
  ['explicit', true],
  ['false', false],
  ['no', false],
  ['clean', false],
]);

/** The address in `url`, or in `href`, which some hosts write in its place. */
function linkedUrl(field: Field): string | undefined {
  return httpUrl(attribute(field, 'url') || attribute(field, 'href'));
}

/** The page of an RSS `link`, or of an Atom one that is not for another purpose. */
function toPageUrl(field: Field): string | undefined {
  const href = attribute(field, 'href');
  const isPage = ['', 'alternate'].includes(keyword(attribute(field, 'rel')));
  return isPage ? httpUrl(href || field.text) : undefined;
}

/** The first audio or video enclosure, else the first that is not an image. */
function audioOf(fields: Fields): Audio | undefined {
  const links = (fields.get('link') ?? []).filter(
    (field) => keyword(attribute(field, 'rel')) === 'enclosure',
  );
  let other: Audio | undefined;
  for (const field of [...(fields.get('enclosure') ?? []), ...links]) {
    const url = linkedUrl(field);
    const type = oneLine(attribute(field, 'type'));
    if (!url || /^image\//i.test(type)) continue;
    const sizeBytes = toNumber(attribute(field, 'length'), /^\d{1,15}$/);
    const audio: Audio = { url, ...(type && { type }), ...(sizeBytes && { sizeBytes }) };
    if (/^(?:audio|video)\//i.test(type)) return audio;
    other ??= audio;
  }
  return other;
}

function aiContentOf(fields: Fields): boolean | undefined {
  return firstOf(fields, ['podcast:txt'], ({ text }) => {
    const value = keyword(text);
    if (value === 'true' || value === 'false') return value === 'true';
    return;
  });
}

function subtitleOf(fields: Fields, title: string | undefined): string | undefined {
  const subtitle = firstOf(fields, ['itunes:subtitle'], ({ text }) => notesToMarkdown(text));
  if (!title || !subtitle) return subtitle;
  const folded = foldKey(title);
  const repeatsTitle = folded ? folded === foldKey(subtitle) : title === subtitle;
  return repeatsTitle ? undefined : subtitle;
}

/**
 * The longest description that shows anything, since publishers put an
 * excerpt or a bare tracking image in some of the elements.
 */
function notesOf(fields: Fields): string | undefined {
  const versions = NOTES.flatMap((name) => fields.get(name) ?? [])
    .map(({ text }) => text.trim())
    .sort((a, b) => b.length - a.length);
  for (const version of versions) {
    const notes = notesToMarkdown(version);
    if (notes) return notes;
  }
  return;
}

/** What the show or episode is about, else where it was made. */
function locationOf(fields: Fields): Location | undefined {
  const names = ['podcast:location'];
  return (
    firstOf(fields, names, (field) =>
      keyword(attribute(field, 'rel')) === 'creator' ? undefined : toLocation(field),
    ) ?? firstOf(fields, names, toLocation)
  );
}

function toLocation(field: Field): Location | undefined {
  const name = oneLine(field.text);
  const geo = oneLine(attribute(field, 'geo'));
  const osm = oneLine(attribute(field, 'osm'));
  if (!name && !geo && !osm) return;
  return { ...(name && { name }), ...(geo && { geo }), ...(osm && { osm }) };
}

function toLicense(field: Field): License | undefined {
  const text = oneLine(field.text);
  const url = linkedUrl(field);
  if (!text && !url) return;
  return { ...(text && { text }), ...(url && { url }) };
}

function toCredit(field: Field): Credit | undefined {
  const name = oneLine(field.text);
  if (!name) return;
  const role = oneLine(attribute(field, 'role')).toLowerCase();
  const link = linkedUrl(field);
  return { name, ...(role && { role }), ...(link && { link }) };
}

function toFunding(field: Field): Funding | undefined {
  const url = linkedUrl(field);
  if (!url) return;
  const text = oneLine(field.text);
  return { url, ...(text && { text }) };
}

function toTrailer(field: Field): Trailer | undefined {
  const url = linkedUrl(field);
  if (!url) return;
  const title = oneLine(field.text);
  const publishedMs = parseDate(attribute(field, 'pubdate'));
  return { url, ...(title && { title }), ...(publishedMs !== undefined && { publishedMs }) };
}

function toTranscriptLink(field: Field): TranscriptLink | undefined {
  const url = linkedUrl(field);
  if (!url) return;
  const type = oneLine(attribute(field, 'type'));
  const language = toLanguage(attribute(field, 'language'));
  return { url, ...(type && { type }), ...(language && { language }) };
}

/** One `psc:chapter` of Podlove Simple Chapters. */
function toChapter(field: Field): Chapter | undefined {
  const startS = parseSeconds(attribute(field, 'start'));
  if (startS === undefined) return;
  const title = oneLine(attribute(field, 'title'));
  const url = httpUrl(attribute(field, 'href'));
  return { startS, ...(title && { title }), ...(url && { url }) };
}

function toSoundbite(field: Field): Soundbite | undefined {
  const startS = parseSeconds(attribute(field, 'starttime'));
  if (startS === undefined) return;
  const durationS = parseSeconds(attribute(field, 'duration'));
  const title = oneLine(field.text);
  return { startS, ...(durationS && { durationS }), ...(title && { title }) };
}
