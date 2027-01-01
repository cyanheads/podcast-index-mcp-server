/**
 * @fileoverview Reading a transcript by the page or from a moment, and searching it: matches with
 * the time of their own words, phrases that run on, and what is said when nothing matches.
 * @module tests/services/feeds/feed-index.transcripts.test
 */

import { describe, expect, it } from 'vitest';
import type { PassageRange } from '@/services/feeds/feed-operations.js';
import { parseQuery } from '@/services/text/query-parser.js';
import { ask, FEED, TRANSCRIPT } from '../../helpers/feed-index.js';

/** `75` as `00:01:15.000`. */
const clock = (second: number) => `${new Date(second * 1_000).toISOString().slice(11, 23)}`;

/** Captions, each with its start and end in seconds. `Ana: …` gives the speaker. */
function vtt(...cues: [startS: number, endS: number, text: string][]): string {
  const lines = cues.map(
    ([startS, endS, text]) =>
      `${clock(startS)} --> ${clock(endS)}\n${text.replace(/^(\w+): /, '<v $1>')}\n`,
  );
  return `WEBVTT\n\n${lines.join('\n')}`;
}

/** One transcript with word-level times: a word every second, half a second long. */
const words = (text: string, speaker?: string) =>
  JSON.stringify({
    segments: text.split(' ').map((body, second) => ({
      body,
      endTime: second + 0.5,
      startTime: second,
      ...(speaker && { speaker }),
    })),
  });

const read = (text: string, range: Partial<PassageRange> = {}, declaredType = 'text/vtt') =>
  ask(
    text,
    { limit: 100, offset: 0, operation: 'passages', ...range },
    { ...TRANSCRIPT, declaredType },
  );

const search = (text: string, query: string, count = 10, declaredType = 'text/vtt') =>
  ask(
    text,
    { count, operation: 'search', query: parseQuery(query) },
    { ...TRANSCRIPT, declaredType },
  );

/** The passages that match, by index and time. */
const at = (text: string, query: string) =>
  search(text, query).matches.map(({ passage, startS }) => [passage, startS]);

/** Four passages: 0–50 s, 50–100 s, then 100–110 s by Bo, and 110–120 s. */
const TALK = vtt(
  [0, 20, 'Ana: Welcome to the show about bees.'],
  [20, 50, 'Ana: Today the pacific is calm.'],
  [50, 80, 'Ana: We measure high'],
  [80, 100, 'Ana: pressure every day.'],
  [100, 110, 'Bo: It is a high'],
  [110, 120, 'Ana: honey yield.'],
);

it('places expanded terms at their own cue and counts the caller’s terms once', () => {
  const talk = words('C++20 C# ecommerce كتاب Spider-Man');
  const find = (q: string) => search(talk, q, 10, 'application/json');
  for (const [query, startS] of [
    ['C++', 0],
    ['C♯', 1],
    ['e-commerce', 2],
    ['کتاب', 3],
  ] as const) {
    expect(find(query).matches).toMatchObject([{ startS }]);
  }
  for (const q of ['c', '"e-commerce"', '"کتاب"', 'spiderman', 'C++ -e-commerce'])
    expect(find(q).matches).toEqual([]);
  expect(find('C++ e-commerce absent').noMatch).toEqual([
    { word: 'C++', passages: 1 },
    { word: 'e-commerce', passages: 1 },
    { word: 'absent', passages: 0 },
  ]);
});

it('checks keyboard variants on either side of a crossing phrase, including exclusions', () => {
  const talk = vtt([0, 50, 'Ana: كتاب great'], [50, 100, 'Ana: show']);
  expect(read(talk).totalPassages).toBe(2);
  expect(at(talk, '"great show" کتاب')).toEqual([[0, 0]]);
  expect(at(talk, '"great show" -کتاب')).toEqual([]);
  expect(at(talk, '"great show" "کتاب"')).toEqual([]);
});

describe('a page of passages', () => {
  it('has every field of each passage, and where the next page begins', () => {
    expect(read(TALK, { limit: 2, offset: 1 })).toEqual({
      format: 'vtt',
      isTimed: true,
      nextOffset: 3,
      passages: [
        {
          endS: 100,
          index: 1,
          speaker: 'Ana',
          startS: 50,
          text: 'We measure high pressure every day.',
        },
        { endS: 110, index: 2, speaker: 'Bo', startS: 100, text: 'It is a high' },
      ],
      totalPassages: 4,
    });
  });

  it('that reaches the end names no next page', () => {
    expect(read(TALK, { limit: 3 })).toMatchObject({ nextOffset: 3 });
    expect(read(TALK, { limit: 4 })).not.toHaveProperty('nextOffset');
    expect(read(TALK, { limit: 4, offset: 3 })).not.toHaveProperty('nextOffset');
  });

  it('past the end is empty', () => {
    for (const offset of [4, 99]) {
      expect(read(TALK, { offset })).toEqual({
        format: 'vtt',
        isTimed: true,
        passages: [],
        totalPassages: 4,
      });
    }
  });

  it('leaves out what the file does not say', () => {
    const text = 'Bees are calm.\n\nHoney is slow.';
    const page = read(text, {}, 'text/plain');
    expect(page).toMatchObject({ format: 'text', isTimed: false });
    for (const passage of page.passages)
      expect(Object.keys(passage).sort()).toEqual(['index', 'text']);
  });
});

describe('a page from a moment', () => {
  /** The index of the first passage of the page. */
  const from = (text: string, fromS: number) => read(text, { fromS }).passages[0]?.index;

  it('begins at the passage the moment falls in', () => {
    expect([0, 49.9, 50, 99, 100, 109.9, 110].map((second) => from(TALK, second))).toEqual([
      0, 0, 1, 1, 2, 2, 3,
    ]);
  });

  it('begins at the first or the last passage when the moment is before or after them all', () => {
    const late = vtt([30, 40, 'Ana: one'], [40, 50, 'Bo: two'], [50, 60, 'Ana: three']);
    expect(from(late, 0)).toBe(0);
    expect(from(late, 5_000)).toBe(2);
    expect(read(late, { fromS: 5_000, limit: 5 })).not.toHaveProperty('nextOffset');
  });

  it('begins at the first of the passages that start together', () => {
    const chorus = vtt([0, 10, 'Ana: one'], [10, 20, 'Bo: two'], [10, 20, 'Ana: three']);
    expect([9, 10, 15, 30].map((second) => from(chorus, second))).toEqual([0, 1, 1, 1]);
  });

  it('between two passages begins at the one before', () => {
    const gap = vtt([0, 10, 'Ana: one'], [60, 70, 'Bo: two'], [70, 80, 'Ana: three']);
    expect([10, 30, 59.9, 60].map((second) => from(gap, second))).toEqual([0, 0, 0, 1]);
  });

  it('goes on from there, and counts for nothing beside an offset', () => {
    expect(read(TALK, { fromS: 50, limit: 1 })).toMatchObject({
      nextOffset: 2,
      passages: [{ index: 1 }],
    });
    expect(read(TALK, { fromS: 110, limit: 1, offset: 1 }).passages[0]?.index).toBe(1);
  });

  it('is found the first time the clock passes it, in a file whose clock starts over', () => {
    const joined = vtt(
      [0, 50, 'Ana: one'],
      [50, 100, 'Bo: two'],
      [0, 50, 'Ana: three'],
      [50, 100, 'Bo: four'],
      [100, 150, 'Ana: five'],
    );
    expect(read(joined).totalPassages).toBe(5);
    expect([0, 10, 50, 99].map((second) => from(joined, second))).toEqual([0, 0, 1, 1]);
    // Only the second part gets as far as this.
    expect([100, 140, 500].map((second) => from(joined, second))).toEqual([4, 4, 4]);
  });

  it('begins at the start of a file without times', () => {
    const page = read(
      'Ana: Hello there.\nBo: Hi.\nAna: Bye.\nBo: Bye.',
      { fromS: 30, limit: 1 },
      'text/plain',
    );
    expect(page).toMatchObject({ isTimed: false, passages: [{ index: 0 }] });
  });
});

describe('a match', () => {
  it('has the time of its own words, and the whole passage as its text', () => {
    expect(search(TALK, 'pacific')).toEqual({
      format: 'vtt',
      matches: [
        {
          endS: 50,
          passage: 0,
          passageStartS: 0,
          speaker: 'Ana',
          startS: 20,
          text: 'Welcome to the show about bees. Today the pacific is calm.',
        },
      ],
      totalMatches: 1,
      totalPassages: 4,
    });
  });

  it('of several words has the time of the earliest', () => {
    expect(at(TALK, 'calm welcome')).toEqual([[0, 0]]);
    expect(at(TALK, 'day pressure')).toEqual([[1, 80]]);
  });

  it('has the time of its word where the file times each word', () => {
    const json = words('we need high pressure in there', 'SPEAKER_00');
    expect(search(json, '"high pressure"', 1, 'application/json').matches).toEqual([
      {
        endS: 5.5,
        passage: 0,
        passageStartS: 0,
        speaker: 'SPEAKER_00',
        startS: 2,
        text: 'we need high pressure in there',
      },
    ]);
  });

  it('has no time or speaker when the file gives none', () => {
    const { matches } = search('Bees are calm.', 'calm', 1, 'text/plain');
    expect(matches).toEqual([{ passage: 0, text: 'Bees are calm.' }]);
  });

  /** Bo speaks first. Ana's passage begins at 0:58, and she says "smoke" at 1:35. */
  it.each([
    [
      'vtt',
      'text/vtt',
      vtt([0, 58, 'Bo: Hello.'], [58, 95, 'Ana: Good evening.'], [95, 114, 'Ana: With smoke.']),
    ],
    [
      'srt',
      'application/srt',
      [
        '1\n00:00:00,000 --> 00:00:58,000\nBo: Hello.',
        '2\n00:00:58,000 --> 00:01:35,000\nAna: Good evening.',
        '3\n00:01:35,000 --> 00:01:54,000\nAna: With smoke.',
      ].join('\n\n'),
    ],
    [
      'json',
      'application/json',
      JSON.stringify({
        segments: [
          { body: 'Hello.', endTime: 58, speaker: 'Bo', startTime: 0 },
          { body: 'Good evening.', endTime: 95, speaker: 'Ana', startTime: 58 },
          { body: 'With smoke.', endTime: 114, speaker: 'Ana', startTime: 95 },
        ],
      }),
    ],
    [
      'html',
      'text/html',
      [
        '<cite>Bo:</cite><time>0:00</time><p>Hello.</p>',
        '<cite>Ana:</cite><time>0:58</time><p>Good evening.</p>',
        '<cite>Ana:</cite><time>1:35</time><p>With smoke.</p>',
      ].join(''),
    ],
    [
      'text',
      'text/plain',
      '[00:00] Bo: Hello.\n[00:58] Ana: Good evening.\n[01:35] Ana: With smoke.',
    ],
  ])('in %s has the start of its passage too, as a page gives it', (format, type, text) => {
    const found = search(text, 'smoke', 1, type);
    expect(found).toMatchObject({
      format,
      matches: [{ passage: 1, passageStartS: 58, startS: 95 }],
    });
    expect(read(text, { limit: 1, offset: 1 }, type).passages[0]?.startS).toBe(58);
  });

  it('in the first words of its passage has both times, and they are equal', () => {
    expect(search(TALK, 'measure').matches).toMatchObject([{ passageStartS: 50, startS: 50 }]);
    // The file gives no time for the word itself, so it has that of the passage.
    const segments = [{ body: 'Hello there.', endTime: 9, startTime: 4 }, { body: 'With smoke.' }];
    const json = JSON.stringify({ segments });
    expect(search(json, 'smoke', 1, 'application/json').matches).toMatchObject([
      { passageStartS: 4, startS: 4 },
    ]);
  });

  it('has neither time when the file gives only an end', () => {
    const json = JSON.stringify({ segments: [{ body: 'With smoke.', endTime: 9 }] });
    expect(search(json, 'smoke', 1, 'application/json').matches).toEqual([
      { endS: 9, passage: 0, text: 'With smoke.' },
    ]);
  });

  it('needs all of the query in one passage, and none of what it excludes', () => {
    expect(at(TALK, 'high')).toEqual([
      [1, 50],
      [2, 100],
    ]);
    expect(at(TALK, 'high -pressure')).toEqual([[2, 100]]);
    expect(at(TALK, 'high pressure OR honey')).toEqual([[1, 50]]);
    expect(at(TALK, '-high')).toEqual([
      [0, 0],
      [3, 110],
    ]);
  });

  it('folds Greek accents and Russian yo, while keeping transcripts literal for %', () => {
    const multi = vtt(
      [0, 20, 'Ana: Ελλάδα και Μαΐου.'],
      [20, 40, 'Ana: ἀγαθός τῇ ᾼ ῥυθμός.'],
      [40, 60, 'Bo: Чёрный мёд и 99% невидимый.'],
      [60, 80, 'Ana: Йод и їжак і ўрад.'],
    );
    for (const query of ['Ελλάδα', 'ΕΛΛΑΔΑ', 'Ελλαδα', 'Ελλα\u0301δα', 'Μαιου']) {
      expect(at(multi, query), query).toEqual([[0, 0]]);
    }
    for (const query of ['αγαθος', 'τη', 'α', 'ρυθμος']) {
      expect(at(multi, query), query).toEqual([[0, 20]]);
    }
    for (const query of ['Чёрный', 'Черный', 'ЧЁРНЫЙ', 'ме\u0308д', 'мед']) {
      expect(at(multi, query), query).toEqual([[1, 40]]);
    }
    expect(at(multi, 'иод')).toEqual([]);
    expect(at(multi, 'іжак')).toEqual([]);
    expect(at(multi, 'урад')).toEqual([]);
    // Transcripts match % as written: "percent" does not match "99%".
    expect(at(multi, '99 невидимый')).toEqual([[1, 40]]);
    expect(at(multi, '99 percent')).toEqual([]);
  });
});

describe('more matches than asked for', () => {
  it('are counted, and the first left out says where to go on', () => {
    const all = search(TALK, 'high OR honey', 3);
    expect(all.matches.map(({ passage }) => passage)).toEqual([1, 2, 3]);
    expect(all).not.toHaveProperty('nextPassage');
    expect(search(TALK, 'high OR honey', 1)).toMatchObject({
      matches: [{ passage: 1 }],
      nextPassage: 2,
      totalMatches: 3,
    });
    expect(search(TALK, 'high OR honey', 2)).toMatchObject({ nextPassage: 3, totalMatches: 3 });
  });
});

describe('a phrase', () => {
  it('keeps a Catalan split inside one passage, with the time of the matched cue', () => {
    const file = vtt(
      [0, 10, 'Ana: ni el la ni il la'],
      [10, 40, 'Ana: El col·legi'],
      [40, 70, 'Ana: nou de Barcelona'],
    );
    expect(at(file, 'ella OR illa')).toEqual([]);
    expect(at(file, '"el la" -el·la')).toEqual([[0, 0]]);
    expect(at(file, '"el la" OR el·la')).toEqual([[0, 0]]);
    expect(at(file, 'collegi')).toEqual([[0, 10]]);
    expect(at(file, '"collegi nou"')).toEqual([[0, 10]]);
    expect(at(file, 'ni -collegi')).toEqual([]);
    expect(at(vtt([0, 40, 'Ana: El col'], [40, 70, 'Ana: legi nou']), 'collegi')).toEqual([]);
    expect(at(vtt([0, 40, 'Ana: El col'], [40, 70, 'Ana: legi nou']), 'col·legi')).toEqual([]);
    expect(at(vtt([0, 5, 'El collegi']), 'col·legi')).toEqual([[0, 0]]);
    expect(search(file, 'collegi absent').noMatch).toEqual([
      { word: 'collegi', passages: 1 },
      { word: 'absent', passages: 0 },
    ]);
    expect(search(file, 'col·legi absent').noMatch).toEqual([
      { word: 'col·legi', passages: 1 },
      { word: 'absent', passages: 0 },
    ]);
  });
  /** Two passages of one speaker, since together they pass a minute. */
  const cut = vtt(
    [0, 30, 'Ana: the sea is calm'],
    [30, 50, 'Ana: and high'],
    [50, 80, 'Ana: pressure every day'],
  );

  it('may begin in one passage and end in the next of the same speaker', () => {
    expect(read(cut).passages.map(({ text }) => text)).toEqual([
      'the sea is calm and high',
      'pressure every day',
    ]);
    expect(search(cut, '"high pressure"')).toEqual({
      format: 'vtt',
      matches: [
        {
          endS: 80,
          passage: 0,
          passageStartS: 0,
          speaker: 'Ana',
          startS: 30,
          text: 'the sea is calm and high pressure every day',
        },
      ],
      totalMatches: 1,
      totalPassages: 2,
    });
  });

  it('that does so may have the other words of the query on either side', () => {
    expect(at(cut, 'sea "high pressure" day')).toEqual([[0, 0]]);
    expect(search(cut, '"high pressure" -day').totalMatches).toBe(0);
    expect(search(cut, '"high pressure" -sea').totalMatches).toBe(0);
    // Without such a phrase, words still have to meet in one passage.
    expect(search(cut, 'sea day').totalMatches).toBe(0);
  });

  it('that begins where no time is given has only the end', () => {
    const segments = [{ body: 'calm and high' }, { body: 'pressure', endTime: 49, startTime: 40 }];
    const json = JSON.stringify({ segments });
    expect(search(json, '"high pressure"', 1, 'application/json').matches).toEqual([
      { endS: 49, passage: 0, text: 'calm and high pressure' },
    ]);
  });

  it('that ends on a clock that started over has no end', () => {
    const early = [
      [5, 10, 'Ana: the sea is calm'],
      [30, 50, 'Ana: and high'],
    ] as const satisfies Parameters<typeof vtt>;
    const across = (...cues: Parameters<typeof vtt>) =>
      search(vtt(...cues), '"high pressure"').matches;
    const text = 'the sea is calm and high pressure';
    const [passage, speaker] = [0, 'Ana'];

    expect(across([3_000, 3_050, 'Ana: calm and high'], [0, 20, 'Ana: pressure'])).toEqual([
      { passage, passageStartS: 3_000, speaker, startS: 3_000, text: 'calm and high pressure' },
    ]);
    // After the passage begins, and still before the words are said.
    expect(across(...early, [0, 29, 'Ana: pressure'])).toEqual([
      { passage, passageStartS: 5, speaker, startS: 30, text },
    ]);
    expect(across(...early, [70, 71, 'Ana: pressure'])).toEqual([
      { endS: 71, passage, passageStartS: 5, speaker, startS: 30, text },
    ]);
  });

  it('never runs from one speaker to another', () => {
    // Bo says "high" and then Ana "honey".
    expect(search(TALK, '"high honey"')).toMatchObject({
      matches: [],
      noMatch: [
        { passages: 0, word: 'high honey' },
        { passages: 2, word: 'high' },
        { passages: 1, word: 'honey' },
      ],
      totalMatches: 0,
    });
  });

  it('runs on where nobody is named', () => {
    const unnamed = vtt([0, 50, 'calm and high'], [50, 100, 'pressure every day']);
    expect(at(unnamed, '"high pressure"')).toEqual([[0, 0]]);
  });

  it('within one passage counts once, not again with the passage beside it', () => {
    const twice = vtt([0, 50, 'Ana: high pressure'], [50, 100, 'Ana: is high']);
    expect(at(twice, '"high pressure"')).toEqual([[0, 0]]);
    expect(at(twice, '"pressure is"')).toEqual([[0, 0]]);
    const second = vtt([0, 50, 'Ana: is high'], [50, 100, 'Ana: high pressure']);
    expect(at(second, '"high pressure"')).toEqual([[1, 50]]);
    expect(search(second, '"high pressure" honey').noMatch?.[0]?.passages).toBe(1);
  });

  it('may be a word of a script without spaces', () => {
    const japanese = vtt([0, 50, '今日は東'], [50, 80, '京の話']);
    expect(search(japanese, '東京').matches).toEqual([
      { endS: 80, passage: 0, passageStartS: 0, startS: 0, text: '今日は東 京の話' },
    ]);
  });
});

describe('no match', () => {
  it('says how many passages hold each word on its own', () => {
    expect(search(TALK, 'pacific pressure OR high -honey')).toEqual({
      format: 'vtt',
      matches: [],
      noMatch: [
        { passages: 1, word: 'pacific' },
        { passages: 1, word: 'pressure' },
        { passages: 2, word: 'high' },
      ],
      totalMatches: 0,
      totalPassages: 4,
    });
  });

  it('counts a phrase that runs across two passages as in the first', () => {
    const cut = vtt([0, 50, 'Ana: calm and high'], [50, 100, 'Ana: pressure every day']);
    expect(search(cut, '"high pressure" honey').noMatch).toEqual([
      { passages: 1, word: 'high pressure' },
      { passages: 0, word: 'honey' },
    ]);
  });

  it('counts the words of a phrase that is nowhere, each once in all', () => {
    expect(search(TALK, 'honey "calm Honey drone" "high pressure" "drone high"').noMatch).toEqual([
      { passages: 1, word: 'honey' },
      { passages: 0, word: 'calm honey drone' },
      { passages: 1, word: 'calm' },
      { passages: 0, word: 'drone' },
      { passages: 1, word: 'high pressure' },
      { passages: 0, word: 'drone high' },
      { passages: 2, word: 'high' },
    ]);
  });

  it('takes a word of a script without spaces for one word, wherever its passage was cut', () => {
    const japanese = vtt([0, 50, '今日は東'], [50, 100, '京のNHK']);
    expect(search(japanese, '"NHK 東京"').noMatch).toEqual([
      { passages: 0, word: 'nhk 東京' },
      { passages: 1, word: 'nhk' },
      { passages: 1, word: '東京' },
    ]);
    expect(search(japanese, '大阪').noMatch).toEqual([{ passages: 0, word: '大阪' }]);
  });

  it('has nothing to count when the query only excludes', () => {
    const answer = search(vtt([0, 1, 'high']), '-high');
    expect(answer).toMatchObject({ matches: [], totalMatches: 0 });
    expect(answer).not.toHaveProperty('noMatch');
  });

  it('is not explained when there is one', () => {
    expect(search(TALK, 'pacific')).not.toHaveProperty('noMatch');
  });
});

describe('a chapters file', () => {
  it('is answered with its chapters in time order', () => {
    const file = { kind: 'chapters', url: 'https://files.example.com/1.json' } as const;
    const text =
      '{"version":"1.2.0","chapters":[{"startTime":5,"title":"Out"},{"startTime":0,"title":"In"}]}';
    expect(ask(text, { operation: 'chapters' }, file)).toEqual([
      { startS: 0, title: 'In' },
      { startS: 5, title: 'Out' },
    ]);
    expect(() => ask('<html>', { operation: 'chapters' }, file)).toThrow('Not read: unreadable');
    expect(() => ask(text, { operation: 'chapters' }, FEED)).toThrow('Not read: not_a_feed');
  });
});
