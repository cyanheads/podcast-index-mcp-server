/**
 * @fileoverview Transcript files of every format: which format a file is read as, who speaks,
 * and where passages begin, end and join.
 * @module tests/services/feeds/transcript-parser.test
 */

import { describe, expect, it } from 'vitest';
import { parseTranscript } from '@/services/feeds/transcript-parser.js';
import type { Passage, TranscriptFormat } from '@/services/feeds/types.js';
import { expectLinearCost } from '../../helpers/growth.js';

/** A passage as start, end, speaker and text, with `null` for what it lacks. */
type Row = [startS: number | null, endS: number | null, speaker: string | null, text: string];

function passagesOf(file: string, format: TranscriptFormat, declaredType?: string): Passage[] {
  const result = parseTranscript(file, declaredType);
  if (!result.ok) throw new Error(`Not read as a transcript: ${result.reason}`);
  expect(result.format).toBe(format);
  return result.passages;
}

const rowsOf = (passages: Passage[]) =>
  passages.map(
    ({ endS, speaker, startS, text }): Row => [startS ?? null, endS ?? null, speaker ?? null, text],
  );

const vtt = (cues: string) => rowsOf(passagesOf(`WEBVTT\n\n${cues}`, 'vtt'));
const text = (lines: string) => rowsOf(passagesOf(lines, 'text'));
const html = (markup: string) => rowsOf(passagesOf(markup, 'html'));
const json = (document: unknown) => rowsOf(passagesOf(JSON.stringify(document), 'json'));
/** An SRT file of one-second captions, one after the other. */
const srtOf = (...captions: string[]) =>
  captions
    .map((caption, i) => `${i + 1}\n00:00:0${i},000 --> 00:00:0${i + 1},000\n${caption}\n`)
    .join('\n');
const srt = (...captions: string[]) => rowsOf(passagesOf(srtOf(...captions), 'srt'));

describe('files that are no transcript', () => {
  it.each([
    ['nothing', ''],
    ['whitespace and a byte-order mark', ' \u{FEFF}\r\n '],
    ['WebVTT without a cue', 'WEBVTT\n\nNOTE made by hand\n'],
    [
      'captions without a word',
      'WEBVTT\n\n00:01.000 --> 00:02.000\n\n00:02.000 --> 00:03.000\n<v Ada>',
    ],
    ['JSON without a segment', '{"version":"1.0.0","segments":[]}'],
    ['a bare empty array', '[]'],
    ['JSON whose text is blank', '[{"text":" ","start":1}]'],
    ['HTML that shows nothing', '<p> </p><script>x()</script>'],
  ])('are empty with %s', (_name, file) => {
    expect(parseTranscript(file)).toEqual({ ok: false, reason: 'empty' });
  });

  it.each([
    ['a PDF', '%PDF-1.7 x', 'text/plain'],
    ['RTF', '{\\rtf1 hello}', 'text/plain'],
    ['a binary file', 'PK\u{3}\0x', 'text/plain'],
    ['another JSON document', '{"error":"nope"}', 'application/json'],
    ['a list of something else', '[{"foo":1}]', 'application/json'],
    ['damaged JSON', '{"segments":[', 'application/json'],
    [
      'a login page where captions were declared',
      '<!DOCTYPE html><title>x</title><form>Log in<input></form>',
      'text/vtt',
    ],
    ['an error message where captions were declared', 'Not found', 'application/x-subrip'],
    ['an error page where JSON was declared', '<p>Not found</p>', 'application/json'],
    ['an XML error', '<?xml version="1.0"?><Error><Code>Denied</Code></Error>', 'text/plain'],
  ])('are unreadable with %s', (_name, file, type) => {
    expect(parseTranscript(file, type)).toEqual({ ok: false, reason: 'unreadable' });
  });
});

describe('the format', () => {
  const cue = '00:01.000 --> 00:02.000\nHi';

  it.each<[name: string, file: string, type: string, format: TranscriptFormat]>([
    ['WebVTT by its header', `WEBVTT - Hive Hour\n\n${cue}`, 'application/srt', 'vtt'],
    ['WebVTT without its header by its declared type', cue, 'text/vtt', 'vtt'],
    ['SRT by its first timing', `1\n${cue}`, 'text/plain', 'srt'],
    ['SRT after a byte-order mark', `\u{FEFF}1\n${cue}`, '', 'srt'],
    ['JSON by its bracket', '[ {"text":"Hi"}]', 'text/plain', 'json'],
    ['text that begins with a time in brackets', '[00:04] Hi', 'application/octet-stream', 'text'],
    ['HTML by its first tag', '<p>Hi</p>', 'text/plain', 'html'],
    [
      'HTML after an XML declaration',
      '<?xml version="1.0"?>\n<html><body>Hi</body></html>',
      '',
      'html',
    ],
    ['HTML after some text, by its declared type', 'Hi <b>all</b>', 'text/html', 'html'],
    ['the same without that type', 'Hi <b>all</b>', 'text/plain', 'text'],
    [
      'HTML with times where captions were declared',
      '<time>0:05</time><p>Hi</p>',
      'text/vtt',
      'html',
    ],
    ['text with speakers where captions were declared', 'Speaker 1: Hi', 'application/srt', 'text'],
  ])('is %s', (_name, file, type, format) => {
    expect(parseTranscript(file, type)).toMatchObject({ format, ok: true });
  });
});

describe('WebVTT', () => {
  it('names the speaker of each voice tag, and drops other markup', () => {
    expect(
      vtt(
        '00:01.000 --> 00:02.000 align:left\n<v.loud Bo &amp; Co>Hi <i>all</i>, <c.red>now</c></v>\n\n00:02.000 --> 00:03.000\n<v Ada>No <inaudible> &lt;b&gt;',
      ),
    ).toEqual([
      [1, 2, 'Bo & Co', 'Hi all, now'],
      [2, 3, 'Ada', 'No <inaudible> <b>'],
    ]);
  });

  it('carries a voice on to the cues after it that name none', () => {
    expect(
      vtt(
        '00:01.000 --> 00:02.000\n<v Bo>Hi\n\n00:02.000 --> 00:03.000\nstill me\n\n00:03.000 --> 00:04.000\n<v Ada>No\n\n00:04.000 --> 00:05.000\nnor I',
      ),
    ).toEqual([
      [1, 3, 'Bo', 'Hi still me'],
      [3, 5, 'Ada', 'No nor I'],
    ]);
  });

  it('ends a voice at an empty voice tag', () => {
    expect(
      vtt(
        '00:01.000 --> 00:02.000\n<v Bo>Hi\n\n00:02.000 --> 00:03.000\n<v >who\n\n00:03.000 --> 00:04.000\nknows',
      ),
    ).toEqual([
      [1, 2, 'Bo', 'Hi'],
      [2, 4, null, 'who knows'],
    ]);
  });

  it('credits nobody after a name that is used once, and keeps the name in the text', () => {
    expect(
      vtt(
        '00:01.000 --> 00:02.000\n<v Bo>Hi\n\n00:02.000 --> 00:03.000\nAda Quill: hello\n\n00:03.000 --> 00:04.000\nmore\n\n00:04.000 --> 00:05.000\n<v Bo>ok',
      ),
    ).toEqual([
      [1, 2, 'Bo', 'Hi'],
      [2, 4, null, 'Ada Quill: hello more'],
      [4, 5, 'Bo', 'ok'],
    ]);
  });

  it('is not misled by a colon in a sentence', () => {
    expect(
      vtt("00:01.000 --> 00:02.000\n<v Bo>Hi\n\n00:02.000 --> 00:03.000\nhere's the thing: no"),
    ).toEqual([[1, 3, 'Bo', "Hi here's the thing: no"]]);
  });

  it('splits a cue that two voices share', () => {
    expect(vtt('00:01.000 --> 00:02.000\n<v Bo>Hi</v> <v Ada>Hello')).toEqual([
      [1, 2, 'Bo', 'Hi'],
      [1, 2, 'Ada', 'Hello'],
    ]);
  });

  it('takes a label for the speaker where there are no voice tags', () => {
    expect(
      vtt('00:01.000 --> 00:02.000\nSpeaker 1: Hi\n\n00:02.000 --> 00:03.000\nSpeaker 2: Yes'),
    ).toEqual([
      [1, 2, 'Speaker 1', 'Hi'],
      [2, 3, 'Speaker 2', 'Yes'],
    ]);
  });

  it('skips notes, styles, regions and cue names, and reads short and long times', () => {
    expect(
      vtt(
        'STYLE\n::cue{color:red}\n\nREGION\nid:x\n\nNOTE a\nb\n\nintro\n0:00:01.5 --> 0:00:02.0\nA\n\n2\n00:03.000 --> 00:04.000\nB\n\nC\n\nNOTE x\n\n3\n01:00:04.000 --> 01:00:05.000\nD',
      ),
    ).toEqual([
      [1.5, 4, null, 'A B C'],
      [3_604, 3_605, null, 'D'],
    ]);
  });

  it('drops the times of single words', () => {
    expect(vtt('00:01.000 --> 00:02.000\nwe<00:00:01.500><c> go</c>')).toEqual([
      [1, 2, null, 'we go'],
    ]);
  });

  it('keeps the two lines of a caption apart', () => {
    expect(vtt('00:01.000 --> 00:02.000\none\ntwo<br>three')).toEqual([
      [1, 2, null, 'one two three'],
    ]);
  });
});

describe('SRT', () => {
  it('reads captions with their labels, styles and numbers', () => {
    expect(
      rowsOf(
        passagesOf(
          '\u{FEFF}1\r\n00:00:01,000 --> 00:00:02,000\r\nBo: <font color="red">Hi</font><br>x\r\n\r\n2\r\n00:00:02,000 --> 00:00:03,500\r\n{\\an8}there\r\n\r\n3\r\n00:00:03,500 --> 00:00:04,000\r\nAda: yo\r\n\r\n4\r\n00:00:04,000 --> 00:00:05,000\r\nBo: ok\r\n\r\n5\r\n00:00:05,000 --> 00:00:06,000\r\nAda: k',
          'srt',
        ),
      ),
    ).toEqual([
      [1, 3.5, 'Bo', 'Hi x there'],
      [3.5, 4, 'Ada', 'yo'],
      [4, 5, 'Bo', 'ok'],
      [5, 6, 'Ada', 'k'],
    ]);
  });

  it('carries a label on until the next one', () => {
    expect(srt('Bo: a', 'b', 'Ada: c', 'd', 'Bo: e', 'Ada: f')).toEqual([
      [0, 2, 'Bo', 'a b'],
      [2, 4, 'Ada', 'c d'],
      [4, 5, 'Bo', 'e'],
      [5, 6, 'Ada', 'f'],
    ]);
  });

  it.each([
    [
      'blank lines are missing',
      '1\n00:00:01,000 --> 00:00:02,000\nA\n2\n00:00:02,000 --> 00:00:03,000\nB',
    ],
    [
      'carriage returns are doubled',
      '1\r\r\n00:00:01,000 --> 00:00:02,000\r\r\nA\r\r\n\r\r\n2\r\r\n00:00:02,000 --> 00:00:03,000\r\r\nB',
    ],
    [
      'lines end in a carriage return',
      '1\r00:00:01,000 --> 00:00:02,000\rA\r\r2\r00:00:02,000 --> 00:00:03,000\rB',
    ],
  ])('is read when %s', (_name, file) => {
    expect(rowsOf(passagesOf(file, 'srt'))).toEqual([[1, 3, null, 'A B']]);
  });

  it('keeps a number that is the text of a caption', () => {
    expect(srt('How many?', '42', 'I see.')).toEqual([[0, 3, null, 'How many? 42 I see.']]);
  });

  it('leaves out an end before its start', () => {
    expect(rowsOf(passagesOf('1\n00:00:05,000 --> 00:00:01,000\nA', 'srt'))).toEqual([
      [5, null, null, 'A'],
    ]);
  });

  it('starts a passage where a joined file restarts its clock', () => {
    expect(
      rowsOf(
        passagesOf(
          '1\n00:00:09,000 --> 00:00:10,000\nA\n\n2\n00:00:01,000 --> 00:00:02,000\nB',
          'srt',
        ),
      ),
    ).toEqual([
      [9, 10, null, 'A'],
      [1, 2, null, 'B'],
    ]);
  });
});

describe('labels', () => {
  it.each([
    'Bo',
    'Ada Quill',
    'ADA',
    'Dr. J. Marrow',
    'Cy Marrow Jr.',
    'Ada (Host)',
    'Quill van der Marrow',
    'Íris de la Combe',
    'Ада',
    '主持人',
    'Host 2',
  ])('%s is one when used twice', (name) => {
    expect(srt(`${name}: a`, `${name}: b`)).toEqual([[0, 2, name, 'a b']]);
  });

  it.each(['Speaker 1', 'SPEAKER_00', 'speaker', 'Unknown Speaker', 'Unknown'])(
    '%s is one when used once',
    (name) => {
      expect(srt(`${name}: a`, 'b')).toEqual([[0, 2, name, 'a b']]);
    },
  );

  it.each([
    ['a lowercase word', 'So here is it: a'],
    ['a sentence', 'We won. And: a'],
    ['a heading that opens with an article', 'The Queen Bee: a'],
    ['a question', 'Why? Because: a'],
    ['seven words', 'One Two Three Four Five Six Seven: a'],
    ['a time of day', '10:30 a'],
    ['an address', 'https://example.com a'],
  ])('%s is none, however often it is used', (_name, line) => {
    expect(srt(line, line)).toEqual([[0, 2, null, `${line} ${line}`]]);
  });

  it('can be written with a fullwidth colon', () => {
    expect(text('主持人：你好\n嘉宾：好\n主持人：再见\n嘉宾：好')).toEqual([
      [null, null, '主持人', '你好'],
      [null, null, '嘉宾', '好'],
      [null, null, '主持人', '再见'],
      [null, null, '嘉宾', '好'],
    ]);
  });
});

describe('JSON', () => {
  it('reads the podcast namespace’s segments', () => {
    expect(
      json({
        version: '1.0.0',
        segments: [
          { speaker: 'Ada', startTime: 0.5, endTime: 0.75, body: 'I' },
          { speaker: 'Ada', startTime: 1, endTime: 1.25, body: 'am' },
          { speaker: 'Bo', startTime: 2.75, endTime: 3, body: 'here' },
        ],
      }),
    ).toEqual([
      [0.5, 1.25, 'Ada', 'I am'],
      [2.75, 3, 'Bo', 'here'],
    ]);
  });

  it('reads a bare array of start, end and text', () => {
    expect(
      json([
        { start: 0.46, end: 3.32, text: 'Hi.' },
        { start: 3.7, end: 4.12, text: 'Yes.' },
      ]),
    ).toEqual([[0.46, 4.12, null, 'Hi. Yes.']]);
  });

  it('reads times as text, speakers as numbers, and leaves out what is not a segment', () => {
    expect(
      json({
        segments: [
          { speaker: 0, startTime: '0:01', endTime: 2, body: 'a &amp;' },
          { start: 3, text: 'b' },
          { text: 7 },
          null,
          'x',
        ],
      }),
    ).toEqual([
      [1, 2, '0', 'a &'],
      [3, null, null, 'b'],
    ]);
  });

  it('gives each segment only the speaker it names', () => {
    expect(
      json([{ speaker: 'Ada', text: 'a' }, { text: 'b' }, { speaker: '', text: 'c' }]),
    ).toEqual([
      [null, null, 'Ada', 'a'],
      [null, null, null, 'b c'],
    ]);
  });

  it('makes damaged text well-formed', () => {
    const [passage] = passagesOf('[{"text":"a\\ud800"}]', 'json');
    expect(passage?.text).toBe('a\u{FFFD}');
  });
});

describe('HTML', () => {
  it('reads the podcast namespace’s cites and times', () => {
    expect(
      html(
        '<html><head><title>T</title><style>p{}</style></head><body><cite>Ada:</cite><time>0:00</time><p>Hi all.</p><cite>Bo :</cite><time>[0:09]</time><p>Yes.</p></body></html>',
      ),
    ).toEqual([
      [0, null, 'Ada', 'Hi all.'],
      [9, null, 'Bo', 'Yes.'],
    ]);
  });

  it('knows a cited work, and a time in a sentence, from a speaker and a cue', () => {
    expect(
      html(
        '<cite>Ada</cite><time>0:09</time><p>In <cite>The Hive</cite> at <time>dawn</time> x</p><p>y</p>',
      ),
    ).toEqual([[9, null, 'Ada', 'In The Hive at dawn x y']]);
  });

  it('reads the time of each word, so that every word is a cue', () => {
    const [passage] = passagesOf(
      '<p><span data-t="1.1">Hello</span> <span data-t="1.6">there</span></p>',
      'html',
    );
    expect(passage).toEqual({
      startS: 1.1,
      text: 'Hello there',
      cues: [
        { offset: 0, startS: 1.1 },
        { offset: 6, startS: 1.6 },
      ],
    });
  });

  it('reads labels and times in paragraphs the way text has them', () => {
    expect(html('<p><b>Bo:</b> a</p><p>b</p><p>Ada: c</p><p>Bo: d</p><p>Ada: e<br>f</p>')).toEqual([
      [null, null, 'Bo', 'a b'],
      [null, null, 'Ada', 'c'],
      [null, null, 'Bo', 'd'],
      [null, null, 'Ada', 'e f'],
    ]);
    expect(html('<p>Ada Quill (00:12)</p><p>hey</p>')).toEqual([[12, null, 'Ada Quill', 'hey']]);
  });

  it('reads paragraphs and nothing else', () => {
    expect(html('<p>Welcome &amp; hello.</p>\n<p></p>\n<p>Bye.</p>')).toEqual([
      [null, null, null, 'Welcome & hello. Bye.'],
    ]);
  });
});

describe('plain text', () => {
  it.each<[name: string, lines: string, rows: Row[]]>([
    [
      'times in brackets before names',
      '[00:04] Bo (Host): a\n[01:10] b\n[01:20] Bo (Host): c',
      [
        [4, null, 'Bo (Host)', 'a'],
        [70, null, 'Bo (Host)', 'b c'],
      ],
    ],
    [
      'a time on its own line',
      '00:00:04\na\n\n1:02:03.5\nb',
      [
        [4, null, null, 'a'],
        [3_723.5, null, null, 'b'],
      ],
    ],
    [
      'a name and a time on a line of their own',
      'Ada Quill  0:00  \nHi\n\nBo  0:05  \nyo',
      [
        [0, null, 'Ada Quill', 'Hi'],
        [5, null, 'Bo', 'yo'],
      ],
    ],
    [
      'a name with a time in parentheses',
      'Ada (00:02.541)\nyo\n\nCy [0:09]: z',
      [
        [2.541, null, 'Ada', 'yo'],
        [9, null, 'Cy', 'z'],
      ],
    ],
    [
      'a name with its time on the next line',
      'Speaker 4:\n[0:12]\nlast',
      [[12, null, 'Speaker 4', 'last']],
    ],
    [
      'a time and a name on one line, the words on the next',
      '[0:12] Speaker 4:\nwords',
      [[12, null, 'Speaker 4', 'words']],
    ],
    [
      'ranges, as Whisper prints them',
      '[00:00.000 --> 00:02.000]  Hi there.\n[00:02.000 --> 00:04.000]  Yes.',
      [[0, 4, null, 'Hi there. Yes.']],
    ],
    ['times without brackets, when there are several', '0:01 a\n0:05 b', [[1, null, null, 'a b']]],
    [
      'one line that begins with a time of day',
      '10:30 we left.\nThen home.',
      [[null, null, null, '10:30 we left. Then home.']],
    ],
    [
      'a time of day in a sentence',
      'We met at 10:30\nok',
      [[null, null, null, 'We met at 10:30 ok']],
    ],
    [
      'names alone',
      'Ada: a\n\nb\nBo: c\nAda: d\nBo: e',
      [
        [null, null, 'Ada', 'a b'],
        [null, null, 'Bo', 'c'],
        [null, null, 'Ada', 'd'],
        [null, null, 'Bo', 'e'],
      ],
    ],
  ])('reads %s', (_name, lines, rows) => {
    expect(text(lines)).toEqual(rows);
  });
});

describe('passages', () => {
  it('join the cues of one speaker, and keep where each begins', () => {
    expect(
      passagesOf(
        'WEBVTT\n\n00:01.000 --> 00:02.000\n<v Ada>Hi all\n\n00:02.000 --> 00:04.000\n<v Ada>and welcome',
        'vtt',
      ),
    ).toEqual([
      {
        cues: [
          { offset: 0, startS: 1 },
          { offset: 7, startS: 2 },
        ],
        endS: 4,
        speaker: 'Ada',
        startS: 1,
        text: 'Hi all and welcome',
      },
    ]);
  });

  it('run for up to 60 seconds', () => {
    expect(
      vtt('00:00.000 --> 00:30.000\na\n\n00:30.000 --> 01:00.000\nb\n\n01:00.000 --> 01:01.000\nc'),
    ).toEqual([
      [0, 60, null, 'a b'],
      [60, 61, null, 'c'],
    ]);
    expect(vtt('00:00.000 --> 00:30.000\na\n\n00:30.000 --> 01:00.001\nb')).toHaveLength(2);
  });

  it('hold up to 1,200 characters', () => {
    const captions = (first: number) =>
      passagesOf(srtOf('x'.repeat(first), 'y'.repeat(600)), 'srt').map(({ text }) => text.length);
    expect(captions(599)).toEqual([1_200]);
    expect(captions(600)).toEqual([600, 600]);
  });

  it('split a longer cue after a sentence, and give each piece the time of the cue', () => {
    const sentence = 'The queen lays all day long. ';
    const words = sentence.repeat(60).trim();
    const passages = passagesOf(`WEBVTT\n\n00:05.000 --> 00:09.000\n${words}`, 'vtt');
    expect(passages).toHaveLength(2);
    expect(passages.map(({ text }) => text).join(' ')).toBe(words);
    expect(passages[0]?.text).toBe(sentence.repeat(41).trim());
    expect(passages.map(({ endS, startS }) => [startS, endS])).toEqual([
      [5, 9],
      [5, 9],
    ]);
  });

  it('split at a space when no sentence ends in the second half', () => {
    const words = `Yes. ${'bee '.repeat(400)}`.trim();
    const [first, second] = passagesOf(words, 'text');
    expect(first?.text).toHaveLength(1_200);
    expect(first?.text.endsWith(' bee')).toBe(true);
    expect(`${first?.text} ${second?.text}`).toBe(words);
  });

  it('split unbroken text at the limit, never inside a character', () => {
    const emoji = `a${'🐝'.repeat(1_000)}`;
    const pieces = passagesOf(emoji, 'text').map(({ text }) => text);
    expect(pieces.join('')).toBe(emoji);
    expect(pieces.map((piece) => piece.length)).toEqual([1_199, 802]);
    expect(pieces.every((piece) => piece.isWellFormed())).toBe(true);
  });

  it('let the end of a split cue join what follows', () => {
    const cues = `WEBVTT\n\n00:05.000 --> 00:09.000\n${'x'.repeat(1_200)} y\n\n00:09.000 --> 00:10.000\nz`;
    expect(passagesOf(cues, 'vtt').slice(1)).toEqual([
      {
        cues: [
          { offset: 0, startS: 5 },
          { offset: 2, startS: 9 },
        ],
        endS: 10,
        startS: 5,
        text: 'y z',
      },
    ]);
  });

  it('let a phrase cross the segments of a word-by-word file', () => {
    const words = ['The', 'queen', 'bee', 'pipes.'];
    const [passage] = passagesOf(
      JSON.stringify(words.map((word, i) => ({ start: i, end: i + 0.5, text: word }))),
      'json',
    );
    expect(passage?.text).toBe('The queen bee pipes.');
    expect(
      passage?.cues.map(({ offset, startS }) => [passage.text.slice(offset).split(' ')[0], startS]),
    ).toEqual([
      ['The', 0],
      ['queen', 1],
      ['bee', 2],
      ['pipes.', 3],
    ]);
  });
});

describe('cost', () => {
  const cue = '00:01.000 --> 00:02.000\n';

  it.each<[name: string, make: (size: number) => string, size: number]>([
    ['cues', (size) => `WEBVTT\n\n${`${cue}x\n\n`.repeat(size)}`, 50],
    ['one cue without a space', (size) => `WEBVTT\n\n${cue}${'x'.repeat(size)}`, 2_000],
    ['one cue of stops and quotes', (size) => `WEBVTT\n\n${cue}${'.""""""""'.repeat(size)}`, 200],
    ['voice tags never closed', (size) => `WEBVTT\n\n${cue}${'<v x'.repeat(size)}`, 100],
    ['a voice tag of spaces', (size) => `WEBVTT\n\n${cue}<v${' '.repeat(size)}`, 1_000],
    [
      'words as JSON',
      (size) => `[${'{"start":1,"end":2,"text":"a"},'.repeat(size)}{"text":"b"}]`,
      50,
    ],
    [
      'names, all different',
      (size) => Array.from({ length: size }, (_, i) => `Ab Cd${i}: x\n`).join(''),
      50,
    ],
    [
      'lines that nearly are a name and a time',
      (size) => 'Ab Cd (Ef) (0:0 (0:00 ( \n'.repeat(size),
      50,
    ],
    ['cites never closed', (size) => '<cite>A'.repeat(size), 100],
    ['blank lines', (size) => `x${'\n'.repeat(size)}y`, 2_000],
    ['spaces', (size) => `x${' '.repeat(size)}y`, 2_000],
  ])('grows in proportion to %s', (_name, make, size) => {
    expectLinearCost(make, parseTranscript, size);
  });
});
