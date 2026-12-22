/**
 * @fileoverview Random transcripts: every word comes back in order with its own speaker and
 * time from each format, and passages keep their limits whatever the file holds.
 * @module tests/fuzz/transcript-parser.fuzz.test
 */

import fc from 'fast-check';
import { expect, it } from 'vitest';
import { parseTranscript } from '@/services/feeds/transcript-parser.js';
import type { Passage, TranscriptParseResult } from '@/services/feeds/types.js';

const seed = 20_261_222;

function expectSoundPassages(passages: readonly Passage[]): void {
  for (const { cues, endS, speaker, startS, text } of passages) {
    expect(text).toBe(text.replace(/\s+/g, ' ').trim());
    expect(text).not.toBe('');
    expect(text.length).toBeLessThanOrEqual(1_200);
    expect(speaker).not.toBe('');
    expect(cues[0]?.offset).toBe(0);
    for (const [i, cue] of cues.entries()) {
      // Every cue begins a word.
      if (i > 0) expect(cue.offset).toBeGreaterThan(cues[i - 1]?.offset ?? 0);
      if (i > 0) expect(text[cue.offset - 1]).toBe(' ');
      expect(cue.offset).toBeLessThan(text.length);
    }
    if (startS === undefined) continue;
    expect(cues[0]?.startS).toBe(startS);
    if (endS !== undefined) expect(endS).toBeGreaterThanOrEqual(startS);
    if (cues.length > 1) {
      for (const cue of cues) expect((cue.startS ?? startS) - startS).toBeLessThanOrEqual(60);
    }
  }
}

interface Said {
  speaker: string;
  startS: number;
  text: string;
}

/** Turns of a talk that is strictly in time order. */
const talk = fc
  .array(
    fc.record({
      gapS: fc.integer({ min: 1, max: 40 }),
      speaker: fc.constantFrom('Ada Quill', 'Bo', 'Speaker 1'),
      text: fc
        .array(fc.constantFrom('bees', 'hum', 'so', 'Yes.', 'é', '東京', '5', 'and'), {
          minLength: 1,
          maxLength: 6,
        })
        .map((words) => words.join(' ')),
    }),
    { minLength: 1, maxLength: 12 },
  )
  .map((turns) => {
    let startS = 0;
    return turns.map(({ gapS, ...turn }): Said => {
      startS += gapS;
      return { ...turn, startS };
    });
  });

const clock = (seconds: number, mark: string) =>
  `${new Date(seconds * 1_000).toISOString().slice(11, 19)}${mark}000`;

const WRITERS: Record<string, (talk: Said[]) => string> = {
  html: (said) =>
    said
      .map(
        ({ speaker, startS, text }) =>
          `<cite>${speaker}:</cite><time>${clock(startS, '.')}</time><p>${text}</p>`,
      )
      .join('\n'),
  json: (said) =>
    JSON.stringify({
      segments: said.map(({ text, ...rest }) => ({ ...rest, startTime: rest.startS, body: text })),
    }),
  srt: (said) =>
    said
      .map(
        ({ speaker, startS, text }, i) =>
          `${i + 1}\n${clock(startS, ',')} --> ${clock(startS + 1, ',')}\n${speaker}: ${text}\n`,
      )
      .join('\n'),
  text: (said) =>
    said
      .map(
        ({ speaker, startS, text }) => `${speaker}  ${clock(startS, '.').slice(0, 8)}\n${text}\n`,
      )
      .join('\n'),
  vtt: (said) =>
    `WEBVTT\n\n${said
      .map(
        ({ speaker, startS, text }) =>
          `${clock(startS, '.')} --> ${clock(startS + 1, '.')}\n<v ${speaker}>${text}\n`,
      )
      .join('\n')}`,
};

/** The talk again, one entry for each cue of each passage. */
function said(result: TranscriptParseResult): Said[] {
  if (!result.ok) throw new Error(result.reason);
  return result.passages.flatMap(({ cues, speaker = '', text }) =>
    cues.map(({ offset, startS = Number.NaN }, i) => ({
      speaker,
      startS,
      text: text.slice(offset, cues[i + 1]?.offset).trim(),
    })),
  );
}

it.each(Object.keys(WRITERS))('a talk written as %s comes back cue for cue', (format) => {
  fc.assert(
    fc.property(talk, (turns) => {
      // Without a second use, SRT leaves an ordinary name in the text, since it may be none.
      const spoken = format === 'srt' ? [...turns, ...turns.map(later(turns))] : turns;
      const result = parseTranscript(WRITERS[format]?.(spoken) ?? '');
      expect(result).toMatchObject({ format, ok: true });
      expect(said(result)).toEqual(spoken);
      if (result.ok) expectSoundPassages(result.passages);
    }),
    { numRuns: 150, seed },
  );
});

/** The same turn, said again after the whole talk. */
function later(turns: Said[]): (turn: Said) => Said {
  const end = turns.at(-1)?.startS ?? 0;
  return (turn) => ({ ...turn, startS: turn.startS + end });
}

it('no word of a long text is lost or moved where it is split', () => {
  const piece = fc.constantFrom(
    'bee ',
    'hive. ',
    'x'.repeat(300),
    '🐝'.repeat(90),
    'a! ',
    '。',
    '” ',
  );
  fc.assert(
    fc.property(fc.array(piece, { minLength: 1, maxLength: 60 }), (pieces) => {
      const text = pieces.join('').trim();
      const result = parseTranscript(`WEBVTT\n\n00:01.000 --> 00:02.000\n${text}`);
      if (!result.ok) throw new Error(result.reason);
      expectSoundPassages(result.passages);
      const joined = result.passages.map((passage) => passage.text).join('');
      expect(joined.replaceAll(' ', '')).toBe(text.replaceAll(' ', ''));
      expect(result.passages.every((passage) => passage.text.isWellFormed())).toBe(true);
    }),
    { numRuns: 500, seed },
  );
});

it('any file is read or refused, never an error, and passages stay sound', () => {
  const piece = fc.constantFrom(
    ...['WEBVTT', '\n', '\n\n', '00:01.000 --> 00:02.000', '0:05 --> 0:01', '-->', '1', 'NOTE'],
    ...['<v Ada>', '<v >', '<v', '</v>', '<i>', '<00:01.5>', '{\\an8}', '<inaudible>', '&amp;'],
    ...['Ada: ', 'Bo Thistle: ', 'Speaker 2:', ':', '[0:04]', '(0:09)', '1:02:03', ' ', 'bees hum'],
    ...['<p>', '</p>', '<cite>', '</cite>', '<time>', '</time>', '<span data-t="2">', '<script>'],
    ...[
      '[',
      ']',
      '{',
      '}',
      '{"start":1,"text":"a"}',
      ',',
      '{"segments":[',
      '\0',
      '\ud83d',
      '東京：',
    ],
    'x'.repeat(700),
  );
  const type = fc.constantFrom('', 'text/vtt', 'application/srt', 'application/json', 'text/html');
  let read = 0;
  fc.assert(
    fc.property(fc.array(piece, { maxLength: 40 }), type, (pieces, declared) => {
      const result = parseTranscript(pieces.join(''), declared);
      if (!result.ok) return;
      read++;
      expect(result.passages.length).toBeGreaterThan(0);
      expectSoundPassages(result.passages);
    }),
    { numRuns: 1_500, seed },
  );
  expect(read).toBeGreaterThan(250);
});
