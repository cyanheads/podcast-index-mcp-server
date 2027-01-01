/**
 * @fileoverview Reads an episode's transcript file (WebVTT, SRT, JSON, HTML or
 * plain text) into passages of one speaker each. The file's own first
 * characters decide its format, since hosts declare and serve the wrong type.
 * @module services/feeds/transcript-parser
 */

import { HTML_ELEMENTS, type HtmlEvents, oneLine, scanHtml } from '@/services/text/html.js';
import { collapseWhitespace } from '@/services/text/normalize.js';
import { TooLargeError } from '@/services/text/too-large-error.js';
import { parseClock, parseSeconds } from './dates.js';
import { isRecord } from './decode.js';
import {
  CLOCK_RANGE,
  type Cue,
  type CueTimes,
  captionLabelOf,
  clockTimes,
  labelOf,
  lineLabelOf,
  MAX_NAME_CHARS,
  prefixOf,
  resolveSpeakers,
  speakerTest,
  timesOf,
} from './transcript-speakers.js';
import type { Passage, PassageCue, TranscriptFormat, TranscriptParseResult } from './types.js';

const MAX_PASSAGE_S = 60;
const MAX_PASSAGE_CHARS = 1200;
/** Captions, words or lines, whichever the file separates. The most in 289 real files is 19,351. */
const MAX_CUES = 250_000;

/**
 * Parses a decoded transcript body. `empty` means a file without a word in it,
 * `unreadable` one that is damaged or is not a transcript: a PDF, or a login page
 * where captions were declared, and `too_large` one past {@link MAX_CUES}.
 * @param declaredType The feed's `type` for the file, which settles what the text leaves open.
 */
export function parseTranscript(text: string, declaredType = ''): TranscriptParseResult {
  const body = text.replace(/\r{1,2}\n|\r/g, '\n').trimStart();
  if (body === '') return { ok: false, reason: 'empty' };
  const format = detectFormat(body, declaredType);
  let cues: Cue[] | undefined;
  try {
    cues = format && READERS[format](body);
  } catch (error) {
    if (error instanceof TooLargeError) return { ok: false, reason: 'too_large' };
    throw error;
  }
  if (!format || !cues || cues.some(({ speaker = '' }) => speaker.length > MAX_NAME_CHARS)) {
    return { ok: false, reason: 'unreadable' };
  }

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
  srt: (body) => readCaptionPass(body, false),
  text: (body) => resolveSpeakers(readLines(readText(body))),
  vtt: (body) => readCaptionPass(body, true),
};

function readCaptionPass(body: string, isVtt: boolean): Cue[] | undefined {
  const cues = readCaptions(body, isVtt);
  return cues && resolveSpeakers(cues);
}

const TIMING_LINE = /^[^\S\n]*(?:\d{1,5}:)?\d{1,5}:\d{1,2}(?:[.,]\d+(?:\.\d+)?)?[^\S\n]*-->/m;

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

/** @throws {TooLargeError} Past {@link MAX_CUES}. */
function addCue(cues: Cue[], cue: Cue): void {
  if (cues.length === MAX_CUES) throw new TooLargeError();
  cues.push(cue);
}

// WebVTT and SRT

type CaptionTiming = CueTimes & { isUntimed?: boolean };

/** A clock-like left side of a caption timing line, valid or malformed. */
const TIMING_LEFT = /^-?\d+:\d[\d:.,;]*$/;
const END_TOKEN = /^\s*(\S+)/;

function readCaptions(body: string, isVtt: boolean): Cue[] | undefined {
  const cues: Cue[] = [];
  /** Without it, a line that ends in no stop says nothing about the next. */
  const isPunctuated = /[.?!]$/m.test(body);
  let timing: CaptionTiming | undefined;
  let lines: string[] = [];
  /** Whether the line before was blank, and whether the last of `lines` followed a blank one. */
  let isAfterBlank = true;
  let isLastAfterBlank = false;
  /** Inside a `NOTE`, `STYLE` or `REGION` block, which a blank line ends. */
  let isSkipping = false;
  let hasValidTiming = false;
  let hasBadTiming = false;

  for (const line of linesOf(body)) {
    if (line.trim() === '') {
      isAfterBlank = true;
      isSkipping = false;
      continue;
    }
    const next = parseTiming(line);
    if (next && (!isSkipping || !next.isUntimed)) {
      // The line right above a timing is the cue's number or name, not the last cue's text.
      const above = isAfterBlank ? undefined : lines.at(-1);
      if (above && (isLastAfterBlank || /^\s*\d+\s*$/.test(above))) lines.pop();
      if (timing) pushVoices(cues, timing, lines.join('\n'), isPunctuated);
      timing = next;
      if (next.isUntimed) hasBadTiming = true;
      else hasValidTiming = true;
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
  if (timing) pushVoices(cues, timing, lines.join('\n'), isPunctuated);
  if (!hasValidTiming && hasBadTiming) return;
  return cues;
}

/**
 * The times of a `start --> end` line, `{ isUntimed: true }` for a timing-shaped line whose start
 * cannot be read, or `undefined` for any other line.
 */
function parseTiming(line: string): CaptionTiming | undefined {
  const arrow = line.indexOf('-->');
  if (arrow < 0) return;
  const rawLeft = line.slice(0, arrow);
  const startS = parseClock(rawLeft);
  if (startS === undefined) {
    return TIMING_LEFT.test(rawLeft.trim()) ? { isUntimed: true } : undefined;
  }
  return timesOf(startS, parseClock(END_TOKEN.exec(line.slice(arrow + 3))?.[1] ?? ''));
}

/** WebVTT's `<v Name>`, or `<v.loud Name>`, and the end of one. */
const VOICE = /<v(?:\.[^\s<>]*)?(?:\s([^<>]*))?>|<\/v>(?=\s)/gi;
/** WebVTT and SRT styling. Anything else in angle brackets, such as `<inaudible>`, is text. */
const CAPTION_MARKUP =
  /<\/?(?:v|c|i|b|u|s|em|strong|font|lang|ruby|rt|span)(?:[\s.][^<>]*)?>|<\d[\d:.]*>|\{\\[^{}]*\}/gi;

/** Adds a caption, as one cue for each voice in it and for each line that a label opens. */
function pushVoices(
  cues: Cue[],
  timing: CaptionTiming,
  caption: string,
  isPunctuated: boolean,
): void {
  let speaker: string | undefined;
  let from = 0;
  const push = (end: number) => {
    const raw = caption.slice(from, end).replace(/<br[\s/]*>/gi, '\n');
    let cue: Cue | undefined;
    let before = isPunctuated ? cues.at(-1)?.text : undefined;
    for (const line of linesOf(raw.replace(CAPTION_MARKUP, ''))) {
      const text = oneLine(line);
      if (!text) continue;
      const label = speaker === undefined ? captionLabelOf(text, before) : undefined;
      if (cue && !label) {
        cue.text += ` ${text}`;
      } else {
        cue = { ...timing, label, speaker, text };
        addCue(cues, cue);
      }
      if (isPunctuated) before = text;
    }
  };
  for (const voice of caption.matchAll(VOICE)) {
    push(voice.index);
    speaker = voice[0].startsWith('</') ? undefined : oneLine(voice[1] ?? '');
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
    addCue(cues, {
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

const HEADING = /^h[1-6]$/;

/** Collects the namespace's `<cite>` and `<time>` layout, and the word times some hosts put in `data-t`. */
class HtmlTranscript implements HtmlEvents {
  readonly #cues: Cue[] = [];
  #isHeading = false;
  /** Whether the file marks speakers or times with elements. */
  #isMarked = false;
  /** Whether the line is one word of a file that marks them all. */
  #isWord = false;
  /** The `<cite>` or `<time>` being read. */
  #mark: { name: string; text: string } | undefined;
  #hasText = false;
  /** Who the last `<cite>` names, until a line takes it. */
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
      this.#isWord = true;
      this.#startS = parseSeconds(wordTime);
    } else if (LINE_ELEMENTS.has(name)) {
      this.#endLine();
      this.#isHeading ||= HEADING.test(name);
    }
  }

  close(name: string): void {
    if (this.#mark?.name === name) this.#endMark();
    else if (LINE_ELEMENTS.has(name)) {
      this.#endLine();
      if (HEADING.test(name)) this.#isHeading = false;
    }
  }

  text(text: string): void {
    if (this.#mark) this.#mark.text += text;
    else this.#addText(text);
  }

  finish(): Cue[] {
    this.#endLine();
    // With nothing but paragraphs, times and names are written the way plain text has them.
    return this.#isMarked ? this.#cues : readLines(this.#cues);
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
      this.#isHeading = false;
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
      const text = collapseWhitespace(this.#text);
      // A heading is said by nobody, and leaves a speaker already named to the words below it.
      const speaker = this.#isHeading ? '' : this.#speaker;
      const label = speaker === undefined && !this.#isWord ? prefixOf(text) : undefined;
      addCue(this.#cues, { label, speaker, startS: this.#startS, text });
      if (!this.#isHeading) this.#speaker = undefined;
      this.#startS = undefined;
    }
    this.#text = '';
    this.#hasText = false;
    this.#isWord = false;
  }
}

// Plain text

/** A 4-part SMPTE timecode: `HH;MM;SS;FF`, `HH:MM:SS:FF`, or `HH:MM:SS;FF`. */
const TIMECODE = String.raw`\d{1,3}(?:;\d{2};\d{2};\d{2}|:\d{2}:\d{2}[:;]\d{2})`;
/** A standalone SMPTE timecode range on its own line (Premiere Pro text exports). */
const TIMECODE_RANGE = new RegExp(`^(${TIMECODE}) ?(?:-->|[-–—]) ?(${TIMECODE})$`);

/** `[00:04] text`, or a time alone on its line. */
const TIME_FIRST = new RegExp(`^(?:[[(] ?${CLOCK_RANGE} ?[\\])](?:$|[ :-]+)|${CLOCK_RANGE}$)(.*)$`);
/** `00:04 text`. A sentence can begin with a time of day, so one such line proves nothing. */
const BARE_TIME_FIRST = new RegExp(`^${CLOCK_RANGE}[ :-]+(?=\\D)(.*)$`);

interface TextLine {
  afterBlank?: boolean;
  speaker?: string | undefined;
  text: string;
}

/** Every line but the blank ones, remembering which ones follow a blank line. */
function readText(body: string): TextLine[] {
  const lines: TextLine[] = [];
  let afterBlank = true;
  for (const line of linesOf(body)) {
    const text = oneLine(line);
    if (!text) {
      afterBlank = true;
      continue;
    }
    if (lines.length === MAX_CUES) throw new TooLargeError();
    lines.push({ afterBlank, text });
    afterBlank = false;
  }
  return lines;
}

/** Drops trailing frames (`:FF` or `;FF`) from a 4-part SMPTE timecode. */
function parseTimecode(token: string): number | undefined {
  const sep = Math.max(token.lastIndexOf(':'), token.lastIndexOf(';'));
  return sep < 0 ? undefined : parseClock(token.slice(0, sep).replaceAll(';', ':'));
}

function parseTimecodeRange(line: string): CueTimes | undefined {
  const match = TIMECODE_RANGE.exec(line);
  if (!match) return;
  const startS = parseTimecode(match[1] ?? '');
  const endS = parseTimecode(match[2] ?? '');
  return startS !== undefined && endS !== undefined ? timesOf(startS, endS) : undefined;
}

interface LeadingTime {
  standalone: boolean;
  text: string;
  times: CueTimes;
}

function readLeadingTime(line: string, allowBare: boolean): LeadingTime | undefined {
  const timecode = parseTimecodeRange(line);
  if (timecode) return { standalone: true, text: '', times: timecode };
  const time = TIME_FIRST.exec(line);
  if (time) {
    const times = clockTimes(time[1] ?? time[3], time[2] ?? time[4]);
    if (times.startS !== undefined) {
      const text = time[5] ?? '';
      return { standalone: text === '', text, times };
    }
  }
  if (allowBare) {
    const bare = BARE_TIME_FIRST.exec(line);
    if (bare) {
      const times = clockTimes(bare[1], bare[2]);
      if (times.startS !== undefined) {
        return { standalone: false, text: bare[3] ?? '', times };
      }
    }
  }
  return undefined;
}

const INLINE_TIME = /\[(\d{1,5}:[0-5]\d:[0-5]\d)\]/g;
const SBV_RANGE = /^(\d{1,5}:[0-5]\d:[0-5]\d\.\d{3}) ?, ?(\d{1,5}:[0-5]\d:[0-5]\d\.\d{3})$/;

/** A lone clock, or clocks that go backwards, may be quoted speech. */
function hasInlineTimes(lines: readonly TextLine[]): boolean {
  let previous = -1;
  let count = 0;
  for (const { text } of lines) {
    if (!text.includes('[')) continue;
    for (const [, clock] of text.matchAll(INLINE_TIME)) {
      const { startS: time } = clockTimes(clock, undefined);
      if (time === undefined || time < previous) return false;
      previous = time;
      count++;
    }
  }
  return count >= 2;
}

/** @param lines Each on one line already. */
function readLines(lines: readonly TextLine[]): Cue[] {
  const inline = hasInlineTimes(lines);
  let isSpeaker: ReturnType<typeof speakerTest> | undefined;
  const hasBareTimes =
    lines.filter(({ text }) => {
      const match = BARE_TIME_FIRST.exec(text);
      return match !== null && clockTimes(match[1], match[2]).startS !== undefined;
    }).length > 1;
  const cues: Cue[] = [];
  /** The times that stand before the next text. */
  let ahead: CueTimes = {};

  for (let i = 0; i < lines.length; i++) {
    const current = lines[i];
    if (!current) continue;
    const { afterBlank, speaker, text: line } = current;
    const sbv = SBV_RANGE.exec(line);
    if (sbv) {
      // A shared caption can change voices mid-wrap. A name alone is still spoken text.
      const times = clockTimes(sbv[1], sbv[2]);
      let cue: Cue | undefined;
      for (
        let next = lines[i + 1];
        next &&
        !next.afterBlank &&
        !SBV_RANGE.test(next.text) &&
        !readLeadingTime(next.text, hasBareTimes);
        next = lines[i + 1]
      ) {
        const label = captionLabelOf(next.text, cue?.text);
        if (cue && !label) cue.text += ` ${next.text}`;
        else {
          cue = { ...times, label, text: next.text };
          addCue(cues, cue);
        }
        i++;
      }
      ahead = {};
      continue;
    }
    const leading = readLeadingTime(line, hasBareTimes);
    if (leading) {
      ahead = leading.times;
      if (leading.standalone) continue;
    }
    const text = leading ? leading.text : line;
    const next = lines[i + 1];
    const canBeLineSpeaker =
      !leading &&
      ahead.startS !== undefined &&
      !afterBlank &&
      speaker === undefined &&
      next !== undefined &&
      !next.afterBlank &&
      next.speaker === undefined &&
      readLeadingTime(next.text, hasBareTimes) === undefined;
    let label = labelOf(text) ?? (canBeLineSpeaker ? lineLabelOf(text) : undefined);
    // A heading that says more than a name is a title, `Hives: two are lost`.
    if (speaker !== undefined && label?.end !== text.length) label = undefined;
    let from = 0;
    if (inline && text.includes('[')) {
      for (const mark of text.matchAll(INLINE_TIME)) {
        /** A clock in a timed speaker label belongs to the label. A loose
         * prefix such as “And [00:02:00] then” belongs to the sentence. */
        if (label && mark.index < label.end) {
          if (label.form === 'loose') {
            // A colonless “Jon Evans [00:00:06] First” needs the other turns as evidence.
            isSpeaker ??= speakerTest(lines.flatMap(({ text }) => labelOf(text) ?? []));
            if (isSpeaker(label)) continue;
          }
          if (
            label.form === 'timed' &&
            (!leading || label.end !== text.length || text.endsWith(':'))
          )
            continue;
          label = prefixOf(text.slice(0, mark.index));
        }
        const part = text.slice(from, mark.index).trim();
        if (part) addCue(cues, { ...ahead, ...(from === 0 && { label, speaker }), text: part });
        ahead = clockTimes(mark[1], undefined);
        from = mark.index + mark[0].length;
      }
    }
    const rest = text.slice(from).trimStart();
    if (rest) {
      addCue(cues, { ...ahead, ...(from === 0 && { label, speaker }), text: rest });
      ahead = {};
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
  return drafts.map(({ cues, speaker, text, ...times }) => {
    /** Checked again, since the start and the end can come from different cues. */
    const { endS, startS } = timesOf(times.startS, times.endS);
    return {
      cues,
      text,
      ...(endS !== undefined && { endS }),
      ...(speaker && { speaker }),
      ...(startS !== undefined && { startS }),
    };
  });
}

function cueAt(offset: number, { startS }: Cue): PassageCue {
  return startS === undefined ? { offset } : { offset, startS };
}

function canJoin(draft: Draft, { endS, isUntimed, speaker, startS }: Cue, text: string): boolean {
  // An empty name says as little as none.
  if ((draft.speaker || undefined) !== (speaker || undefined)) return false;
  if (draft.text.length + 1 + text.length > MAX_PASSAGE_CHARS) return false;
  if (startS === undefined) return !isUntimed || draft.startS === undefined;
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
