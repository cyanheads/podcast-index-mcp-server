/**
 * @fileoverview Converts a publisher's show notes from HTML to CommonMark, and
 * holds the HTML scanner HTML transcripts share. Links, images, lists,
 * headings, emphasis, quotes, code and line breaks convert; everything else
 * keeps its text, and text that looks like Markdown is escaped.
 * @module src/services/feeds/notes-markdown
 */

import { decodeHTMLStrict } from 'entities';
import { Tokenizer } from 'htmlparser2';
import { httpUrl } from './decode.js';

/** Line breaks a block element puts before and after itself: 1 starts a line, 2 a paragraph. */
const BLOCK_BREAKS: ReadonlyMap<string, 1 | 2> = new Map([
  ...'address article aside caption center dd details div dt fieldset figcaption footer form header main nav section summary tr'
    .split(' ')
    .map((name) => [name, 1] as const),
  ...'dl figure p table'.split(' ').map((name) => [name, 2] as const),
]);

/** Block elements the writer handles by name, and the line break. */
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
const BREAKING_TAG = tagPattern([...BLOCK_BREAKS.keys(), ...NAMED_BREAKS]);

/** Whether text holds at least one tag that notes are written with. */
export function isHtml(text: string): boolean {
  return ANY_TAG.test(text);
}

/**
 * Show notes as Markdown; an empty string when they hold nothing visible.
 *
 * Notes without a tag are plain text, whose line breaks are kept. So are the
 * line breaks of notes whose tags are all inline, since nothing else in them
 * separates the lines. In other HTML a line break is a space, except that a
 * blank line starts a paragraph, as in WordPress source.
 *
 * Time and memory are linear in `html`: the writer appends to a list and never
 * rescans it.
 */
export function notesToMarkdown(html: string): string {
  const source = html.replace(/\r\n?|[\u{85}\u{2028}\u{2029}]/gu, '\n');
  const writer = new MarkdownWriter(!BREAKING_TAG.test(source));
  if (isHtml(source)) scanHtml(source, writer);
  else writer.text(decodeHTMLStrict(source));
  return writer.finish();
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
 * does not show. It drives the tokenizer directly because `Parser` keeps a
 * stack of open elements that costs time in proportion to its depth, so deeply
 * nested input would be quadratic. Tags are therefore reported as written,
 * unbalanced ones included.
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
          attributes.set(attribute, decodeHTMLStrict(value));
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
        if (start >= visibleFrom) events.text(decodeHTMLStrict(html.slice(start, end)));
      },
      ontextentity: ignored,
    },
  );
  tokenizer.write(html);
  tokenizer.end();
}

type Style = 'bold' | 'italic';
const STYLE_MARKS = { bold: '**', italic: '*' } as const satisfies Record<Style, string>;
const STYLES: readonly Style[] = ['bold', 'italic'];
const STYLE_TAGS: ReadonlyMap<string, Style> = new Map([
  ['b', 'bold'],
  ['strong', 'bold'],
  ['em', 'italic'],
  ['i', 'italic'],
]);
const CODE_TAGS: ReadonlySet<string> = new Set(['code', 'kbd', 'samp', 'tt']);

/** A list or quote around the current position. */
interface Container {
  /** Whether an item of the list, or a line of the quote, has been written. */
  begun: boolean;
  kind: 'list' | 'quote';
  /** The list marker owed to the next line. */
  marker?: string | undefined;
  /** The number of the next item; `undefined` for a bullet list. */
  number?: number | undefined;
  /** What a line inside starts with: the width of the item's marker, or `> `. */
  prefix: string;
  /**
   * Set on a list made for an `<li>` outside any. No end tag closes it, so once
   * its item has ended, it ends with the next thing that is not another item.
   */
  stray?: 'open' | 'ended';
}

/** An `<a>` to an http(s) address. */
interface Link {
  /** Index in the output of its `[`, while it is being written. */
  at?: number | undefined;
  /** Styles below this index of the open ones began outside it. */
  base: number;
  /** Its text so far, to tell an address linked to itself. */
  label: string;
  /** The styles in force where it began. */
  outer: ReadonlySet<Style>;
  /** Written and closed. A link ends with its paragraph; any text it has left is plain. */
  spent: boolean;
  url: string;
}

/**
 * Lists and quotes nested deeper than this are written at this depth. Each
 * level adds to every line's prefix, so the cap keeps output linear in input.
 */
const MAX_CONTAINERS = 6;

/** Whitespace HTML collapses, and the no-break space notes use as padding. */
const COLLAPSIBLE = /[ \t\n\f\u{A0}]+/gu;
const BLANK_LINE = /\n[ \t\f\u{A0}]*\n[ \t\n\f\u{A0}]*/u;

/**
 * Builds the Markdown piece by piece. Breaks, spaces and style changes are
 * held in fields until visible text follows, so none of them trails, doubles
 * or needs to be taken back.
 */
class MarkdownWriter implements HtmlEvents {
  readonly #out: string[] = [];
  readonly #containers: Container[] = [];
  /** Lists and quotes opened past {@link MAX_CONTAINERS}. */
  #flattened = 0;
  /** The break owed before the next text: 1 a line break, 2 a paragraph. */
  #break: 0 | 1 | 2 = 2;
  #space = false;
  /** The last character of text written on the current line, `''` at its start. */
  #last = '';
  #heading = 0;
  #headingBegun = false;
  /** Text since the last tag that matters, so escaping sees its neighbors. */
  #run = '';
  #runIsCode = false;
  #codeDepth = 0;
  readonly #styleDepth: Record<Style, number> = { bold: 0, italic: 0 };
  /** Styles whose mark is written, outermost first, with the mark's index in the output. */
  readonly #openStyles: { at: number; style: Style }[] = [];
  /** Styles CommonMark cannot start where they began, left unmarked. */
  readonly #unmarked = new Set<Style>();
  #link: Link | undefined;
  /** The text of a `<pre>` that has held only text so far. */
  #fenced: string | undefined;
  readonly #plain: boolean;
  /** Whether a line break in the text is one in the output. */
  #keepsLines: boolean;

  constructor(keepsLines: boolean) {
    this.#plain = keepsLines;
    this.#keepsLines = keepsLines;
  }

  text(text: string): void {
    if (this.#fenced !== undefined) {
      this.#fenced += text;
      return;
    }
    const isCode = this.#codeDepth > 0;
    if (isCode !== this.#runIsCode) this.#flush();
    this.#runIsCode = isCode;
    this.#run += text;
  }

  open(name: string, attributes: ReadonlyMap<string, string>): void {
    if (this.#fenced !== undefined && !this.#leavesFence(name, attributes)) return;
    if (name !== 'li') this.#leaveStrayList();
    if (CODE_TAGS.has(name)) {
      this.#codeDepth++;
      return;
    }
    const style = STYLE_TAGS.get(name);
    if (style) {
      this.#flushUnlessCode();
      this.#styleDepth[style]++;
      return;
    }
    switch (name) {
      case 'a':
        this.#flush();
        this.#openLink(attributes.get('href'));
        return;
      case 'img':
        this.#writeImage(attributes);
        return;
      case 'br':
        this.#flush();
        this.#breakLine();
        return;
      case 'td':
      case 'th':
        this.#flush();
        this.#space = true;
        return;
      case 'li':
        this.#flush();
        this.#openItem();
        return;
      case 'ol':
      case 'ul':
        this.#flush();
        this.#openList(name === 'ol' ? firstNumber(attributes.get('start')) : undefined);
        return;
      case 'blockquote':
        this.#flush();
        this.#breakTo(2);
        this.#enter({ begun: false, kind: 'quote', prefix: '> ' });
        return;
      case 'hr': {
        this.#flush();
        this.#breakTo(2);
        const inItem = this.#owesMarker();
        this.#settle('-', new Set(), 0);
        // Behind a list marker, `- ---` would be one rule instead of an item that holds one.
        this.#write(inItem ? '***' : '---', '-');
        this.#breakTo(2);
        return;
      }
      case 'pre':
        this.#flush();
        this.#breakTo(2);
        // Inside a list or quote each line needs its prefix, which a fence would not get.
        if (this.#containers.length > 0) this.#keepsLines = true;
        else this.#fenced = '';
        return;
      default:
        this.#openBlock(name);
    }
  }

  close(name: string): void {
    if (this.#fenced !== undefined) {
      if (name === 'pre') this.#closeFence(this.#fenced);
      return;
    }
    if (CODE_TAGS.has(name)) {
      this.#codeDepth = Math.max(0, this.#codeDepth - 1);
      return;
    }
    const style = STYLE_TAGS.get(name);
    if (style) {
      this.#flushUnlessCode();
      this.#styleDepth[style] = Math.max(0, this.#styleDepth[style] - 1);
      if (this.#styleDepth[style] === 0) this.#unmarked.delete(style);
      return;
    }
    switch (name) {
      case 'a':
        this.#flush();
        this.#leaveLink();
        return;
      case 'li':
        this.#flush();
        this.#closeItem();
        return;
      case 'ol':
      case 'ul':
        this.#flush();
        this.#leave('list');
        return;
      case 'blockquote':
        this.#flush();
        this.#leave('quote');
        return;
      case 'pre':
        this.#flush();
        this.#keepsLines = this.#plain;
        this.#breakTo(2);
        return;
      default:
        if (/^h[1-6]$/.test(name)) {
          this.#flush();
          this.#endHeading();
          this.#breakTo(2);
        } else {
          this.#openBlock(name);
        }
    }
  }

  finish(): string {
    if (this.#fenced !== undefined) this.#closeFence(this.#fenced);
    this.#flush();
    this.#closeLink();
    this.#closeStyles(0, '');
    return this.#out.join('');
  }

  /** Starts a heading, or the line or paragraph any other block element begins or ends. */
  #openBlock(name: string): void {
    const lines = BLOCK_BREAKS.get(name);
    if (lines) {
      this.#flush();
      this.#breakTo(lines);
    } else if (/^h[1-6]$/.test(name)) {
      this.#flush();
      this.#endHeading();
      this.#breakTo(2);
      this.#heading = Number(name[1]);
    }
  }

  #endHeading(): void {
    // A closing run of `#` would be dropped as part of the heading's syntax.
    if (this.#headingBegun && this.#last === '#') this.#escapeLast();
    this.#heading = 0;
    this.#headingBegun = false;
  }

  /** Owes a break of at least `lines`. Does nothing right after a list marker, whose line has yet to begin. */
  #breakTo(lines: 1 | 2): void {
    if (this.#owesMarker()) return;
    let owed = lines;
    if (this.#headingBegun) {
      this.#endHeading();
      owed = 2;
    }
    if (owed === 2) this.#closeLink();
    if (owed > this.#break) this.#break = owed;
  }

  #breakLine(): void {
    if (this.#heading > 0) this.#space = true;
    else this.#breakTo(this.#break === 0 ? 1 : 2);
  }

  // Lists and quotes

  #owesMarker(): boolean {
    return this.#containers.some((container) => container.marker !== undefined);
  }

  #leaveStrayList(): void {
    if (this.#containers.at(-1)?.stray === 'ended') this.#containers.pop();
  }

  #enter(container: Container): void {
    if (this.#containers.length < MAX_CONTAINERS) this.#containers.push(container);
    else this.#flattened++;
  }

  #leave(kind: Container['kind']): void {
    if (this.#flattened > 0) {
      this.#flattened--;
    } else {
      const index = this.#containers.findLastIndex((container) => container.kind === kind);
      if (index >= 0) this.#containers.length = index;
    }
    this.#breakTo(2);
  }

  #openList(number: number | undefined): void {
    const parent = this.#containers.at(-1);
    const inItem = parent?.kind === 'list' && parent.prefix !== '';
    // An item that holds only a list belongs to the item above it, as Google Docs exports nesting.
    if (inItem && parent.begun) parent.marker = undefined;
    this.#breakTo(2);
    // No blank line inside an item, except that an ordered list needs one unless it starts at 1.
    if (inItem && (number ?? 1) === 1 && !this.#owesMarker()) this.#break = 1;
    this.#enter({ begun: false, kind: 'list', number, prefix: '' });
  }

  #openItem(): void {
    let index = this.#containers.findLastIndex((container) => container.kind === 'list');
    const isStray = index < 0;
    if (isStray) {
      this.#openList(undefined);
      index = this.#containers.findLastIndex((container) => container.kind === 'list');
    }
    const list = this.#containers[index];
    if (!list) return;
    this.#containers.length = index + 1;
    if (isStray || list.stray) list.stray = 'open';

    const owed = this.#break;
    this.#breakTo(2);
    if (list.begun) this.#break = 1;
    else if (owed > 0) this.#break = owed;
    list.marker = list.number === undefined ? '- ' : `${list.number++}. `;
    list.prefix = ' '.repeat(list.marker.length);
  }

  #closeItem(): void {
    const list = this.#containers.findLast((container) => container.kind === 'list');
    if (list?.stray) list.stray = 'ended';
    if (list?.marker !== undefined) list.marker = undefined;
    else this.#breakTo(2);
  }

  /** What the next line starts with. Writes the markers owed, so it is called once per line. */
  #linePrefix(): string {
    let prefix = '';
    for (const container of this.#containers) {
      prefix += container.marker ?? container.prefix;
      if (container.marker !== undefined || container.kind === 'quote') container.begun = true;
      container.marker = undefined;
    }
    return prefix;
  }

  /** The blank line between two paragraphs, which carries `>` while a quote continues. */
  #blankLine(): string {
    let prefix = '';
    let blank = '';
    for (const { begun, kind, prefix: own } of this.#containers) {
      if (kind === 'quote' && !begun) break;
      prefix += own;
      if (kind === 'quote') blank = prefix;
    }
    return `\n${blank.trimEnd()}\n`;
  }

  // Preformatted text

  /** Handles a tag inside a fenced `<pre>`; true when the tag should be handled as usual after all. */
  #leavesFence(name: string, attributes: ReadonlyMap<string, string>): boolean {
    const text = this.#fenced ?? '';
    if (name === 'img' || (name === 'a' && httpUrl(attributes.get('href')))) {
      // A fence would show the link's markup, so the block becomes lines of text.
      this.#fenced = undefined;
      this.#keepsLines = true;
      this.text(text);
      return true;
    }
    if (name === 'br' || BLOCK_BREAKS.has(name)) this.#fenced = `${text}\n`;
    return false;
  }

  #closeFence(text: string): void {
    this.#fenced = undefined;
    const code = text.replace(/^\n/, '').trimEnd();
    if (code) {
      const fence = '`'.repeat(Math.max(3, longestBackticks(code) + 1));
      this.#settle('`', new Set(), 0);
      this.#write(`${fence}\n${code}\n${fence}`, '`');
    }
    this.#breakTo(2);
  }

  // Links and images

  #openLink(href: string | undefined): void {
    this.#leaveLink();
    const url = httpUrl(href);
    if (!url) return;
    this.#link = { base: 0, label: '', outer: this.#wantedStyles(), spent: false, url };
  }

  /**
   * Ends the current `<a>`. One without content writes nothing: it shows
   * nothing either, and editors leave it behind next to the real link.
   */
  #leaveLink(): void {
    this.#closeLink();
    this.#link = undefined;
  }

  /** Completes a link that is being written. */
  #closeLink(): void {
    const link = this.#link;
    if (link?.at === undefined) return;
    this.#closeStyles(link.base, ']');
    if (link.label === link.url) {
      this.#out.length = link.at;
      this.#write(autolink(link.url), '>');
    } else {
      this.#write(`](${destination(link.url)})`, ')');
    }
    link.at = undefined;
    link.spent = true;
  }

  #writeImage(attributes: ReadonlyMap<string, string>): void {
    const alt = (attributes.get('alt') ?? '').replace(COLLAPSIBLE, ' ').trim();
    const url = httpUrl(attributes.get('src'));
    if (!url) {
      // What a browser shows in place of an image it cannot load.
      this.text(alt);
      return;
    }
    this.#flush();
    if (isPixel(attributes.get('width')) && isPixel(attributes.get('height'))) return;
    this.#begin('!');
    this.#write(`![${escapeLabel(alt)}](${destination(url)})`, ')');
  }

  // Text and styles

  /**
   * For a style that begins or ends. Inside code it does not split the text collected, since
   * two code spans side by side would read as one with backticks in it.
   */
  #flushUnlessCode(): void {
    if (this.#codeDepth === 0 || !this.#runIsCode) this.#flush();
  }

  /** Writes the text collected since the last tag that matters. */
  #flush(): void {
    const run = this.#run;
    if (run === '') return;
    this.#run = '';
    if (this.#runIsCode) {
      this.#writeLine(run, true);
      return;
    }
    for (const [index, paragraph] of run.split(BLANK_LINE).entries()) {
      if (index > 0) this.#breakTo(2);
      if (!this.#keepsLines) {
        this.#writeLine(paragraph, false);
        continue;
      }
      for (const [row, line] of paragraph.split('\n').entries()) {
        if (row > 0) this.#breakLine();
        this.#writeLine(line, false);
      }
    }
  }

  #writeLine(line: string, isCode: boolean): void {
    const collapsed = line.replace(COLLAPSIBLE, ' ');
    const start = collapsed.startsWith(' ') ? 1 : 0;
    const end = collapsed.length - (collapsed.endsWith(' ') ? 1 : 0);
    if (start > 0) this.#space = true;
    if (start < end) {
      const text = collapsed.slice(start, end);
      if (isCode) {
        this.#begin('`');
        this.#write(codeSpan(text), '`');
      } else {
        this.#writeText(text);
      }
      if (this.#link?.at !== undefined) this.#link.label += text;
    }
    if (end < collapsed.length) this.#space = true;
  }

  #writeText(text: string): void {
    const startsLine = this.#begin(String.fromCodePoint(text.codePointAt(0) ?? 0));
    let markdown = this.#link?.at === undefined ? escapeText(text) : escapeLabel(text);
    if (startsLine && this.#heading === 0) markdown = escapeLineStart(markdown);
    // `[text]` right before `(` or `:` would read as a link or a link definition.
    else if (this.#last === ']' && /^[(:]/.test(text)) markdown = `\\${markdown}`;
    this.#write(markdown, lastCharacter(text));
  }

  #write(markdown: string, last: string): void {
    this.#out.push(markdown);
    this.#last = last;
  }

  /** Escapes the last character written, which ends the last piece. */
  #escapeLast(): void {
    const piece = this.#out.pop() ?? '';
    this.#out.push(`${piece.slice(0, -1)}\\${piece.slice(-1)}`);
  }

  /** Settles everything owed before content starting with `next`, the opening of a link included. True at the start of a line. */
  #begin(next: string): boolean {
    const link = this.#link;
    if (!link || link.spent) return this.#settle(next, this.#wantedStyles(), 0);
    if (link.at === undefined) {
      this.#settle('[', link.outer, 0);
      if (this.#last === '!') this.#escapeLast();
      link.base = this.#openStyles.length;
      link.at = this.#out.length;
      this.#write('[', '[');
    }
    return this.#settle(next, this.#wantedStyles(), link.base);
  }

  #wantedStyles(): ReadonlySet<Style> {
    return new Set(STYLES.filter((style) => this.#styleDepth[style] > 0));
  }

  /**
   * Closes the open styles from `base` up that no longer apply, writes the
   * break or space owed, and opens the `wanted` styles that are not open. No
   * style crosses a paragraph. True when this began a line.
   */
  #settle(next: string, wanted: ReadonlySet<Style>, base: number): boolean {
    const startsLine = this.#break > 0;
    const spaced = startsLine || this.#space;
    const endsBlock = this.#break === 2 || (startsLine && this.#owesMarker());
    let kept = base;
    if (!endsBlock) {
      for (const { style } of this.#openStyles.slice(base)) {
        if (!wanted.has(style)) break;
        kept++;
      }
    }
    const before = spaced ? '' : this.#last;
    const closed = this.#closeStyles(kept, spaced ? '' : next);

    if (startsLine) this.#startLine();
    else if (this.#space) this.#write(' ', ' ');
    this.#space = false;

    for (const style of STYLES) {
      if (!wanted.has(style) || this.#unmarked.has(style)) continue;
      if (this.#openStyles.some((open) => open.style === style)) continue;
      // Two marks closing right where a third opens would merge into one run nobody can read.
      if (!canFlank(next, before) || (!spaced && closed > 1)) {
        this.#unmarked.add(style);
        continue;
      }
      this.#openStyles.push({ at: this.#out.length, style });
      this.#write(STYLE_MARKS[style], '*');
    }
    return startsLine;
  }

  #startLine(): void {
    this.#leaveStrayList();
    if (this.#out.length > 0) {
      if (this.#break === 2) this.#out.push(this.#blankLine());
      else this.#out.push(this.#owesMarker() ? '\n' : '  \n');
    }
    this.#break = 0;
    this.#write(this.#linePrefix(), '');
    if (this.#heading > 0) {
      this.#out.push(`${'#'.repeat(this.#heading)} `);
      this.#headingBegun = true;
    }
  }

  /**
   * Closes the styles from index `kept` up, before content starting with
   * `next`. One CommonMark could not close there loses its opening mark
   * instead, so no literal asterisks are left behind.
   * @returns How many closing marks it wrote.
   */
  #closeStyles(kept: number, next: string): number {
    const closable = canFlank(this.#last, next);
    const closing = this.#openStyles.splice(kept).reverse();
    for (const { at, style } of closing) {
      if (closable) this.#write(STYLE_MARKS[style], '*');
      else this.#out[at] = '';
    }
    return closable ? closing.length : 0;
  }
}

/**
 * CommonMark's flanking rule for `*`: whether a mark can sit between `inside`,
 * the styled character it touches, and `outside`, the one across from it (`''`
 * for a line edge or space). `これは**「重要」**です` fails it. Parsers differ on
 * whether a symbol such as an emoji is punctuation, so only what holds under
 * both readings passes.
 */
function canFlank(inside: string, outside: string): boolean {
  if (/^\s?$/.test(inside)) return false;
  return !/^[\p{P}\p{S}]$/u.test(inside) || outside === '' || /^[\s\p{P}$+<=>^`|~]$/u.test(outside);
}

/** The first number of an ordered list; 1 unless `start` is a plausible one. */
function firstNumber(start: string | undefined): number {
  return start !== undefined && /^\d{1,4}$/.test(start) ? Number(start) : 1;
}

/** Whether an image dimension is that of a tracking pixel. */
function isPixel(size: string | undefined): boolean {
  return size !== undefined && /^\s*[01](?:px)?\s*$/.test(size);
}

/** The last code point of `text`, which is not empty. */
function lastCharacter(text: string): string {
  const point = text.codePointAt(text.length - 2) ?? 0;
  return point > 0xffff ? String.fromCodePoint(point) : text.slice(-1);
}

function longestBackticks(text: string): number {
  let longest = 0;
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  return longest;
}

function codeSpan(text: string): string {
  const fence = '`'.repeat(longestBackticks(text) + 1);
  const padding = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${padding}${text}${padding}${fence}`;
}

/**
 * What CommonMark or GFM could read as syntax inside a line: a backslash
 * before punctuation, code and emphasis marks (an underscore between two
 * letters is neither), a strikethrough's end, a tag or autolink, a link's
 * `](`, a link definition's `]:`, and an entity.
 */
const INLINE_SYNTAX =
  /\\(?=[!-/:-@[-`{-~]|$)|[`*]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])|(?<=\S)~|<(?=[a-z/!?]|$)|(?<=\])[(:]|&(?=#?[\da-z]{1,31};)/giu;

function escapeText(text: string): string {
  return text.replace(INLINE_SYNTAX, '\\$&');
}

/** As {@link escapeText}, for the text of a link or image, where brackets count too. */
function escapeLabel(text: string): string {
  return escapeText(text).replace(/[[\]]/g, '\\$&');
}

/** Escapes a heading, quote, list or checkbox marker, and a line that would underline or tabulate the one above. */
function escapeLineStart(markdown: string): string {
  if (/^(?:#{1,6}|[-+]|\[[ x]\])(?:\s|$)|^>|^[-=|:\s]+$/i.test(markdown)) return `\\${markdown}`;
  return markdown.replace(/^(\d{1,9})([.)])(?=\s|$)/, '$1\\$2');
}

/** `url` as a link destination that reads back byte for byte. */
function destination(url: string): string {
  return `<${url.replace(/[\\<>]|&(?=#?[\da-z]{1,31};)/gi, '\\$&')}>`;
}

/** A link shown as its own address. */
function autolink(url: string): string {
  return /[\s<>\\]/.test(url) ? `[${escapeLabel(url)}](${destination(url)})` : `<${url}>`;
}
