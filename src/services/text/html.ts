/**
 * @fileoverview Reading publishers' HTML: the elements it is written in, and one pass over its
 * tags and text, which show notes, catalog descriptions and HTML transcripts share.
 * @module services/text/html
 */

import { decodeHTMLStrict } from 'entities';
import { Tokenizer } from 'htmlparser2';
import { cleanLines, collapseWhitespace } from './normalize.js';

/** Line breaks a block element puts before and after itself: 1 starts a line, 2 a paragraph. */
export const BLOCK_BREAKS: ReadonlyMap<string, 1 | 2> = new Map([
  ...'address article aside caption center dd details div dt fieldset figcaption footer form header main nav section summary tr'
    .split(' ')
    .map((name) => [name, 1] as const),
  ...'dl figure p table'.split(' ').map((name) => [name, 2] as const),
]);

/** Block elements the Markdown writer handles by name, and the line break. */
const NAMED_BREAKS = 'blockquote br h1 h2 h3 h4 h5 h6 hr li ol pre ul'.split(' ');

/** Elements a browser shows no text of. */
const HIDDEN: ReadonlySet<string> = new Set(
  'audio head iframe noscript object script style svg template title video'.split(' '),
);

const INLINE =
  'a abbr b big button cite code del dfn em font i img ins kbd label mark q s samp small span strike strong sub sup tbody td tfoot th thead time tt u var wbr'.split(
    ' ',
  );

/** The HTML elements show notes are written in. */
export const HTML_ELEMENTS: ReadonlySet<string> = new Set([
  ...BLOCK_BREAKS.keys(),
  ...NAMED_BREAKS,
  ...HIDDEN,
  ...INLINE,
]);

const tagPattern = (names: Iterable<string>) =>
  new RegExp(`</?(?:${[...names].join('|')})(?=[\\s/>])`, 'i');
const ANY_TAG = tagPattern(HTML_ELEMENTS);
/** Matches a tag that puts a line break into the text. */
export const BREAKING_TAG = tagPattern([...BLOCK_BREAKS.keys(), ...NAMED_BREAKS]);

/** Whether text holds at least one tag that notes are written with. */
export function isHtml(text: string): boolean {
  return ANY_TAG.test(text);
}

/** `text` with its entities decoded. They can stand for control characters, which are dropped only now. */
export function decodeText(text: string): string {
  return cleanLines(decodeHTMLStrict(text));
}

/** `text` as a single trimmed line, with any HTML entity left in it decoded. */
export function oneLine(text: string): string {
  return collapseWhitespace(text.includes('&') ? decodeHTMLStrict(text) : text);
}

/** What {@link scanHtml} reports. Names are lowercase, and entities are decoded. */
export interface HtmlEvents {
  close(name: string): void;
  /** `attributes` holds only those in {@link READ_ATTRIBUTES}. */
  open(name: string, attributes: ReadonlyMap<string, string>): void;
  text(text: string): void;
}

const READ_ATTRIBUTES: ReadonlySet<string> = new Set([
  'alt',
  'data-t',
  'height',
  'href',
  'src',
  'start',
  'width',
]);

/** Elements whose content the tokenizer reads as text up to their end tag. */
const RAW_TEXT = 'iframe|noembed|noframes|plaintext|script|style|textarea|title|xmp';
const RAW_TEXT_START = new RegExp(`<(${RAW_TEXT})(?=[\\s/>])`, 'gi');
const RAW_TEXT_END = new RegExp(`</(${RAW_TEXT})`, 'gi');

/**
 * Renames each raw-text tag with no end tag ahead to one that means nothing. The tokenizer
 * would read everything after it as text, tags included, and the links there would be lost.
 */
function openRawText(html: string): string {
  const lastEnd = new Map<string, number>();
  for (const end of html.matchAll(RAW_TEXT_END)) {
    lastEnd.set((end[1] as string).toLowerCase(), end.index);
  }
  return html.replace(RAW_TEXT_START, (tag, name: string, at: number) =>
    at < (lastEnd.get(name.toLowerCase()) ?? -1) ? tag : '<unclosed',
  );
}

/**
 * Reports the tags and text of `html` in order, leaving out what a browser
 * does not show. It drives the tokenizer directly and keeps no stack of open
 * elements, so tags are reported as written, unbalanced ones included.
 */
export function scanHtml(source: string, events: HtmlEvents): void {
  const html = openRawText(source);
  let tag = '';
  let attribute = '';
  let value = '';
  /** Of the current tag; reused, since a consumer reads it during the event. */
  const attributes = new Map<string, string>();
  /** Events that begin before this index are inside a hidden element. */
  let visibleFrom = 0;
  /** Hidden elements with no end tag ahead. They hide nothing, or the rest of the notes would be lost. */
  const unclosed = new Set<string>();

  const opened = (end: number) => {
    if (end < visibleFrom) return;
    if (HIDDEN.has(tag) && !unclosed.has(tag)) {
      const endTag = new RegExp(`</${tag}`, 'gi');
      endTag.lastIndex = end;
      const match = endTag.exec(html);
      if (match) visibleFrom = match.index;
      else unclosed.add(tag);
      return;
    }
    events.open(tag, attributes);
  };
  const ignored = () => {};

  const tokenizer = new Tokenizer(
    { decodeEntities: false, recognizeSelfClosing: true },
    {
      onattribdata(start, end) {
        if (READ_ATTRIBUTES.has(attribute)) value += html.slice(start, end);
      },
      onattribend() {
        if (READ_ATTRIBUTES.has(attribute) && !attributes.has(attribute)) {
          attributes.set(attribute, decodeText(value));
        }
        value = '';
      },
      onattribentity: ignored,
      onattribname(start, end) {
        attribute = html.slice(start, end).toLowerCase();
      },
      oncdata: ignored,
      onclosetag(start, end) {
        if (start >= visibleFrom) events.close(html.slice(start, end).toLowerCase());
      },
      oncomment: ignored,
      ondeclaration: ignored,
      onend: ignored,
      onopentagend: opened,
      onopentagname(start, end) {
        tag = html.slice(start, end).toLowerCase();
        attributes.clear();
      },
      onprocessinginstruction: ignored,
      onselfclosingtag(end) {
        // `<i class="icon"/>` is empty wherever feeds use it, whatever HTML says.
        if (end < visibleFrom || HIDDEN.has(tag)) return;
        events.open(tag, attributes);
        events.close(tag);
      },
      ontext(start, end) {
        if (start >= visibleFrom) events.text(decodeText(html.slice(start, end)));
      },
      ontextentity: ignored,
    },
  );
  tokenizer.write(html);
  tokenizer.end();
}
