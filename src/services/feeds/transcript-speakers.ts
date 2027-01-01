/**
 * @fileoverview Who speaks in a transcript that writes its speakers into the
 * text: finds what may be a label at the start of a line, then settles from the
 * whole file which labels are speakers. Where that stays open, the words are
 * credited to nobody, never to whoever spoke before.
 * @module services/feeds/transcript-speakers
 */

import { parseClock } from './dates.js';

/** One caption, segment, word, paragraph or line, as its file separates them. */
export interface Cue {
  endS?: number | undefined;
  /** True when a caption's own timing line could not be read, so it must not join a timed passage. */
  isUntimed?: boolean | undefined;
  /** What `text` opens with, where that may name who speaks. */
  label?: Label | undefined;
  /** An empty string where the file says the speaker is unknown; `undefined` where it says nothing. */
  speaker?: string | undefined;
  startS?: number | undefined;
  /** One line, with its markup removed and its entities decoded. */
  text: string;
}

export type CueTimes = Pick<Cue, 'endS' | 'startS'>;

/**
 * How a label is set off from the words: `timed` as in `Ada (0:05)` on a line of
 * its own or `Ada: [0:05] Hi`, `bare` as in `Ada 0:05`, `line` as in a colonless
 * standalone line right below a time or timecode (`Unknown`, `Ada Quill`), and
 * `loose` as in `Ada: Hi` or `Ada [0:05] Hi`. Prose can hold the last two.
 */
type LabelForm = 'bare' | 'line' | 'loose' | 'timed';

interface Label {
  /** Where the words after it begin in the cue's text. */
  end: number;
  form: LabelForm;
  /** Whether it stands inside a sentence that began on the line before. */
  isMidSentence?: boolean;
  kind: LabelKind;
  /** As written, less its colon and time. */
  name: string;
  times?: CueTimes;
}

/** An end before the start is a mistake, so it is left out. */
export function timesOf(startS: number | undefined, endS: number | undefined): CueTimes {
  return {
    endS: startS !== undefined && endS !== undefined && endS < startS ? undefined : endS,
    startS,
  };
}

/** The times that the groups of a {@link CLOCK_RANGE} hold. */
export function clockTimes(start: string | undefined, end: string | undefined): CueTimes {
  return timesOf(clock(start), clock(end));
}

function clock(text: string | undefined): number | undefined {
  return text === undefined ? undefined : parseClock(text);
}

// Finding labels

const CLOCK = String.raw`\d{1,3}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?`;
/** A time, or a start and an end, in one group each. */
export const CLOCK_RANGE = `(${CLOCK})(?: ?(?:-->|[-–—]) ?(${CLOCK}))?`;

/** `Name: ` */
const PREFIX = /^([^:：]+?) ?(?::(?: |$)|： ?)/;
/** `Name (00:02.541)`, with or without a colon and words after it, or `Name 0:00`. */
const NAME_AND_TIME = new RegExp(
  `^([^:：]+?)([:：]?) ?(?:[[(] ?${CLOCK_RANGE} ?[\\])]([:：]?)(?:$| )| (${CLOCK})$)`,
);

/** The label a line opens with: a name before a colon, a time, or both. */
export function labelOf(line: string): Label | undefined {
  const match = NAME_AND_TIME.exec(line);
  if (!match) return prefixOf(line);
  const [{ length: end }, name = '', colon, start, stop, lateColon, bareStart] = match;
  const times = clockTimes(start ?? bareStart, stop);
  // `Ada (3:75)` holds no time.
  if (times.startS === undefined) return prefixOf(line);
  const isSetOff = colon || lateColon || end === line.length;
  const form = bareStart ? 'bare' : isSetOff ? 'timed' : 'loose';
  const kind = kindOf(name);
  return kind && { end, form, kind, name, times };
}

/** The label before a colon, for text whose times are only words. */
export function prefixOf(line: string): Label | undefined {
  const match = PREFIX.exec(line);
  const name = match?.[1];
  const kind = name && kindOf(name);
  return kind ? { end: match[0].length, form: 'loose', kind, name } : undefined;
}

/** A standalone speaker line without a colon, such as `Unknown` or `Ada Quill` below a timecode. */
export function lineLabelOf(line: string): Label | undefined {
  if (/[:：]/.test(line)) return;
  const kind = kindOf(line);
  return kind ? { end: line.length, form: 'line', kind, name: line } : undefined;
}

/** The end of a sentence, or of one broken off. */
const SENTENCE_STOP = /[.?!…—–-]["'”’)\]]{0,3}$/;

/**
 * The label before a colon in a caption, whose lines wrap wherever they are full:
 * `Some have a`, then `food allergy: nuts`.
 * @param before The line before, in a file that ends its sentences.
 */
export function captionLabelOf(line: string, before: string | undefined): Label | undefined {
  const label = prefixOf(line);
  const isMidSentence =
    before !== undefined && /^\p{Ll}/u.test(line) && !SENTENCE_STOP.test(before);
  return label && { ...label, isMidSentence };
}

// What a label's wording says

/**
 * `unnamed` is what transcription software calls a voice it has no name for, and
 * `part` a part of the show, which is never a speaker. `unclear` may be a name
 * (`bell hooks`), a sound (`Theme music`) or the start of a sentence.
 */
type LabelKind = 'name' | 'part' | 'unclear' | 'unnamed';

const UNNAMED_SPEAKER = /^(?:unknown|(?:unknown )?speaker(?:[ _-]?[\p{L}\d]{1,3})?)$/iu;
const SHOW_PART = /^(?:note|(?:act|chapter|part|section) [\p{L}\d]+)$/iu;

/** Periods that belong to a name or a degree. */
const NAME_PERIODS =
  /(?<!\S)(?:(?:\p{Lu}|Capt|Col|Dr|Fr|Gen|Gov|Hon|Lt|Mr|Mrs|Ms|Prof|Rep|Rev|Sen|Sgt|Sr|St)\.|(?:\p{L}{1,3}\.){2,4})|(?<= Jr| Sr)\./gu;
const NAME_PARTICLES: ReadonlySet<string> = new Set(
  'al and bin bint da das de del della den der di do dos du e el et ibn la le of the und van von y'.split(
    ' ',
  ),
);
const MAX_NAME_WORDS = 6;
/** Replies repeat a name for each passage. The longest of 23,000 real ones has 41. */
export const MAX_NAME_CHARS = 1_000;

/** The end of a sentence that more words follow. */
const SENTENCE_BREAK = /[.?!…]["'”’)\]]* |[。？！]/;
/** A clause that leads up to a colon: `So it's both`, `And the last plug`, `here's the thing`. */
const CLAUSE =
  /^(?:[Aa]nd|[Bb]ut|[Oo]r|[Ss]o) |(?<!\S)(?:[Ii]t?|[Yy]ou|[Ss]?[Hh]e|[Ww]e|[Tt]hey)(?=['’ ]|$)|(?<!\S)(?:[Tt]?[Hh]ere|[Tt]hat|[Ww]hat)['’]s /;

/** Whether none of the words is a lowercase one, but for those that names have. */
const isCapitalized = (words: readonly string[]) =>
  words.every(
    (word) => /^[^\p{L}]*(?:[\p{Lu}\p{Lt}\p{Lo}]|$)/u.test(word) || NAME_PARTICLES.has(word),
  );

/** Whether a bracket is still open at the end. */
const isInBrackets = (text: string) =>
  Math.max(text.lastIndexOf('('), text.lastIndexOf('[')) >
  Math.max(text.lastIndexOf(')'), text.lastIndexOf(']'));

/**
 * What a label could be, or `undefined` for one that reads as a sentence. A name
 * or title has up to six words, none a lowercase one. "The" opens a section
 * heading, which show notes read aloud repeat (`The Divine Council Perspective: ...`).
 */
function kindOf(label: string): LabelKind | undefined {
  if (label.length > MAX_NAME_CHARS) return;
  if (UNNAMED_SPEAKER.test(label)) return 'unnamed';
  if (SHOW_PART.test(label)) return 'part';
  // `and now (Ada: yes) we go`: a word thrown in, and no turn.
  if (isInBrackets(label)) return;

  const unbracketed = label.replace(/(?<=\S) ?(?:\([^()]*\)|\[[^[\]]*\])$/, '');
  if (SENTENCE_BREAK.test(unbracketed.replace(NAME_PERIODS, ''))) return;
  // `Ada Quill she/hers`, then `Ada Quill, CPA`, but not `Thanks Ada, see you at`.
  const full = unbracketed.replace(/,? \p{L}+(?:\/\p{L}+)+$/u, '').replace(NAME_PERIODS, '');
  const [, person, title = ''] = /^(\S+ [^,]+), (.*)$/.exec(full) ?? [];
  const name = person && isCapitalized(title.split(' ')) ? person : full;
  if (!/[\p{L}\d]/u.test(name) || /[.?!…]$/.test(name)) return;

  const words = name.split(' ');
  const isShort = words.length <= MAX_NAME_WORDS;
  const isTitled = isCapitalized(words);
  if (isTitled && isShort && /\p{L}/u.test(name) && !/^The |[.?!,;，、"“”…]/.test(name)) {
    return 'name';
  }
  return isTitled || (isShort && !CLAUSE.test(name)) ? 'unclear' : undefined;
}

// Settling who speaks

/**
 * Settles who speaks each cue. A label that is a speaker moves from the text to
 * `speaker`, and holds for the cues after it, since files print a name once per
 * turn. Any other label stays in the text and ends the turn before it, since the
 * words may be someone else's.
 */
export function resolveSpeakers(cues: Cue[]): Cue[] {
  const isSpeaker = speakerTest(cues.flatMap(({ label }) => label ?? []));
  /**
   * Whether a cue ends the turn before it. Right below a speaker's label, only
   * one written the same way may be another speaker: under `Ada (0:05)`, the
   * line `Quick question: ...` is Ada's.
   */
  const endsTurn = ({ label, speaker }: Cue, above: Label | undefined) =>
    speaker !== undefined ||
    (label !== undefined &&
      (isSpeaker(label) ||
        (!label.isMidSentence && (label.kind === 'part' || !above || above.form === label.form))));

  let current: string | undefined;
  /** The speaker's label that is all the line before holds. */
  let above: Label | undefined;
  for (const [index, cue] of cues.entries()) {
    const { label } = cue;
    const next = cues[index + 1];
    let lone: Label | undefined;
    if (label && isSpeaker(label)) {
      Object.assign(cue, label.times);
      current = label.name;
      if (label.end < cue.text.length) {
        cue.text = cue.text.slice(label.end);
      } else if (next && !endsTurn(next, label)) {
        lone = label;
        cue.text = '';
        // Its time is that of the words below.
        if (next.startS === undefined) Object.assign(next, timesOf(cue.startS, cue.endS));
      } else {
        // Nothing is said under it, so it may be a line of a list.
        current = undefined;
      }
    } else if (endsTurn(cue, above)) {
      // A time without brackets may be a time of day.
      if (label && label.form !== 'bare') Object.assign(cue, label.times);
      current = cue.speaker || undefined;
    }
    cue.speaker = current;
    above = lone;
  }
  return cues;
}

/**
 * Tells a file's speakers from its other labels. A name needs a second use when
 * only a colon marks it. An unclear label needs one too, and names written the
 * same way; with a time in brackets, either will do. One only ever used inside a
 * sentence (`for example: ...`) is a part of it.
 */
export function speakerTest(labels: readonly Label[]): (label: Label) => boolean {
  const uses = new Map<string, number>();
  for (const { name } of labels) uses.set(name, (uses.get(name) ?? 0) + 1);
  const openers = new Set(labels.flatMap((label) => (label.isMidSentence ? [] : label.name)));
  const isRepeated = ({ name }: Label) => (uses.get(name) ?? 0) > 1 && openers.has(name);
  const isNamed = (label: Label) =>
    label.kind === 'unnamed' ||
    (label.kind === 'name' &&
      ((label.form !== 'loose' && label.form !== 'line') || isRepeated(label)));

  const namedForms = new Set(labels.filter(isNamed).map(({ form }) => form));
  return (label) => {
    if (label.kind !== 'unclear') return isNamed(label);
    const isInUse = namedForms.has(label.form);
    return label.form === 'timed' ? isInUse || isRepeated(label) : isInUse && isRepeated(label);
  };
}
