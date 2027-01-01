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

  it('reads a label below a voice that has ended, but none within a voice', () => {
    expect(
      vtt(
        '00:01.000 --> 00:02.000\n<v Bo>Hi</v>\nAda Quill: hello\n\n00:02.000 --> 00:03.000\n<v Bo>Dear\nAda Quill: hello',
      ),
    ).toEqual([
      [1, 2, 'Bo', 'Hi'],
      [1, 2, null, 'Ada Quill: hello'],
      [2, 3, 'Bo', 'Dear Ada Quill: hello'],
    ]);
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

  it('gives each speaker of a shared caption their own words', () => {
    expect(srt('Bo: Hi\nall\nAda: Yo', 'Ada: So<br>Bo: Yes', 'and no')).toEqual([
      [0, 1, 'Bo', 'Hi all'],
      [0, 2, 'Ada', 'Yo So'],
      [1, 3, 'Bo', 'Yes and no'],
    ]);
  });

  it('credits nobody after a label it cannot place', () => {
    expect(srt('Bo: a', 'b', 'Theme music: Here we go!', 'c', 'Bo: d')).toEqual([
      [0, 2, 'Bo', 'a b'],
      [2, 4, null, 'Theme music: Here we go! c'],
      [4, 5, 'Bo', 'd'],
    ]);
  });

  it('goes on with a sentence that wraps before a word with a colon', () => {
    expect(
      srt(
        'Bo: Hi. Some have a\nfood allergy: nuts,',
        'milk. They hear',
        'from us: be calm.',
        'Bo: Ok.',
      ),
    ).toEqual([
      [0, 4, 'Bo', 'Hi. Some have a food allergy: nuts, milk. They hear from us: be calm. Ok.'],
    ]);
    // Nor is it a speaker because it comes back.
    expect(
      srt('Bo: Hi. Take one,\nfor example: x.', 'Or this,\nfor example: y.', 'Bo: Ok.'),
    ).toEqual([[0, 3, 'Bo', 'Hi. Take one, for example: x. Or this, for example: y. Ok.']]);
    // A sentence has ended, or was broken off, so these may be someone else's words.
    for (const before of ['Hi.', 'Hi?”', 'Well…', 'I was —', 'Go-']) {
      expect(srt(`Bo: ${before}\nbell hooks: yes.`, 'Bo: ok.')).toEqual([
        [0, 1, 'Bo', before],
        [0, 1, null, 'bell hooks: yes.'],
        [1, 2, 'Bo', 'ok.'],
      ]);
    }
  });

  it('gives a speaker in lowercase the words that cut into a sentence', () => {
    expect(srt('Bo: Hi. I love the', 'wren: Yes.', 'Bo: story of that.\nwren: Ok.')).toEqual([
      [0, 1, 'Bo', 'Hi. I love the'],
      [1, 2, 'wren', 'Yes.'],
      [2, 3, 'Bo', 'story of that.'],
      [2, 3, 'wren', 'Ok.'],
    ]);
  });

  it('takes no name that a bracket opens, which holds what someone threw in', () => {
    expect(
      srt('Bo: a', 'turn to you\n(Ada Quill: yes), one', 'and you\n[Ada Quill: no]. b', 'Bo: c'),
    ).toEqual([[0, 4, 'Bo', 'a turn to you (Ada Quill: yes), one and you [Ada Quill: no]. b c']]);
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

  it('keeps spoken arrows in caption text', () => {
    expect(srt('Open the menu, then File --> Save.', '--> and done', '100 --> 200')).toEqual([
      [0, 3, null, 'Open the menu, then File --> Save. --> and done 100 --> 200'],
    ]);
  });

  it('reads SRT decimal milliseconds without losing cue 1 or truncating long end times', () => {
    const mixed = [
      '1',
      '00:00:00,49.999999999997 --> 00:00:01,240',
      'Hey everybody, this is Patti.',
      '',
      '2',
      '00:00:01,350 --> 00:00:05,710',
      'Welcome to The Witching Hour.',
      '',
      '10',
      '00:00:50,203.375 --> 00:00:58,43.375',
      'Back from Texas.',
      '',
      '11',
      '00:00:58,183.375 --> 00:01:03,123.375',
      'Flew home today.',
      '',
      '196',
      '00:12:25,226.76500238 --> 00:12:32,156.76500238',
      'Rick was editing later.',
      '',
      '197',
      '00:12:32,200 --> 00:12:35,149.999999999999999',
      'Long end token.',
    ].join('\n');
    expect(rowsOf(passagesOf(mixed, 'srt', 'application/srt'))).toEqual([
      [
        0.05,
        58.043,
        null,
        'Hey everybody, this is Patti. Welcome to The Witching Hour. Back from Texas.',
      ],
      [58.183, 63.123, null, 'Flew home today.'],
      [745.227, 755.15, null, 'Rick was editing later. Long end token.'],
    ]);

    const allDecimal = [
      '1',
      '00:00:55,474.473668306 --> 00:00:57,524.473739832',
      'Welcome to Sisters in Sobriety.',
      '',
      '2',
      '00:00:57,524.473739832 --> 00:00:59,124.473882883',
      'Today our guest is Dr. Alford.',
    ].join('\n');
    expect(rowsOf(passagesOf(allDecimal, 'srt', 'application/srt'))).toEqual([
      [55.474, 59.124, null, 'Welcome to Sisters in Sobriety. Today our guest is Dr. Alford.'],
    ]);
  });

  it('drops unparseable timing-shaped lines and starts an untimed passage', () => {
    const file = [
      '1',
      '00:75:00,000 --> 00:76:00,000',
      'Opening untimed.',
      '',
      '2',
      '00:00:01,000 --> 00:00:02,000',
      'First timed.',
      '',
      '3',
      '00:00:05,000 --> 00:00:01,000',
      'Reversed end.',
      '4',
      '00:00:99,000 --> 00:01:00,000',
      'Bad middle one.',
      '',
      '5',
      '00:00:01,1000.5 --> 00:00:02,000',
      'Bad middle two.',
      '',
      '6',
      '00:00:06,000 --> 00:00:07,000',
      'Back to timed.',
    ].join('\n');
    expect(rowsOf(passagesOf(file, 'srt'))).toEqual([
      [null, null, null, 'Opening untimed.'],
      [1, null, null, 'First timed. Reversed end.'],
      [null, null, null, 'Bad middle one. Bad middle two.'],
      [6, 7, null, 'Back to timed.'],
    ]);

    expect(
      vtt(
        '1\n00:01.000 --> 00:02.000\nHi\n\n2\n00:75:00.000 --> 00:76:00.000\nUntimed\n\n3\n00:03.000 --> 00:04.000\nBye',
      ),
    ).toEqual([
      [1, 2, null, 'Hi'],
      [null, null, null, 'Untimed'],
      [3, 4, null, 'Bye'],
    ]);
  });

  it('marks caption files with zero valid timings as unreadable, keeping note-only WebVTT empty', () => {
    expect(parseTranscript('1\n00:75:00,000 --> 00:76:00,000\nHi', 'application/srt')).toEqual({
      ok: false,
      reason: 'unreadable',
    });
    expect(parseTranscript('1\n00:00:00,1000.5 --> 00:00:01,000\nHi')).toEqual({
      ok: false,
      reason: 'unreadable',
    });
    expect(parseTranscript('WEBVTT\n\n1\n00:75:00.000 --> 00:76:00.000\nHi')).toEqual({
      ok: false,
      reason: 'unreadable',
    });
    expect(parseTranscript('WEBVTT\n\nNOTE\n00:75:00.000 --> 00:76:00.000\n')).toEqual({
      ok: false,
      reason: 'empty',
    });
  });

  it('handles decimal ms, unparseable timing, speakers, and spoken arrows together', () => {
    const file = [
      '1',
      '00:00:00,49.999999999997 --> 00:00:02,000',
      'Bo: Open the menu, then File --> Save.',
      '',
      '2',
      '00:75:00,000 --> 00:76:00,000',
      'Still Bo untimed.',
      '',
      '3',
      '00:00:03,12.5 --> 00:00:05,500',
      'Bo: --> and done.',
    ].join('\n');
    expect(rowsOf(passagesOf(file, 'srt'))).toEqual([
      [0.05, 2, 'Bo', 'Open the menu, then File --> Save.'],
      [null, null, 'Bo', 'Still Bo untimed.'],
      [3.013, 5.5, 'Bo', '--> and done.'],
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
    'Ada Quill, CPA',
    'Ada Quill, Ph.D.',
    'Ada Quill, CEO of Hive Inc., she/her',
    'Ada Quill she/hers',
    'Ada Quill, she/they',
    'Ada she/her (Host)',
    '[Ada]',
    'Dr. Bartholomew Quill-Montgomery (Professor of Apiology)',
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
    ['a note', 'Note: a'],
    ['a part of the show', 'Chapter 3: a'],
    ['a label that may be prose, without a name beside it', 'bell hooks: a'],
  ])('%s is none, however often it is used', (_name, line) => {
    expect(srt(line, line)).toEqual([[0, 2, null, `${line} ${line}`]]);
  });

  it.each([
    'bell hooks',
    'wren',
    'moss (half asleep)',
    'wren, they/them',
    'wren, host',
    'Ada Quill, who keeps bees',
    'The Beekeeper',
    'Bo "Buzz" Marrow',
    'Professor Emeritus Bo Marrow of Hive University Press',
  ])('%s is one when used twice beside a name', (label) => {
    expect(srt('Bo: a', `${label}: b`, 'Bo: c', `${label}: d`)).toEqual([
      [0, 1, 'Bo', 'a'],
      [1, 2, label, 'b'],
      [2, 3, 'Bo', 'c'],
      [3, 4, label, 'd'],
    ]);
  });

  it.each([
    'bell hooks',
    'wren, host',
    'the IT guy',
    '[laughs]',
    '2',
    'Note',
    'Chapter 3',
    'Dr. Bartholomew Quill-Montgomery (Professor of Apiology)',
    'Professor Emeritus Bo Marrow of Hive University Press',
  ])('%s ends the turn before it when used once', (label) => {
    expect(srt('Bo: a', `${label}: b`, 'c', 'Bo: d')).toEqual([
      [0, 1, 'Bo', 'a'],
      [1, 3, null, `${label}: b c`],
      [3, 4, 'Bo', 'd'],
    ]);
  });

  it.each([
    'We won. And',
    'Why? Because',
    "So it's both",
    'And the last plug',
    'What I mean is',
    'And if you have the time today',
    'Well Ada, what we saw at the hive was',
  ])('%s does not end a turn', (clause) => {
    expect(srt('Bo: a', `${clause}: b`, 'Bo: c')).toEqual([[0, 3, 'Bo', `a ${clause}: b c`]]);
  });

  it('stays in the text, credited to nobody, when no words follow it', () => {
    expect(srt('Bo: a', 'Ada:', 'Bo: b', 'Ada:')).toEqual([
      [0, 1, 'Bo', 'a'],
      [1, 2, null, 'Ada:'],
      [2, 3, 'Bo', 'b'],
      [3, 4, null, 'Ada:'],
    ]);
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

  it('carries a cite on to later paragraphs until a label or a heading', () => {
    expect(
      html(
        '<cite>Ada</cite><time>0:01</time><p>My point: a</p><p>b</p><p>bell hooks: c</p><p>d</p><cite>Bo</cite><time>0:05</time><p>e</p><h2 id="x"><a href="#x">Bees</a></h2><p>f</p><cite>Ada</cite><p>g</p>',
      ),
    ).toEqual([
      [1, null, 'Ada', 'My point: a b'],
      [null, null, null, 'bell hooks: c d'],
      [5, null, 'Bo', 'e'],
      [null, null, null, 'Bees f'],
      [null, null, 'Ada', 'g'],
    ]);
  });

  it('knows a heading from the paragraphs around it, and from a speaker', () => {
    expect(html('<h3><cite>Bo</cite></h3><p>a</p><h2>Bees<p>b</p><cite>Bo</cite><p>c</p>')).toEqual(
      [
        [null, null, 'Bo', 'a'],
        [null, null, null, 'Bees b'],
        [null, null, 'Bo', 'c'],
      ],
    );
    expect(html('<h3>Ada (0:01)</h3><p>a</p><h2>Bees</h2><p>b</p>')).toEqual([
      [1, null, 'Ada', 'a'],
      [null, null, null, 'Bees b'],
    ]);
  });

  it('takes a heading for a label only when it holds nothing else', () => {
    // A page that lists its stories, then tells each under its heading.
    expect(
      html(
        '<p>Hives: two are lost.</p><p>A swarm.</p><h3>Hives: two are lost.</h3><p>Bo: a</p><h3>Story two</h3><p>Bo: b</p>',
      ),
    ).toEqual([
      [null, null, null, 'Hives: two are lost. A swarm. Hives: two are lost.'],
      [null, null, 'Bo', 'a'],
      [null, null, null, 'Story two'],
      [null, null, 'Bo', 'b'],
    ]);
    expect(html('<h4>Ada:</h4><p>a</p><h4>Bo:</h4><p>b</p><h4>Ada:</h4><p>c</p>')).toEqual([
      [null, null, 'Ada', 'a'],
      [null, null, null, 'Bo: b'],
      [null, null, 'Ada', 'c'],
    ]);
  });

  it.each<[name: string, cite: string, speaker: string | null]>([
    ['without a speaker', '', null],
    ['below a cite', '<cite>Ada</cite>', 'Ada'],
  ])('takes no word of a word-by-word file %s for a label', (_name, cite, speaker) => {
    expect(
      html(
        `${cite}<p><span data-t="1">Twitter:</span> <span data-t="2">bad.</span> <span data-t="3">Twitter:</span> <span data-t="4">good.</span></p>`,
      ),
    ).toEqual([[1, null, speaker, 'Twitter: bad. Twitter: good.']]);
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

  it('reads Premiere Pro colon timecodes in unmarked HTML without stripping spoken lines', () => {
    const file =
      "<p>00:00:04:59 - 00:00:33:43<br>&nbsp;<br>&nbsp;Think we're a little rusty.<br>&nbsp;<br>&nbsp;00:00:33:43 - 00:00:55:52<br>&nbsp;<br>&nbsp;do.<br>&nbsp;<br>&nbsp;00:01:04:52 - 00:01:25:51<br>&nbsp;<br>&nbsp;Back on track.</p>";
    expect(html(file)).toEqual([
      [4, 55, null, "Think we're a little rusty. do."],
      [64, 85, null, 'Back on track.'],
    ]);
    expect(html('<p>00;00;00;00 - 00;00;24;11</p><p>Unknown</p><p>Welcome back.</p>')).toEqual([
      [0, 24, 'Unknown', 'Welcome back.'],
    ]);
  });
});

describe('plain text', () => {
  it('reads inline clocks in order without turning a continuation into a speaker', () => {
    const line = 'Ada Vale [00:00:06]: A true crime [00:00:30] podcast [0:01:30] is here.';
    for (const [body, format] of [
      [line, 'text'],
      ['<p>' + line + '</p>', 'html'],
    ] as const) {
      const parts = passagesOf(body, format);
      expect(rowsOf(parts)).toEqual([
        [6, null, 'Ada Vale', 'A true crime podcast'],
        [90, null, 'Ada Vale', 'is here.'],
      ]);
      expect(parts[0]?.cues).toEqual([
        { offset: 0, startS: 6 },
        { offset: 13, startS: 30 },
      ]);
    }
    expect(text('[00:00:00] First [00:01:01]\nthen [0:02:03] finally')).toEqual([
      [0, null, null, 'First'],
      [61, null, null, 'then'],
      [123, null, null, 'finally'],
    ]);
    expect(text('We heard [0:01:10] it [0:00:99] again [0:02:20] later.')).toEqual([
      [null, null, null, 'We heard'],
      [70, null, null, 'it [0:00:99] again'],
      [140, null, null, 'later.'],
    ]);
  });

  it('keeps repeated colonless timed names while splitting clocks inside a turn', () => {
    const lines =
      'Jon Evans [00:00:06] First\nSara Miles [00:00:07] Second\nJon Evans [00:00:08] Third\nAnd [00:00:09] more\nSara Miles [00:00:10] Fourth';
    const expected = [
      [6, null, 'Jon Evans', 'First'],
      [7, null, 'Sara Miles', 'Second'],
      [8, null, 'Jon Evans', 'Third And more'],
      [10, null, 'Sara Miles', 'Fourth'],
    ];
    expect(text(lines)).toEqual(expected);
    expect(html(`<p>${lines.replaceAll('\n', '<br>')}</p>`)).toEqual(expected);
  });

  it('keeps each voice in a shared SBV caption with the time of that caption', () => {
    const lines =
      '0:00:01.000,0:00:02.000\nAda: Hi\nBo: Hello\nthere.\n\n0:00:03.000,0:00:04.000\nAda: How are you?\nBo: Very well.';
    const expected = [
      [1, 2, 'Ada', 'Hi'],
      [1, 2, 'Bo', 'Hello there.'],
      [3, 4, 'Ada', 'How are you?'],
      [3, 4, 'Bo', 'Very well.'],
    ];
    expect(text(lines)).toEqual(expected);
    expect(html(`<p>${lines.replaceAll('\n', '<br>')}</p>`)).toEqual(expected);
  });

  it('reads SBV ranges and wrapped captions without inventing a speaker', () => {
    const lines = '0:00:08.080,0:00:13.120\nUnknown\nwords here\n\n0:01:20.100, 0:01:21.800\nNext';
    const expected = [
      [8.08, 13.12, null, 'Unknown words here'],
      [80.1, 81.8, null, 'Next'],
    ];
    expect(text(lines)).toEqual(expected);
    expect(html('<p>' + lines.replaceAll('\n', '<br>') + '</p>')).toEqual(expected);
    const invalid = '0:00:61.000,0:01:04.000';
    expect(text(invalid)).toEqual([[null, null, null, invalid]]);
  });

  it('keeps a lone inline clock and spoken times, and still reads timed labels', () => {
    expect(text('We heard [00:02:30] earlier.')).toEqual([
      [null, null, null, 'We heard [00:02:30] earlier.'],
    ]);
    expect(text('Ada Vale [00:00:06]: Start\nBo James [00:00:07]: Right')).toEqual([
      [6, null, 'Ada Vale', 'Start'],
      [7, null, 'Bo James', 'Right'],
    ]);
    const aside = 'An [inaudible 00:04:12] aside at (2:00) and [02:00] here.';
    expect(text(aside)).toEqual([[null, null, null, aside]]);
    const backwards = 'We heard [0:02:00] middle [0:01:00] end';
    expect(text(backwards)).toEqual([[null, null, null, backwards]]);
  });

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
      'a time in a sentence that begins with a name and a comma',
      'Ada (0:01)\na\nThanks Bo, see you at 10:30\nb\nOkay Bo, let us look at that (0:10)\nc\nBo (0:20)\nd\nHey Ada, the hive opens at 9:00\ne',
      [
        [1, null, 'Ada', 'a Thanks Bo, see you at 10:30 b Okay Bo, let us look at that (0:10) c'],
        [20, null, 'Bo', 'd'],
        [null, null, null, 'Hey Ada, the hive opens at 9:00 e'],
      ],
    ],
    [
      'labels in any casing, with a time on their line',
      'Ada Quill she/hers (0:08)\na\n\nmoss (half asleep) (0:20)\nb\n\nc\n\nMarrow Quill, they/them (0:30)\nd\n\nbell hooks (0:40)\ne',
      [
        [8, null, 'Ada Quill she/hers', 'a'],
        [20, null, 'moss (half asleep)', 'b c'],
        [30, null, 'Marrow Quill, they/them', 'd'],
        [40, null, 'bell hooks', 'e'],
      ],
    ],
    [
      'lowercase labels with times when they recur, and no name does',
      'wren (0:01)\na\nbell hooks (0:02)\nb\nwren (0:03)\nc',
      [
        [1, null, 'wren', 'a'],
        [2, null, null, 'bell hooks (0:02) b'],
        [3, null, 'wren', 'c'],
      ],
    ],
    [
      'names with a suffix before a time',
      'Ada Quill, CPA: [0:14] a\n\nBo Marrow, CEO of Hive Inc.: [0:20] b',
      [
        [14, null, 'Ada Quill, CPA', 'a'],
        [20, null, 'Bo Marrow, CEO of Hive Inc.', 'b'],
      ],
    ],
    [
      'a range beside a name',
      'Ada (0:02 - 0:05)\na\n\nBo [0:05 --> 0:09]: b',
      [
        [2, 5, 'Ada', 'a'],
        [5, 9, 'Bo', 'b'],
      ],
    ],
    [
      'a time among the first words of a turn',
      'Ada: And [0:30] so\n\nAda: I say [1:00] yes\n\nBo: Good. Good to see [1:30] you\n\nBo: ok',
      [
        [null, null, 'Ada', 'And [0:30] so I say [1:00] yes'],
        [null, null, 'Bo', 'Good. Good to see [1:30] you ok'],
      ],
    ],
    [
      'a time among the first words of a line without a label',
      'Ada: a\nAnd [0:30] so\nAda: b',
      [
        [null, null, 'Ada', 'a'],
        [30, null, null, 'And [0:30] so'],
        [null, null, 'Ada', 'b'],
      ],
    ],
    [
      'the first line below a name as that speaker’s, whatever it holds',
      'Ada (0:01)\nTwitter: a\n\nBo (0:05)\nQuick question: b',
      [
        [1, null, 'Ada', 'Twitter: a'],
        [5, null, 'Bo', 'Quick question: b'],
      ],
    ],
    [
      'a name with nothing under it but another label as no turn',
      'Ada: a\nBo: b\nAda:\nbell hooks: c\nBo: d\nTheme music:\ne',
      [
        [null, null, 'Ada', 'a'],
        [null, null, 'Bo', 'b'],
        [null, null, null, 'Ada: bell hooks: c'],
        [null, null, 'Bo', 'd'],
        [null, null, null, 'Theme music: e'],
      ],
    ],
    [
      'parts of the show, and a list of them, as nobody’s words',
      'Welcome (0:00)\nMeeting the queen (4:20)\n\nAda (0:02)\na\n\nChapter 3 (4:20)\nb',
      [
        [0, null, null, 'Welcome (0:00)'],
        [260, null, null, 'Meeting the queen (4:20)'],
        [2, null, 'Ada', 'a'],
        [260, null, null, 'Chapter 3 (4:20) b'],
      ],
    ],
    [
      'an unplaced label without brackets as the end of a turn, and its time as text',
      'Ada 0:01\na\nbell hooks 0:20\nb',
      [
        [1, null, 'Ada', 'a'],
        [null, null, null, 'bell hooks 0:20 b'],
      ],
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
    [
      'Premiere Pro semicolon timecodes with Unknown on first use',
      '00;00;24;16 - 00;00;49;21\nUnknown\nHe was at Honeywell.',
      [[24, 49, 'Unknown', 'He was at Honeywell.']],
    ],
    [
      'Premiere Pro semicolon timecodes with Speaker 1 and unnamed variants',
      '00;00;00;00 - 00;00;22;03\nSpeaker 1\nFirst paragraph.\n\n00;00;22;09 - 00;00;50;19\nSPEAKER_00\nSecond paragraph.\n\n00;00;50;21 - 00;01;16;12\nUnknown Speaker\nThird paragraph.',
      [
        [0, 22, 'Speaker 1', 'First paragraph.'],
        [22, 50, 'SPEAKER_00', 'Second paragraph.'],
        [50, 76, 'Unknown Speaker', 'Third paragraph.'],
      ],
    ],
    [
      'Premiere Pro colon, mixed, and arrow/dash timecode ranges',
      '00:00:04:59 – 00:00:33:43\nFirst.\n\n00:00:33;43 — 00:00:55;52\nSecond.\n\n00:01:04:52 --> 00:01:25:51\nThird.',
      [
        [4, 55, null, 'First. Second.'],
        [64, 85, null, 'Third.'],
      ],
    ],
    [
      'repeated colonless speaker names, keeping spoken colons and single-use lines',
      '00;00;00;00 - 00;00;10;00\nAda Quill\nQuick question: how does it work?\n\n00;00;10;05 - 00;00;20;00\nOkay\nJust one line.\n\n00;00;20;05 - 00;00;30;00\nAda Quill\nHere is the answer.',
      [
        [0, 10, 'Ada Quill', 'Quick question: how does it work?'],
        [10, null, null, 'Okay Just one line.'],
        [20, 30, 'Ada Quill', 'Here is the answer.'],
      ],
    ],
    [
      'colonless speakers after a regular standalone clock time, never across a blank line',
      '00:00:04\nSpeaker 1\nHi there.\n\n00:01:10\nAda\n\nStill talking.\n\n00:02:20\nAda\n\nAgain.',
      [
        [4, null, 'Speaker 1', 'Hi there.'],
        [70, null, 'Speaker 1', 'Ada Still talking.'],
        [140, null, 'Speaker 1', 'Ada Again.'],
      ],
    ],
    [
      'single-line timed blocks whose text happens to look like a name',
      '00;00;00;00 - 00;00;05;00\nUnknown\n\n00;00;05;00 - 00;00;10;00\nSpeaker 1',
      [[0, 10, null, 'Unknown Speaker 1']],
    ],
    [
      'invalid timecode ranges and invalid standalone/bracketed/bare clock values as text',
      '00;75;00;00 - 00;76;00;00\n00:00:00:00 - 00:75:00:00\n00:75:00\n[00:75:00] hello',
      [
        [
          null,
          null,
          null,
          '00;75;00;00 - 00;76;00;00 00:00:00:00 - 00:75:00:00 00:75:00 [00:75:00] hello',
        ],
      ],
    ],
    [
      'invalid bare clock lines alongside valid bare times without dropping text',
      '0:01 a\n0:05 b\n00:75:00 c',
      [[1, null, null, 'a b 00:75:00 c']],
    ],
    [
      'reversed Premiere Pro timecode range by leaving out the end',
      '00;00;49;21 - 00;00;24;16\nUnknown\nReversed range.',
      [[49, null, 'Unknown', 'Reversed range.']],
    ],
    [
      'lowercase colonless speaker when repeated beside a named colonless speaker',
      '00;00;00;00 - 00;00;10;00\nSpeaker 1\nHi.\n\n00;00;10;00 - 00;00;20;00\nbell hooks\nOne.\n\n00;00;20;00 - 00;00;30;00\nbell hooks\nTwo.',
      [
        [0, 10, 'Speaker 1', 'Hi.'],
        [10, 30, 'bell hooks', 'One. Two.'],
      ],
    ],
    [
      'blank line between a standalone timecode and a name-like line without stripping it',
      '00;00;00;00 - 00;00;10;00\n\nUnknown\nHello.',
      [[0, null, null, 'Unknown Hello.']],
    ],
  ])('reads %s', (_name, lines, rows) => {
    expect(text(lines)).toEqual(rows);
  });

  it('accepts Premiere Pro plain text even when misdeclared as application/srt', () => {
    expect(
      rowsOf(
        passagesOf(
          '00;00;24;16 - 00;00;49;21\nUnknown\nHe was at Honeywell.',
          'text',
          'application/srt',
        ),
      ),
    ).toEqual([[24, 49, 'Unknown', 'He was at Honeywell.']]);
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

  it('have no end when the only one given is before their start', () => {
    expect(
      json([
        { start: 30, text: 'a' },
        { end: 9, text: 'b' },
      ]),
    ).toEqual([[30, null, null, 'a b']]);
    expect(
      json([
        { start: 30, text: 'a' },
        { end: 9, text: 'b' },
        { end: 40, text: 'c' },
      ]),
    ).toEqual([[30, 40, null, 'a b c']]);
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

describe('limits', () => {
  const CUE = '00:01.000 --> 00:02.000\n';

  it.each<[name: string, make: (count: number) => string]>([
    ['lines of text', (count) => 'a\n'.repeat(count)],
    ['captions', (count) => `WEBVTT\n\n${`${CUE}a\n\n`.repeat(count)}`],
    ['words as JSON', (count) => `[${'{"text":"a"},'.repeat(count - 1)}{"text":"a"}]`],
    ['paragraphs of HTML', (count) => '<p>a'.repeat(count)],
  ])('a file may have 250,000 %s', (_name, make) => {
    expect(parseTranscript(make(250_000)).ok).toBe(true);
    expect(parseTranscript(make(250_001))).toEqual({ ok: false, reason: 'too_large' });
  });

  it('blank lines do not count', () => {
    expect(text(`${'\n'.repeat(300_000)}a\n${' \n'.repeat(300_000)}b`)).toEqual([
      [null, null, null, 'a b'],
    ]);
  });

  it('a name before a colon is no speaker past 1,000 characters', () => {
    const name = `Ada ${'Q'.repeat(996)}`;
    const turn = (label: string) => `${label}: one\nBo Lin: two\n${label}: three\nBo Lin: four`;
    expect(text(turn(name))[0]).toEqual([null, null, name, 'one']);
    expect(text(turn(`${name}Q`))[0]?.[2]).toBeNull();
  });

  it.each<[name: string, make: (speaker: string) => string]>([
    ['a voice tag', (speaker) => `WEBVTT\n\n${CUE}<v ${speaker}>a`],
    ['JSON', (speaker) => JSON.stringify([{ speaker, text: 'a' }])],
    ['a cite', (speaker) => `<cite>${speaker}:</cite><p>a</p>`],
  ])('a file is unreadable when %s names a speaker in over 1,000 characters', (_name, make) => {
    const speaker = 'Q'.repeat(1_000);
    expect(parseTranscript(make(speaker))).toMatchObject({ ok: true, passages: [{ speaker }] });
    expect(parseTranscript(make(`${speaker}Q`))).toEqual({ ok: false, reason: 'unreadable' });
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
    ['turns of the same two labels', (size) => 'Ab Cd: x\nab cd: y\n'.repeat(size), 50],
    ['labels with times', (size) => 'Ab Cd (0:01)\nx\nab cd (0:02)\ny\n'.repeat(size), 50],
    ['a label that never ends', (size) => `Ab${' cd,'.repeat(size)}`, 1_000],
    ['a label of many words', (size) => `Ab${' Cd,'.repeat(size)}: x`, 1_000],
    ['a label of brackets', (size) => `Ab${' ('.repeat(size)}: x`, 1_000],
    ['a label of periods', (size) => `Ab ${'a.'.repeat(size)}: x`, 1_000],
    ['captions of labels', (size) => `WEBVTT\n\n${cue}${'Ab Cd: x\n'.repeat(size)}`, 50],
    [
      'captions that wrap before a colon',
      (size) => `WEBVTT\n\n${cue}Ab: x.\n${'ab cd,\nab: x\n'.repeat(size)}`,
      50,
    ],
    ['a caption of many lines', (size) => `WEBVTT\n\n${cue}${'and a\n'.repeat(size)}x.`, 100],
    ['headings never closed', (size) => '<h2>A<p>b'.repeat(size), 100],
    ['cites never closed', (size) => '<cite>A'.repeat(size), 100],
    ['blank lines', (size) => `x${'\n'.repeat(size)}y`, 2_000],
    ['spaces', (size) => `x${' '.repeat(size)}y`, 2_000],
    ['section-prefixed line with trailing newline', (size) => `${'§1 x'.repeat(size)}\ny`, 500],
    ['blank CRLF lines', (size) => `x\n${'  \r\n'.repeat(size)}y`, 1_000],
    ['only blank CRLF lines', (size) => '  \r\n'.repeat(size), 1_000],
    [
      'long clock-like prefix before arrow',
      (size) => `1\n00:00:01,000 --> 00:00:02,000\na\n\n2\n0:0${':.,;0'.repeat(size)} --> 0:03\nb`,
      500,
    ],
    [
      'long decimal-ms end token',
      (size) => `1\n00:00:01,000 --> 00:00:02,49.${'9'.repeat(size)}\na`,
      1_000,
    ],
    ['repeated timing arrow openers', (size) => '0:0 --> '.repeat(size), 500],
    [
      'many unparseable timing cues',
      (size) =>
        `1\n00:00:01,000 --> 00:00:02,000\na\n\n${'2\n00:75:00,000 --> 00:76:00,000\nb\n\n'.repeat(size)}`,
      50,
    ],
    ['repeated semicolon timecode openers', (size) => '00;00;00;00 - '.repeat(size), 500],
    ['inline clocks', (size) => 'x [0:01:01] '.repeat(size), 50],
    ['incomplete clocks', (size) => '[00:00:00'.repeat(size), 100],
    ['SBV captions', (size) => '0:00:01.010,0:00:02.000\nHello\nthere\n\n'.repeat(size), 50],
    ['repeated colon timecode openers', (size) => '00:00:00:00 - '.repeat(size), 500],
    [
      'Premiere Pro blocks with colonless speakers',
      (size) => '00;00;00;00 - 00;00;01;00\nUnknown\nx\n\n'.repeat(size),
      50,
    ],
    [
      'long line after standalone timecode',
      (size) => `00;00;00;00 - 00;00;01;00\n${'Ab '.repeat(size)}\nx`,
      500,
    ],
  ])('grows in proportion to %s', (_name, make, size) => {
    expectLinearCost(make, parseTranscript, size);
  });
});
