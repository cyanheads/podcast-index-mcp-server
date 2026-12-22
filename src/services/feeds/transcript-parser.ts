/**
 * @fileoverview Reads an episode's transcript file (WebVTT, SRT, JSON, HTML or
 * plain text) into passages of one speaker each. The file's own first
 * characters decide its format, since hosts declare and serve the wrong type.
 * @module src/services/feeds/transcript-parser
 */

import { collapseWhitespace } from '@/services/text/normalize.js';
import { parseClock, parseSeconds } from './dates.js';
import { isRecord, oneLine } from './decode.js';
import { HTML_ELEMENTS, type HtmlEvents, scanHtml } from './notes-markdown.js';
import type { Passage, PassageCue, TranscriptFormat, TranscriptParseResult } from './types.js';

const MAX_PASSAGE_S = 60;
const MAX_PASSAGE_CHARS = 1200;
const MAX_LABEL_CHARS = 48;

/** One caption, segment, word, paragraph or line, as its file separates them. */
interface Cue {
  endS?: number | undefined;
  /** An empty string where the file says the speaker is unknown; `undefined` where it says nothing. */
  speaker?: string | undefined;
  startS?: number | undefined;
  /** One line, with its markup removed and its entities decoded. */
  text: string;
}

/**
 * Parses a decoded transcript body. `empty` means a file without a word in it,
 * and `unreadable` one that is damaged or is not a transcript: a PDF, or a
 * login page where captions were declared.
 * @param declaredType The feed's `type` for the file, which settles what the text leaves open.
 */
export function parseTranscript(text: string, declaredType = ''): TranscriptParseResult {
  const body = text.replace(/\r{1,2}\n|\r/g, '\n').trimStart();
  if (body === '') return { ok: false, reason: 'empty' };
  const format = detectFormat(body, declaredType);
  const cues = format && READERS[format](body);
  if (!cues) return { ok: false, reason: 'unreadable' };

  // Captions and JSON always carry times or speakers, so words alone are some other page.
  const isSubstitute =
    (format === 'html' || format === 'text') && /vtt|srt|subrip|json/i.test(declaredType);
  if (isSubstitute && !cues.some(({ speaker, startS }) => speaker || startS !== undefined)) {
    return { ok: false, reason: 'unreadable' };
  }
  const passages = joinCues(cues);
  return passages.length > 0 ? { format, ok: true, passages } : { ok: false, reason: 'empty' };
}

const READERS: Readonly<Record<TranscriptFormat, (body: string) => Cue[] | undefined>> = {
  html: readHtml,
  json: readJson,
  srt: (body) => resolveSpeakers(readCaptions(body, false)),
  text: (body) => resolveSpeakers(readLines([...linesOf(body)].map(oneLine))),
  vtt: (body) => resolveSpeakers(readCaptions(body, true)),
};

const TIMING_LINE = /^[^\S\n]*(?:\d{1,5}:)?\d{1,5}:\d{1,2}(?:[.,]\d{1,9})?[^\S\n]*-->/m;

function detectFormat(body: string, declaredType: string): TranscriptFormat | undefined {
  if (/^(?:%PDF-|\{\\rtf)/.test(body) || body.includes('\0')) return;
  if (/^WEBVTT(?!\S)/.test(body)) return 'vtt';
  // Plain text can begin with `[00:04]`.
  if (/^(?:\{|\[\s*[{\]])/.test(body)) return 'json';
  if (TIMING_LINE.test(body.slice(0, 2000))) return /vtt/i.test(declaredType) ? 'vtt' : 'srt';

  const [, prolog, tag = ''] =
    /^(<\?xml[^>]*>\s*)?(?:<(!--|!doctype|[a-z][a-z\d]*))?/i.exec(body) ?? [];
  if (/^(?:!|html$|body$|meta$)/i.test(tag) || HTML_ELEMENTS.has(tag.toLowerCase())) return 'html';
  if (prolog) return;
  return /html/i.test(declaredType) && /<\/?[a-z][^<>]*>/i.test(body) ? 'html' : 'text';
}

function* linesOf(text: string): Generator<string> {
  let from = 0;
  for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', from)) {
    yield text.slice(from, end);
    from = end + 1;
  }
  yield text.slice(from);
}

// WebVTT and SRT

function readCaptions(body: string, isVtt: boolean): Cue[] {
  const cues: Cue[] = [];
  let timing: Pick<Cue, 'endS' | 'startS'> | undefined;
  let lines: string[] = [];
  /** Whether the line before was blank, and whether the last of `lines` followed a blank one. */
  let isAfterBlank = true;
  let isLastAfterBlank = false;
  /** Inside a `NOTE`, `STYLE` or `REGION` block, which a blank line ends. */
  let isSkipping = false;

  for (const line of linesOf(body)) {
    if (line.trim() === '') {
      isAfterBlank = true;
      isSkipping = false;
      continue;
    }
    const next = parseTiming(line);
    if (next) {
      // The line right above a timing is the cue's number or name, not the last cue's text.
      const above = isAfterBlank ? undefined : lines.at(-1);
      if (above && (isLastAfterBlank || /^\s*\d+\s*$/.test(above))) lines.pop();
      if (timing) pushVoices(cues, timing, lines.join(' '));
      timing = next;
      lines = [];
      isSkipping = false;
      isLastAfterBlank = false;
    } else if (isVtt && isAfterBlank && /^(?:NOTE|STYLE|REGION)(?!\S)/.test(line)) {
      isSkipping = true;
    } else if (!isSkipping) {
      lines.push(line);
      isLastAfterBlank = isAfterBlank;
    }
    isAfterBlank = false;
  }
  if (timing) pushVoices(cues, timing, lines.join(' '));
  return cues;
}

/** The times of a `start --> end` line; `undefined` for any other line. */
function parseTiming(line: string): Pick<Cue, 'endS' | 'startS'> | undefined {
  const arrow = line.indexOf('-->');
  if (arrow < 0) return;
  const startS = parseClock(line.slice(0, arrow));
  if (startS === undefined) return;
  return timesOf(startS, parseClock(/^\s*(\S{1,24})/.exec(line.slice(arrow + 3))?.[1] ?? ''));
}

/** An end before the start is a mistake, so it is left out. */
function timesOf(startS: number | undefined, endS: number | undefined) {
  return {
    endS: startS !== undefined && endS !== undefined && endS < startS ? undefined : endS,
    startS,
  };
}

/** WebVTT's `<v Name>`, or `<v.loud Name>`. */
const VOICE = /<v(?:\.[^\s<>]*)?(?:\s([^<>]*))?>/gi;
/** WebVTT and SRT styling. Anything else in angle brackets, such as `<inaudible>`, is text. */
const CAPTION_MARKUP =
  /<\/?(?:v|c|i|b|u|s|em|strong|font|lang|ruby|rt|span)(?:[\s.][^<>]*)?>|<\d[\d:.]*>|\{\\[^{}]*\}/gi;

/** Adds a caption, as one cue for each voice in it. */
function pushVoices(cues: Cue[], timing: Pick<Cue, 'endS' | 'startS'>, caption: string): void {
  let speaker: string | undefined;
  let from = 0;
  const push = (end: number) => {
    const raw = caption.slice(from, end).replace(/<br[\s/]*>/gi, ' ');
    const text = oneLine(raw.replace(CAPTION_MARKUP, ''));
    if (text) cues.push({ ...timing, speaker, text });
  };
  for (const voice of caption.matchAll(VOICE)) {
    push(voice.index);
    speaker = oneLine(voice[1] ?? '');
    from = voice.index + voice[0].length;
  }
  push(caption.length);
}

// JSON

/** `{ segments: [...] }` or a bare array, of sentences or of single words. */
function readJson(body: string): Cue[] | undefined {
  let document: unknown;
  try {
    document = JSON.parse(body);
  } catch {
    return;
  }
  const entries: unknown = isRecord(document) ? document.segments : document;
  if (!Array.isArray(entries)) return;

  const cues: Cue[] = [];
  for (const entry of entries as unknown[]) {
    if (!isRecord(entry)) continue;
    const { speaker } = entry;
    const text = entry.body ?? entry.text;
    if (typeof text !== 'string') continue;
    cues.push({
      ...timesOf(
        parseSeconds(entry.startTime ?? entry.start),
        parseSeconds(entry.endTime ?? entry.end),
      ),
      speaker:
        typeof speaker === 'string' || typeof speaker === 'number'
          ? oneLine(String(speaker).toWellFormed())
          : undefined,
      text: oneLine(text.toWellFormed()),
    });
  }
  return cues.length > 0 || entries.length === 0 ? cues : undefined;
}

// HTML

/** Elements whose start and end separate two lines. */
const LINE_ELEMENTS: ReadonlySet<string> = new Set(
  'article blockquote br dd div dl dt footer h1 h2 h3 h4 h5 h6 header hr li main ol p pre section table td th tr ul'.split(
    ' ',
  ),
);

function readHtml(body: string): Cue[] {
  const reader = new HtmlTranscript();
  scanHtml(body, reader);
  return resolveSpeakers(reader.finish());
}

/** Collects the namespace's `<cite>` and `<time>` layout, and the word times some hosts put in `data-t`. */
class HtmlTranscript implements HtmlEvents {
  readonly #cues: Cue[] = [];
  /** Whether the file marks speakers or times with elements. */
  #isMarked = false;
  /** The `<cite>` or `<time>` being read. */
  #mark: { name: string; text: string } | undefined;
  #hasText = false;
  #speaker: string | undefined;
  #startS: number | undefined;
  #text = '';

  open(name: string, attributes: ReadonlyMap<string, string>): void {
    const wordTime = attributes.get('data-t');
    if (name === 'cite' || name === 'time') {
      this.#endMark();
      // A `<cite>` within a sentence names a work, not who is speaking.
      if (name === 'time' || !this.#hasText) this.#mark = { name, text: '' };
    } else if (wordTime !== undefined) {
      this.#endLine();
      this.#isMarked = true;
      this.#startS = parseSeconds(wordTime);
    } else if (LINE_ELEMENTS.has(name)) this.#endLine();
  }

  close(name: string): void {
    if (this.#mark?.name === name) this.#endMark();
    else if (LINE_ELEMENTS.has(name)) this.#endLine();
  }

  text(text: string): void {
    if (this.#mark) this.#mark.text += text;
    else this.#addText(text);
  }

  finish(): Cue[] {
    this.#endLine();
    // With nothing but paragraphs, times and names are written the way plain text has them.
    return this.#isMarked ? this.#cues : readLines(this.#cues.map(({ text }) => text));
  }

  #addText(text: string): void {
    this.#text += text;
    this.#hasText ||= /\S/.test(text);
  }

  #endMark(): void {
    const mark = this.#mark;
    if (!mark) return;
    this.#mark = undefined;
    if (mark.name === 'cite') {
      this.#speaker = collapseWhitespace(mark.text).replace(/ ?:$/, '');
      this.#isMarked = true;
      return;
    }
    const startS = parseClock(mark.text.replace(/[[\]()]/g, ''));
    if (startS === undefined) {
      this.#addText(mark.text);
      return;
    }
    this.#endLine();
    this.#startS = startS;
    this.#isMarked = true;
  }

  #endLine(): void {
    this.#endMark();
    if (this.#hasText) {
      this.#cues.push({
        speaker: this.#speaker,
        startS: this.#startS,
        text: collapseWhitespace(this.#text),
      });
      this.#startS = undefined;
    }
    this.#text = '';
    this.#hasText = false;
  }
}

// Plain text

const CLOCK = String.raw`\d{1,3}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?`;
const CLOCK_RANGE = `(${CLOCK})(?: ?(?:-->|[-–—]) ?(${CLOCK}))?`;
/** `[00:04] text`, or a time alone on its line. */
const TIME_FIRST = new RegExp(`^(?:[[(] ?${CLOCK_RANGE} ?[\\])](?:$|[ :-]+)|${CLOCK_RANGE}$)(.*)$`);
/** `00:04 text`. A sentence can begin with a time of day, so one such line proves nothing. */
const BARE_TIME_FIRST = new RegExp(`^${CLOCK_RANGE}[ :-]+(?=\\D)(.*)$`);
/** `Name (00:02.541)`, which text may follow, or `Name 0:00`. */
const NAME_AND_TIME = new RegExp(
  `^(.{1,${MAX_LABEL_CHARS}}?):? ?(?:[[(](${CLOCK})[\\])]:?(?:$| )| (${CLOCK})$)(.*)$`,
);

/** @param lines Each on one line already; blank ones are ignored. */
function readLines(lines: readonly string[]): Cue[] {
  const hasBareTimes = lines.filter((line) => BARE_TIME_FIRST.test(line)).length > 1;
  const cues: Cue[] = [];
  /** What the lines since the last text say about the next. */
  let ahead: Omit<Cue, 'text'> = {};

  for (const line of lines) {
    let text = line;
    const time = TIME_FIRST.exec(text);
    const bareTime = hasBareTimes && !time ? BARE_TIME_FIRST.exec(text) : null;
    if (time) {
      ahead = { ...ahead, ...timesOf(clock(time[1] ?? time[3]), clock(time[2] ?? time[4])) };
      text = time[5] ?? '';
    } else if (bareTime) {
      ahead = { ...ahead, ...timesOf(clock(bareTime[1]), clock(bareTime[2])) };
      text = bareTime[3] ?? '';
    }
    const named = NAME_AND_TIME.exec(text);
    if (named?.[1] && isName(named[1])) {
      ahead = { speaker: named[1], startS: clock(named[2] ?? named[3]) };
      text = named[4] ?? '';
    }
    if (!text) continue;
    cues.push({ ...ahead, text });
    ahead = {};
  }
  return cues;
}

function clock(text: string | undefined): number | undefined {
  return text === undefined ? undefined : parseClock(text);
}

// Speakers

/** The labels transcription software gives a voice it has no name for. One use is enough. */
const UNNAMED_SPEAKER = /^(?:unknown|(?:unknown )?speaker(?:[ _-]?[\p{L}\d]{1,3})?)$/iu;

/** Periods that belong to a name. */
const NAME_PERIODS =
  /(?<!\S)(?:\p{Lu}|Capt|Col|Dr|Fr|Gen|Gov|Hon|Lt|Mr|Mrs|Ms|Prof|Rep|Rev|Sen|Sgt|Sr|St)\.|(?<= Jr| Sr)\./gu;
const NAME_PARTICLES: ReadonlySet<string> = new Set(
  'al and bin bint da das de del della den der di do dos du e el et ibn la le of the und van von y'.split(
    ' ',
  ),
);

/**
 * Whether a label could be a name or a title: up to six words, none a lowercase
 * one, and no sentence punctuation. "The" opens a section heading, which show
 * notes read aloud repeat (`The Divine Council Perspective: ...`).
 */
function isName(label: string): boolean {
  if (UNNAMED_SPEAKER.test(label)) return true;
  const name = label.replace(/ ?(?:\([^()]*\)|\[[^[\]]*\])$/, '').replace(NAME_PERIODS, '');
  if (!/\p{L}/u.test(name) || /^The |[.?!,;"“”…]/.test(name)) return false;
  const words = name.split(' ');
  return (
    words.length <= 6 &&
    words.every(
      (word) => /^[^\p{L}]*(?:[\p{Lu}\p{Lt}\p{Lo}]|$)/u.test(word) || NAME_PARTICLES.has(word),
    )
  );
}

/** A `Name:` at the start of a cue. */
const PREFIX = new RegExp(`^([^:：]{1,${MAX_LABEL_CHARS}}?) ?(?::(?: |$)|： ?)`);

/**
 * Settles who speaks each cue. A `Name:` prefix is a label when it starts at
 * least two cues or is one like `Speaker 1`, and moves from the text to
 * `speaker`. Files print a name once per turn, so it holds for the cues after
 * it. A name used only once stays in the text and ends the turn before it,
 * since the words may be someone else's.
 */
function resolveSpeakers(cues: Cue[]): Cue[] {
  // One character past the longest prefix, so the end of the slice is never taken for the end of the text.
  const prefixes = cues.map(({ speaker, text }) =>
    speaker === undefined ? PREFIX.exec(text.slice(0, MAX_LABEL_CHARS + 3)) : null,
  );
  const uses = new Map<string, number>();
  for (const prefix of prefixes) {
    if (prefix?.[1]) uses.set(prefix[1], (uses.get(prefix[1]) ?? 0) + 1);
  }

  let current: string | undefined;
  for (const [index, cue] of cues.entries()) {
    const prefix = prefixes[index];
    const label = prefix?.[1];
    if (cue.speaker !== undefined) {
      current = cue.speaker || undefined;
    } else if (prefix && label && isName(label)) {
      const isLabel = UNNAMED_SPEAKER.test(label) || (uses.get(label) ?? 0) > 1;
      current = isLabel ? label : undefined;
      if (isLabel) cue.text = cue.text.slice(prefix[0].length);
    }
    cue.speaker = current;

    // A name alone on its line hands its time to the words below.
    const next = cues[index + 1];
    if (cue.text === '' && next && next.startS === undefined) {
      next.startS = cue.startS;
      next.endS = cue.endS;
    }
  }
  return cues;
}

// Passages

/** A passage still being added to. */
interface Draft extends Omit<Cue, 'text'> {
  cues: PassageCue[];
  text: string;
}

/** Joins neighboring cues of one speaker. The order of the file is kept, since joined files restart their clock. */
function joinCues(cues: readonly Cue[]): Passage[] {
  const drafts: Draft[] = [];
  let draft: Draft | undefined;
  for (const cue of cues) {
    for (const text of splitLong(cue.text)) {
      if (draft && canJoin(draft, cue, text)) {
        draft.cues.push(cueAt(draft.text.length + 1, cue));
        draft.text += ` ${text}`;
        draft.endS = cue.endS === undefined ? undefined : Math.max(draft.endS ?? 0, cue.endS);
      } else {
        const { endS, speaker, startS } = cue;
        draft = { cues: [cueAt(0, cue)], endS, speaker, startS, text };
        drafts.push(draft);
      }
    }
  }
  return drafts.map(({ cues, endS, speaker, startS, text }) => ({
    cues,
    text,
    ...(endS !== undefined && { endS }),
    ...(speaker && { speaker }),
    ...(startS !== undefined && { startS }),
  }));
}

function cueAt(offset: number, { startS }: Cue): PassageCue {
  return startS === undefined ? { offset } : { offset, startS };
}

function canJoin(draft: Draft, { endS, speaker, startS }: Cue, text: string): boolean {
  // An empty name says as little as none.
  if ((draft.speaker || undefined) !== (speaker || undefined)) return false;
  if (draft.text.length + 1 + text.length > MAX_PASSAGE_CHARS) return false;
  if (startS === undefined) return true;
  if (draft.startS === undefined || startS < draft.startS) return false;
  return (endS ?? startS) - draft.startS <= MAX_PASSAGE_S;
}

const SENTENCE_END = /[.!?…]["'”’)\]]*(?= )|[。！？]/g;

/**
 * Cuts text over the passage limit after a sentence that ends in the second
 * half of it, else at a space, else at the limit. Each search is confined to
 * one passage's length, so a long text without either stays linear.
 */
function* splitLong(text: string): Generator<string> {
  let from = 0;
  while (text.length - from > MAX_PASSAGE_CHARS) {
    const window = text.slice(from, from + MAX_PASSAGE_CHARS + 1);
    let cut = 0;
    for (const { 0: mark, index } of window.matchAll(SENTENCE_END)) {
      const end = index + mark.length;
      if (end >= MAX_PASSAGE_CHARS / 2 && end <= MAX_PASSAGE_CHARS) cut = end;
    }
    if (cut === 0) cut = window.lastIndexOf(' ');
    if (cut <= 0) {
      const isPairCut = /[\u{D800}-\u{DBFF}]/u.test(window.charAt(MAX_PASSAGE_CHARS - 1));
      cut = isPairCut ? MAX_PASSAGE_CHARS - 1 : MAX_PASSAGE_CHARS;
    }
    yield text.slice(from, from + cut);
    from += cut;
    if (text[from] === ' ') from++;
  }
  if (from < text.length) yield text.slice(from);
}
