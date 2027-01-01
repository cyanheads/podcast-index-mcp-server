/**
 * @fileoverview `podcast_search_transcripts` through its real handler, over a small catalog, the
 * catalog's and the feeds' worker threads, and a fake network.
 * @module tests/integration/podcast-search-transcripts.int.test
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { podcastGetTranscript } from '@/mcp-server/tools/definitions/podcast-get-transcript.tool.js';
import { podcastSearchTranscripts } from '@/mcp-server/tools/definitions/podcast-search-transcripts.tool.js';
import { rss } from '../helpers/feeds.js';
import {
  ask,
  askInVain,
  feedUrl,
  HOSTILE,
  INVALID_PARAMS,
  item,
  outlastCall,
  outlastCatalog,
  outlastRequest,
  SERVICE_UNAVAILABLE,
  serveNoCatalog,
  serveShows,
  shareCatalog,
  TIMEOUT,
  TOO_LARGE,
  transcriptLink,
  VALIDATION_ERROR,
  vtt,
} from '../helpers/live-tools.js';
import { numbersIn, plainIntegers, plainNumbers } from '../helpers/output-schemas.js';
import { NO_CONNECTION, type Reply } from '../helpers/publisher-host.js';
import { listUnder, notShown, sections, textOf } from '../helpers/shown.js';
import { reasonsOf } from '../helpers/tool-calls.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/feed-workers.js')).withCatalogAndFeedWorkers(await original()),
);

shareCatalog();

afterEach(() => vi.unstubAllEnvs());

const FILE = 'https://t.example/one.vtt';
/** An episode with one transcript, at {@link FILE}. */
const withFile = item('g1', { rest: transcriptLink(FILE, 'text/vtt'), title: 'Smoke and honey' });
const feed = rss(`<title>Hive Hour</title>${withFile}`);
/** A type that is tried first, and would run as Markdown. */
const DEAD_TYPE = 'text/vtt; note=a | *b* <i>c</i>';
/** This many passages that all hold the word. */
const passagesOf = (word: string, count: number) =>
  vtt(...Array.from({ length: count }, (_, i) => [`V${i % 2}`, `${word} number ${i}`] as const));

describe('a call that fails', () => {
  it('declares no reason but those below', () => {
    expect(reasonsOf(podcastSearchTranscripts)).toEqual([
      'catalog_not_ready',
      'feed_unavailable',
      'invalid_episode_reference',
      'invalid_language',
      'invalid_query',
      'search_timed_out',
    ]);
  });

  const input = { episodes: ['7001/g1'], query: 'bees' };

  it('has no catalog to look the shows up in', async () => {
    await serveNoCatalog();
    const failure = await askInVain(podcastSearchTranscripts, input);
    expect(failure).toMatchObject({ code: SERVICE_UNAVAILABLE, reason: 'catalog_not_ready' });
    expect(failure.hint).toContain('mirror init');
    expect(failure.retryable).toBeUndefined();
  });

  it('waits for the catalog longer than ten seconds', async () => {
    const served = serveShows({ 7001: feed });
    const failure = await outlastCatalog(served, () => askInVain(podcastSearchTranscripts, input));
    expect(failure).toMatchObject({ code: TIMEOUT, reason: 'search_timed_out', retryable: true });
    expect(failure.hint).toMatch(/again in a few seconds/);
  });

  it('names no episode in the form of a list row', async () => {
    const { host } = serveShows({ 7001: feed });
    for (const episodes of [['g1'], ['7001', 'show/g1', ' ']]) {
      const failure = await askInVain(podcastSearchTranscripts, { episodes, query: 'bees' });
      expect(failure).toMatchObject({
        code: VALIDATION_ERROR,
        reason: 'invalid_episode_reference',
      });
      expect(failure.hint).toContain('podcast_list_episodes');
      expect(failure.retryable).toBeUndefined();
    }
    expect(host.count).toBe(0);
  });

  it.each([
    ['nothing', ''],
    ['no letter or digit', '"!" -?'],
    ['operators alone', 'OR'],
    ['33 terms', Array.from({ length: 33 }, (_, i) => `word${i}`).join(' ')],
    ['1,001 characters', 'a'.repeat(1_001)],
  ])('has a query of %s', async (_name, query) => {
    const { host } = serveShows({ 7001: feed });
    const failure = await askInVain(podcastSearchTranscripts, { ...input, query });
    expect(failure).toMatchObject({ code: VALIDATION_ERROR, reason: 'invalid_query' });
    expect(failure.hint).toMatch(/32 plain words/);
    expect(failure.retryable).toBeUndefined();
    expect(host.count).toBe(0);
  });

  it.each<[string, Reply[], boolean]>([
    ['is too large', [TOO_LARGE], false],
    ['are too large and no feed', [TOO_LARGE, '<html></html>'], false],
    ['does not answer', [NO_CONNECTION], true],
    ['is cut off', [feed.slice(0, 400)], true],
    ['is no feed, and another has a host that fails', ['<html></html>', { status: 500 }], true],
    ['is no feed, and another is gone', ['<html></html>', { status: 404 }], false],
  ])('has only feeds of which one %s', async (_name, replies, retryable) => {
    const ids = replies.map((_, index) => 7_001 + index);
    serveShows(Object.fromEntries(replies.map((reply, index) => [7_001 + index, reply])));
    const episodes = ids.map((id) => `${id}/g1`);
    const failure = await askInVain(podcastSearchTranscripts, { episodes, query: 'bees' });
    expect(failure).toMatchObject({
      code: SERVICE_UNAVAILABLE,
      reason: 'feed_unavailable',
      retryable,
    });
    for (const id of ids) expect(failure.message).toContain(`feed ${id} (`);
    expect(failure.hint).toContain('podcast_get_related_shows');
    expect(/\bcall (the tool )?again\b/i.test(failure.hint ?? '')).toBe(retryable);
  });
});

describe('an episode that was not searched', () => {
  const link = (name: string, type = 'text/vtt', language?: string) =>
    transcriptLink(`https://t.example/${name}`, type, language);

  it('says why, and no zero is reported for it', async () => {
    const { host } = serveShows({
      7001: rss(
        [
          '<title>Hive Hour</title><language>en</language>',
          item('searched', { rest: link('searched', 'text/vtt', 'en'), title: 'Searched' }),
          item('silent', { title: 'Silent' }),
          item('german', {
            rest: link('de', 'text/vtt', 'de') + link('ch', 'text/vtt', 'de-CH'),
            title: 'Auf Deutsch',
          }),
          item('dead', { rest: link('dead', 'text/vtt', 'en'), title: 'Dead link' }),
        ].join(''),
      ),
      7002: { status: 503 },
    });
    host.serve('https://t.example/searched', vtt(['Mara', 'The bees are back']));
    host.serve('https://t.example/dead', { status: 404 });
    const episodes = [
      '7001/searched',
      '7001/silent',
      '7001/german',
      '7001/dead',
      '7001/gone',
      '7999/x',
      '7002/x',
      'not one',
    ];
    const { blocks, notice, structured } = await ask(podcastSearchTranscripts, {
      episodes,
      language: 'en',
      query: 'bees',
    });
    const { results } = structured;
    expect(results.map(({ episode, status }) => [episode, status])).toEqual([
      ['7001/searched', 'searched'],
      ['7001/silent', 'no_transcript'],
      ['7001/german', 'no_transcript'],
      ['7001/dead', 'unavailable'],
      ['7001/gone', 'not_listed'],
      ['7999/x', 'not_in_catalog'],
      ['7002/x', 'feed_unavailable'],
      ['not one', 'invalid_reference'],
    ]);
    expect(results[0]).toMatchObject({ language: 'en', total_matches: 1 });
    expect(results[0]).not.toHaveProperty('guidance');
    for (const result of results.slice(1)) {
      expect(result.matches).toEqual([]);
      expect(result).not.toHaveProperty('total_matches');
      expect(result).not.toHaveProperty('no_match');
    }
    const guidance = results.map((result) => result.guidance ?? '');
    expect(guidance[1]).toMatch(/links no transcript.*podcast_get_episodes.*include_chapters/);
    expect(results[1]).not.toHaveProperty('available_languages');
    expect(guidance[2]).toMatch(/is in "en".*de, de-ch.*as language, or without language/);
    expect(results[2]?.available_languages).toEqual(['de', 'de-ch']);
    expect(guidance[3]).toMatch(/nothing was searched/);
    expect(guidance[4]).toContain('podcast_list_episodes with shows ["7001"]');
    expect(guidance[5]).toMatch(/feed ID 7999 .*podcast_search_shows/);
    expect(guidance[6]).toMatch(/says nothing about the episode.*feed 7002 \(/);
    expect(guidance[7]).toMatch(/\{feed_id\}\/\{guid\}/);
    // The show is known from the feed, else from the catalog, else not at all.
    expect(results.map((result) => result.show_title)).toEqual([
      ...Array(4).fill('Hive Hour'),
      'Show 7001',
      undefined,
      'Show 7002',
      undefined,
    ]);
    expect(notice).toMatch(/^7 of 8 episodes were not searched: see guidance on those results\.$/);

    const shown = sections(blocks, 2);
    expect(shown).toHaveLength(8);
    for (const [index, result] of results.entries()) {
      const section = shown[index] ?? [];
      expect(notShown(result, section, ['matches.text'])).toEqual([]);
      const isCounted = textOf(section).includes('matching passage');
      expect(isCounted).toBe(result.status === 'searched');
    }
  });

  it('alone says nothing about what was said', async () => {
    serveShows({ 7001: rss(item('silent')) });
    const { notice } = await ask(podcastSearchTranscripts, {
      episodes: ['7001/silent'],
      query: 'bees',
    });
    expect(notice).toMatch(/^Nothing was searched, so this says nothing about what was said: /);
    expect(notice).not.toMatch(/No passage|whole query/);
  });

  it.each<[string, Reply[], { http_status?: number; reason: string }[], boolean]>([
    ['hold no text', ['WEBVTT\n\n'], [{ reason: 'empty' }], false],
    [
      'are no transcript',
      ['<html><body><p>Sign in</p></body></html>'],
      [{ reason: 'unreadable' }],
      false,
    ],
    ['are too large', [TOO_LARGE], [{ reason: 'too_large' }], false],
    [
      'fail in all three ways',
      ['WEBVTT\n\n', '%PDF-1.7', TOO_LARGE],
      [{ reason: 'empty' }, { reason: 'unreadable' }, { reason: 'too_large' }],
      false,
    ],
    ['do not answer', [NO_CONNECTION], [{ reason: 'unreachable' }], true],
    [
      'are gone, or hold no text',
      ['WEBVTT\n\n', { status: 404 }],
      [{ reason: 'empty' }, { http_status: 404, reason: 'unreachable' }],
      false,
    ],
    [
      'are asked for too often',
      [{ status: 429 }],
      [{ http_status: 429, reason: 'unreachable' }],
      true,
    ],
  ])('because its files %s, says whether to call again', async (_n, replies, failures, again) => {
    const urls = replies.map((_, index) => `https://t.example/${index}.vtt`);
    const { host } = serveShows({
      7001: rss(item('g1', { rest: urls.map((url) => transcriptLink(url, 'text/vtt')).join('') })),
    });
    for (const [index, reply] of replies.entries()) host.serve(urls[index] as string, reply);
    const { blocks, structured } = await ask(podcastSearchTranscripts, {
      episodes: ['7001/g1'],
      query: 'bees',
    });
    const [result] = structured.results;
    expect(result?.status).toBe('unavailable');
    expect(result?.failed_formats).toEqual(
      failures.map((failure, index) => ({ ...failure, type: 'text/vtt', url: urls[index] })),
    );
    expect(result).not.toHaveProperty('source_url');
    expect(result?.guidance).toMatch(/podcast_get_episodes with include_chapters true/);
    expect(/\bcall again\b/i.test(result?.guidance ?? '')).toBe(again);
    expect(notShown(result ?? {}, blocks)).toEqual([]);
  });

  it.each([
    ['the file', outlastRequest, 'unreachable'],
    ['the whole call', outlastCall, 'timed_out'],
  ])('because time ran out for %s, says to call again', async (_name, outlast, reason) => {
    const served = serveShows({ 7001: feed });
    served.host.serve(FILE, vtt(['Mara', 'bees']));
    const { structured } = await outlast(served, FILE, () =>
      ask(podcastSearchTranscripts, { episodes: ['7001/g1'], query: 'bees' }),
    );
    expect(structured.results).toMatchObject([
      { failed_formats: [{ reason, url: FILE }], status: 'unavailable' },
    ]);
    expect(structured.results[0]?.guidance).toMatch(/\bcall again in a minute\b/i);
  });
});

describe('a transcript that was searched', () => {
  it('keeps spelling alternatives distinct from literal terms and reports when a word expands', async () => {
    const { host } = serveShows({ 7001: feed });
    host.serve(FILE, vtt(['Mara', 'C++ and ecommerce'], ['Joe', 'C# with أحمد'], ['Mara', 'C']));
    for (const [query, count, word] of [
      ['C++', 1, 'C++'],
      ['C#', 1, 'C#'],
      ['C', 1, 'C'],
      ['e-commerce', 1, 'ecommerce'],
      ['"e-commerce"', 0, ''],
      ['احمد', 1, 'أحمد'],
      ['"احمد"', 0, ''],
    ] as const) {
      const { structured, notice, blocks } = await ask(podcastSearchTranscripts, {
        episodes: ['7001/g1'],
        query,
      });
      const result = structured.results[0];
      expect(result?.total_matches).toBe(count);
      if (word) expect(result?.matches[0]?.text).toContain(word);
      if (query === 'e-commerce') expect(notice).toContain('ecommerce');
      if (query === 'احمد') expect(notice).toContain('Arabic');
      if (count > 0)
        expect(notShown({ matches: result?.matches }, blocks, ['matches.text'])).toEqual([]);
    }
  });

  it('finds a phrase across inline clocks and opens the passage at a later mark', async () => {
    const { host } = serveShows({
      7001: rss(item('g1', { rest: transcriptLink(FILE, 'text/plain') })),
    });
    host.serve(
      FILE,
      '[00:00:00] First [00:01:10] a true crime [00:01:40] podcast [00:03:00] later',
    );
    const answer = await ask(podcastSearchTranscripts, {
      episodes: ['7001/g1'],
      query: '"true crime podcast"',
    });
    expect(answer.structured.results[0]?.matches).toMatchObject([
      { start_s: 70, text: 'a true crime podcast' },
    ]);
    expect(
      notShown({ matches: answer.structured.results[0]?.matches }, answer.blocks, ['matches.text']),
    ).toEqual([]);
    const page = await ask(podcastGetTranscript, { episode: '7001/g1', from_s: 180, limit: 1 });
    expect(page.structured.passages).toEqual([{ index: 2, start_s: 180, text: 'later' }]);
    expect(notShown(page.structured, page.blocks, ['passages.text'])).toEqual([]);
  });

  it('gives each matching passage whole, with the moment the word is said', async () => {
    const { host } = serveShows({ 7001: feed });
    host.serve(
      FILE,
      vtt(
        ['Mara', 'Good evening.'],
        ['Mara', 'We open the hive with smoke.'],
        ['Ilse', 'And no honey?'],
        ['Mara', 'Smoke first, honey later.'],
      ),
    );
    const { blocks, notice, structured } = await ask(podcastSearchTranscripts, {
      episodes: ['7001/g1'],
      query: 'smoke',
    });
    expect(structured).toEqual({
      deferred: [],
      results: [
        {
          episode: '7001/g1',
          format: 'vtt',
          language: 'en',
          matches: [
            {
              end_s: 20,
              passage: 0,
              passage_start_s: 0,
              speaker: 'Mara',
              start_s: 10,
              text: 'Good evening. We open the hive with smoke.',
            },
            {
              end_s: 40,
              passage: 2,
              passage_start_s: 30,
              speaker: 'Mara',
              start_s: 30,
              text: 'Smoke first, honey later.',
            },
          ],
          show_title: 'Hive Hour',
          source_url: FILE,
          status: 'searched',
          title: 'Smoke and honey',
          total_matches: 2,
        },
      ],
    });
    expect(notice).toBeUndefined();
    const [section = []] = sections(blocks, 2);
    expect(notShown(structured.results[0] ?? {}, section, ['matches.text'])).toEqual([]);
    const lines = textOf(section).split('\n');
    expect(lines).toContain(
      'Mara · match at 0:00:10 (10 s) · passage 0, 0:00:00 (0 s) to 0:00:20 (20 s)',
    );
    // Both times are there although they are the same.
    expect(lines).toContain(
      'Mara · match at 0:00:30 (30 s) · passage 2, 0:00:30 (30 s) to 0:00:40 (40 s)',
    );
    expect(textOf(section)).toContain('2 matching passages');
  });

  it.each([
    [
      'a start and no end',
      'text/plain',
      '[00:58] Mara: Good evening.\n[01:35] Mara: With smoke.',
      { passage: 0, passage_start_s: 58, start_s: 95 },
      'Mara · match at 0:01:35 (95 s) · passage 0, 0:00:58 (58 s) to end not given',
    ],
    [
      'an end and no start',
      'application/json',
      JSON.stringify({ segments: [{ body: 'With smoke.', endTime: 9 }] }),
      { end_s: 9, passage: 0 },
      'Speaker not given · match time not given · passage 0, start not given to 0:00:09 (9 s)',
    ],
    [
      'no times',
      'text/plain',
      'Mara: Good evening.\nMara: With smoke.',
      { passage: 0 },
      'Mara · no times · passage 0',
    ],
    [
      'a phrase that runs into the next passage',
      'text/vtt',
      'WEBVTT\n\n00:10.000 --> 00:50.000\n<v Mara>First with\n\n00:50.000 --> 01:40.500\n<v Mara>smoke, then honey.',
      { end_s: 100.5, passage: 0, passage_start_s: 10, start_s: 10 },
      'Mara · match at 0:00:10 (10 s) · passage 0, 0:00:10 (10 s) to 0:01:40 (100.5 s)',
    ],
  ])('with %s shows on both surfaces what the file gives', async (...row) => {
    const [, type, file, times, heading] = row;
    const url = 'https://t.example/one';
    const { host } = serveShows({ 7001: rss(item('g1', { rest: transcriptLink(url, type) })) });
    host.serve(url, file);
    const { blocks, structured } = await ask(podcastSearchTranscripts, {
      episodes: ['7001/g1'],
      query: heading.includes('100.5') ? '"with smoke"' : 'smoke',
    });
    const [result] = structured.results;
    const { speaker: _speaker, text: _text, ...given } = result?.matches[0] ?? {};
    expect(given).toEqual(times);
    expect(textOf(blocks).split('\n')).toContain(heading);
    expect(notShown(result ?? {}, blocks, ['matches.text'])).toEqual([]);

    const page = await ask(podcastGetTranscript, { episode: '7001/g1', limit: 1, offset: 0 });
    expect(page.structured.passages[0]?.start_s).toBe(result?.matches[0]?.passage_start_s);
  });

  it('is the file that can be read, after those that cannot', async () => {
    const rest = `${transcriptLink('https://t.example/empty.vtt', 'text/vtt')}${transcriptLink('https://t.example/good.srt', 'application/srt')}`;
    const { host } = serveShows({ 7001: rss(item('g1', { rest })) });
    host.serve('https://t.example/empty.vtt', 'WEBVTT\n\n');
    host.serve('https://t.example/good.srt', '1\n00:00:01,000 --> 00:00:02,500\nBees at last\n');
    const { blocks, notice, structured } = await ask(podcastSearchTranscripts, {
      episodes: ['7001/g1'],
      query: 'bees',
    });
    expect(structured.results).toMatchObject([
      {
        failed_formats: [{ reason: 'empty', type: 'text/vtt', url: 'https://t.example/empty.vtt' }],
        format: 'srt',
        matches: [{ end_s: 2.5, start_s: 1, text: 'Bees at last' }],
        source_url: 'https://t.example/good.srt',
        status: 'searched',
      },
    ]);
    expect(notice).toBeUndefined();
    expect(notShown(structured.results[0] ?? {}, blocks, ['matches.text'])).toEqual([]);
    expect(textOf(blocks)).toContain('Speaker not given');
  });

  it('is in the language asked for, blank meaning any', async () => {
    const rest = `${transcriptLink('https://t.example/en.vtt', 'text/vtt', 'en-GB')}${transcriptLink('https://t.example/de.vtt', 'text/vtt', 'de')}`;
    const { host } = serveShows({ 7001: rss(item('g1', { rest })) });
    host.serve('https://t.example/en.vtt', vtt(['A', 'bees']));
    host.serve('https://t.example/de.vtt', vtt(['A', 'bees auf Deutsch']));
    for (const [language, source] of [
      ['de', 'de'],
      ['en', 'en'],
      ['EN-gb', 'en'],
      [' ', 'en'],
    ] as const) {
      const { structured } = await ask(podcastSearchTranscripts, {
        episodes: ['7001/g1'],
        language,
        query: 'bees',
      });
      expect(structured.results[0]?.source_url, language).toBe(`https://t.example/${source}.vtt`);
    }
  });

  it('gives the time of the word found, after letters that are read as two', async () => {
    const { host } = serveShows({ 7001: feed });
    // One voice, so one passage: the last words are in its second cue, ten seconds in.
    host.serve(FILE, vtt(['A', 'Weiße Bjørnæ, große Straße.'], ['A', 'Mite and Łódź.']));
    const find = async (query: string) => {
      const input = { episodes: ['7001/g1'], query };
      const { notice, structured } = await ask(podcastSearchTranscripts, input);
      return { at: structured.results[0]?.matches?.map(({ start_s }) => start_s), notice };
    };
    expect(await find('lodz')).toEqual({ at: [10], notice: undefined });
    expect(await find('strasse')).toEqual({ at: [0], notice: undefined });
    expect(await find('mite*')).toEqual({
      at: [10],
      notice:
        'A * is not a wildcard: join the forms of a word with OR, or give each its own minus.',
    });
  });

  it('is searched once for an episode named twice', async () => {
    const { host } = serveShows({ 7001: feed });
    host.serve(FILE, vtt(['A', 'bees']));
    const { notice, structured } = await ask(podcastSearchTranscripts, {
      episodes: ['7001/g1', ' 7001/g1', '7001/g1'],
      query: 'bees',
    });
    expect(structured.results).toHaveLength(1);
    expect(notice).toBeUndefined();
    expect(host.count).toBe(2);
  });

  it('comes from an older copy of the feed when that fails', async () => {
    const { clock, host } = serveShows({ 7001: [feed, { status: 503 }] });
    host.serve(FILE, vtt(['A', 'bees']));
    const input = { episodes: ['7001/g1'], query: 'bees' };
    expect((await ask(podcastSearchTranscripts, input)).notice).toBeUndefined();
    clock.nowMs += 16 * 60_000;
    const { notice, structured } = await ask(podcastSearchTranscripts, input);
    expect(structured.results[0]?.total_matches).toBe(1);
    expect(notice).toMatch(
      /^One feed could not be read just now.*feed 7001 at 2024-03-05T12:00:00Z/,
    );
  });

  it('past the 25th episode waits for a call that sends the rest', async () => {
    const guids = Array.from({ length: 27 }, (_, index) => `e/${index}`);
    const { host } = serveShows({
      7001: rss(guids.map((guid) => item(guid, { rest: transcriptLink(FILE) })).join('')),
    });
    host.serve(FILE, vtt(['A', 'bees']));
    const episodes = guids.map((guid) => `7001/${guid}`);
    const first = await ask(podcastSearchTranscripts, { episodes, query: 'bees' });
    expect(first.structured.results.map(({ episode }) => episode)).toEqual(episodes.slice(0, 25));
    expect(first.structured.deferred).toEqual(['7001/e/25', '7001/e/26']);
    expect(first.notice).toMatch(/^Only the first 25 references .*\bepisodes\b.*\b2 in deferred/);
    expect(first.blocks.at(-1)).toMatchObject({ lines: [{ codes: ['7001/e/25', '7001/e/26'] }] });
    const rest = await ask(podcastSearchTranscripts, {
      episodes: first.structured.deferred,
      query: 'bees',
    });
    expect(rest.structured.results.map(({ status }) => status)).toEqual(['searched', 'searched']);
    expect(rest.structured.deferred).toEqual([]);
  });
});

describe('a search without a match', () => {
  const cues = vtt(
    ['A', 'smoke'],
    ['B', 'smoke and smoke'],
    ['A', 'honey'],
    ['B', 'more smoke'],
    ['A', 'wax'],
  );

  it('says where each word stands alone, and which to search for next', async () => {
    const { host } = serveShows({ 7001: feed });
    host.serve(FILE, cues);
    const { blocks, notice, structured } = await ask(podcastSearchTranscripts, {
      episodes: ['7001/g1'],
      query: 'smoke honey drone -wax',
    });
    const [result] = structured.results;
    expect(result).toMatchObject({ matches: [], status: 'searched', total_matches: 0 });
    expect(result).not.toHaveProperty('guidance');
    expect(result?.no_match).toEqual([
      { passages: 3, word: 'smoke' },
      { passages: 1, word: 'honey' },
      { passages: 0, word: 'drone' },
    ]);
    expect(notice).toMatch(
      /^No passage of the transcript matches.*does not mean it was never said/,
    );
    expect(notice).toMatch(/"honey" is in 1 passage and "smoke" is in 3 passages/);
    expect(notice).toMatch(/"drone" is in none/);
    expect(notice).toMatch(/Search again for "honey" alone/);
    expect(notice).toMatch(/excluded word were left out/);
    const words = listUnder(blocks, 'Passages that hold each word on its own');
    expect(words.map(({ text }) => text)).toEqual(['smoke: 3', 'honey: 1', 'drone: 0']);
  });

  /** Searches an episode for each of these transcripts, and reads which word the notice names next. */
  async function searchFor(query: string, ...transcripts: string[]) {
    const urls = transcripts.map((_, index) => `https://t.example/${index}.vtt`);
    const items = urls.map((url, index) => item(`g${index}`, { rest: transcriptLink(url) }));
    const { host } = serveShows({ 7001: rss(items.join('')) });
    for (const [index, file] of transcripts.entries()) host.serve(urls[index] as string, file);
    const episodes = urls.map((_, index) => `7001/g${index}`);
    const search = (words: string) =>
      ask(podcastSearchTranscripts, { episodes, matches_per_episode: 20, query: words });
    const { notice = '' } = await search(query);
    const next = /Search again for "(\w+)" alone/.exec(notice)?.[1];
    return { next, notice, search };
  }

  it('names a word to search for next while one call can return all it is in', async () => {
    const { next, search } = await searchFor('honey and', passagesOf('and', 20));
    expect(next).toBe('and');
    const { notice, structured } = await search('and');
    expect(structured.results[0]).toMatchObject({ total_matches: 20 });
    expect(structured.results[0]?.matches).toHaveLength(20);
    expect(notice).toBeUndefined();
  });

  it('names no word that is in more passages than one call returns', async () => {
    const { notice } = await searchFor('honey and', passagesOf('and', 21));
    expect(notice).toMatch(
      /Alone, "and" is in 21 passages\. "honey" is in none: .*said near it\.$/,
    );
  });

  it('asks that of each transcript, since a call returns so many of each', async () => {
    const all = await searchFor('honey and', passagesOf('and', 20), passagesOf('and', 20));
    expect(all.next).toBe('and');
    const { structured } = await all.search('and');
    expect(structured.results.map(({ matches }) => matches.length)).toEqual([20, 20]);
    // One more than a call returns of the first, though both together are fewer than 40.
    const most = await searchFor('honey and', passagesOf('and', 21), passagesOf('and', 1));
    expect(most.notice).toContain('"and" is in 22 passages');
    expect(most.next).toBeUndefined();
  });

  it('passes over a rarer word that no call can return whole', async () => {
    const { next, notice } = await searchFor(
      'smoke and',
      vtt(
        ...Array.from({ length: 33 }, (_, i) => [`V${i % 2}`, i < 21 ? 'and' : 'smoke'] as const),
      ),
      passagesOf('smoke', 12),
    );
    expect(notice).toContain('"and" is in 21 passages and "smoke" is in 24 passages');
    expect(next).toBe('smoke');
  });

  it('for words that are each said too often asks for a rarer one beside them', async () => {
    const often = vtt(
      ...Array.from({ length: 42 }, (_, i) => [`V${i % 2}`, i < 21 ? 'and' : 'smoke'] as const),
    );
    const apart = await searchFor('smoke and', often);
    expect(apart.notice).toMatch(
      /"smoke" is in 21 passages and "and" is in 21 passages\. Search again for one of them with a rarer word said near it\.$/,
    );
    const phrase = await searchFor('"smoke and"', often);
    expect(phrase.notice).toMatch(
      /21 passages\. Search again for "smoke and" without the quotes\.$/,
    );
  });

  it('for one word has nothing left to suggest but another spelling', async () => {
    const { host } = serveShows({ 7001: feed });
    host.serve(FILE, cues);
    const { notice } = await ask(podcastSearchTranscripts, {
      episodes: ['7001/g1'],
      query: 'drone',
    });
    expect(notice).toMatch(/"drone" is in none.*another spelling/);
    expect(notice).not.toMatch(/Search again|excluded|Alone,/);
  });

  it('for a phrase whose words are said apart sends the caller after the words', async () => {
    const { host } = serveShows({ 7001: feed });
    host.serve(FILE, cues);
    const { blocks, notice, structured } = await ask(podcastSearchTranscripts, {
      episodes: ['7001/g1'],
      query: '"smoke honey"',
    });
    expect(structured.results[0]?.no_match).toEqual([
      { passages: 0, word: 'smoke honey' },
      { passages: 3, word: 'smoke' },
      { passages: 1, word: 'honey' },
    ]);
    const words = listUnder(blocks, 'Passages that hold each word on its own');
    expect(words.map(({ text }) => text)).toEqual(['smoke honey: 0', 'smoke: 3', 'honey: 1']);
    expect(notice).toMatch(
      /never said\. The phrase "smoke honey" is in none\. Alone, "honey" is in 1 passage and "smoke" is in 3 passages\. Search again for "honey" alone, or for "smoke honey" without the quotes\.$/,
    );
    expect(notice).not.toMatch(/spell/);
  });

  it.each([
    ['one word', '"smoke drone"', ['"drone" is in none'], /Search again for "smoke" alone\.$/],
    ['every word', '"drone comb"', ['"drone", "comb" are in none'], /said near it\.$/],
  ])('for a phrase of which %s is in none advises another spelling', async (...row) => {
    const [, query, absent, last] = row;
    const { host } = serveShows({ 7001: feed });
    host.serve(FILE, cues);
    const { notice } = await ask(podcastSearchTranscripts, { episodes: ['7001/g1'], query });
    expect(notice).toContain(`The phrase ${query} is in none.`);
    for (const part of absent) expect(notice).toContain(`${part}: transcripts misspell names`);
    expect(notice).toMatch(/another spelling/);
    // Its words are not all there to be found without the quotes either.
    expect(notice).not.toMatch(/without the quotes/);
    expect(notice).toMatch(last);
  });

  it('counts the words of a phrase only when they were counted everywhere', async () => {
    const other = 'https://t.example/two.vtt';
    const { host } = serveShows({
      7001: rss(withFile + item('g2', { rest: transcriptLink(other, 'text/vtt') })),
    });
    host.serve(FILE, cues);
    host.serve(other, vtt(['A', 'smoke'], ['B', 'more']));
    const { notice, structured } = await ask(podcastSearchTranscripts, {
      episodes: ['7001/g1', '7001/g2'],
      query: '"more smoke" honey',
    });
    const counted = structured.results.map((result) => result.no_match?.map(({ word }) => word));
    expect(counted).toEqual([
      ['more smoke', 'honey'],
      ['more smoke', 'more', 'smoke', 'honey'],
    ]);
    // "more" is in a passage of each transcript, and only that of the second was counted.
    expect(notice).toMatch(/Alone, "more smoke" is in 1 passage and "honey" is in 1 passage\./);
    expect(notice).not.toMatch(/"more" is|The phrase|without the quotes/);
  });

  it('in one of two transcripts says so, and speaks of that one alone', async () => {
    const other = 'https://t.example/two.vtt';
    const { host } = serveShows({
      7001: rss(withFile + item('g2', { rest: transcriptLink(other, 'text/vtt') })),
    });
    host.serve(FILE, cues);
    host.serve(other, vtt(['A', 'smoke with honey']));
    const { notice, structured } = await ask(podcastSearchTranscripts, {
      episodes: ['7001/g1', '7001/g2'],
      query: 'smoke honey',
    });
    expect(structured.results.map((result) => result.total_matches)).toEqual([0, 1]);
    expect(structured.results[1]).not.toHaveProperty('no_match');
    expect(notice).toMatch(/^In 1 of the 2 transcripts searched, no passage/);
    expect(notice).toMatch(/"honey" is in 1 passage and "smoke" is in 3 passages/);
  });

  it('says how the query was read, when not as written', async () => {
    const { host } = serveShows({ 7001: feed });
    host.serve(FILE, cues);
    const { notice } = await ask(podcastSearchTranscripts, {
      episodes: ['7001/g1'],
      query: 'smoke OR',
    });
    expect(notice).toMatch(/\bOR\b/);
    expect(notice).not.toMatch(/No passage/);

    const allCaps = await ask(podcastSearchTranscripts, {
      episodes: ['7001/g1'],
      query: 'SMOKE NOT HONEY',
    });
    expect(allCaps.notice).toMatch(
      /^NOT was searched for as a word because the query is all capitals\. To leave a word out, put - before it\./,
    );

    const unicodeDash = await ask(podcastSearchTranscripts, {
      episodes: ['7001/g1'],
      query: 'smoke −honey',
    });
    expect(unicodeDash.structured.results[0]?.total_matches).toBe(3);
    expect(unicodeDash.notice).toBe(
      'A dash before a term was read as - to exclude it. To search for the term instead, put a space after the dash or quote it.',
    );

    const lowerOr = await ask(podcastSearchTranscripts, {
      episodes: ['7001/g1'],
      query: 'smoke or honey',
    });
    expect(lowerOr.notice).toMatch(
      /^Lowercase "or" was searched for as a word; uppercase OR joins alternatives\./,
    );
  });
});

describe('paging by matched passage', () => {
  it('skips matches independently and distinguishes exhausted, missing and unsearched episodes', async () => {
    const second = 'https://t.example/second.vtt';
    const { host } = serveShows({
      7001: rss(withFile + item('g2', { rest: transcriptLink(second, 'text/vtt') }) + item('g3')),
    });
    host.serve(FILE, passagesOf('bees', 45));
    host.serve(second, passagesOf('bees', 20));
    const episodes = ['7001/g1', '7001/g2', '7001/g3'];
    const search = (match_offset: number, query = 'bees') =>
      ask(podcastSearchTranscripts, { episodes, query, match_offset, matches_per_episode: 21 });
    const { structured, notice, blocks } = await search(20);
    const [a, b, c] = structured.results;
    expect(a).toMatchObject({ status: 'searched', total_matches: 45, next_match_offset: 40 });
    expect(a?.matches).toHaveLength(20);
    expect(a?.matches[0]).toMatchObject({
      passage: 20,
      speaker: 'V0',
      start_s: 200,
      passage_start_s: 200,
    });
    expect(b).toMatchObject({ status: 'searched', total_matches: 20, matches: [] });
    expect(c?.status).toBe('no_transcript');
    for (const result of [b, c]) {
      expect(result).not.toHaveProperty('next_match_offset');
      expect(result).not.toHaveProperty('no_match');
    }
    expect(notice).toContain('match_offset 40');
    expect(JSON.stringify(blocks)).toContain('next match offset 40');
    const last = await search(40);
    expect(last.structured.results[0]?.matches.map((match) => match.passage)).toEqual([
      40, 41, 42, 43, 44,
    ]);
    expect(last.structured.results[0]).not.toHaveProperty('next_match_offset');
    const past = await search(46);
    expect(past.structured.results[0]?.matches).toEqual([]);
    expect(past.notice).toMatch(/match_offset 46/);
    expect(past.notice).not.toMatch(/No passage/);
    expect((await search(46, 'wasps')).structured.results[0]?.no_match).toEqual([
      { word: 'wasps', passages: 0 },
    ]);
  });

  it('keeps a phrase spanning adjacent passages at its first passage on a match boundary', async () => {
    const { host } = serveShows({ 7001: feed });
    host.serve(
      FILE,
      vtt(
        ['First', 'honey bee'],
        ...Array.from({ length: 5 }, () => ['Lee', 'hive'] as const),
        ['Lee', 'honey'],
        ['Lee', 'bee'],
        ['Last', 'honey bee'],
      ),
    );
    const page = await ask(podcastSearchTranscripts, {
      episodes: ['7001/g1'],
      query: '"honey bee"',
      match_offset: 1,
      matches_per_episode: 1,
    });
    expect(page.structured.results[0]).toMatchObject({
      total_matches: 3,
      next_match_offset: 2,
      matches: [{ passage: 1, start_s: 60, passage_start_s: 10, end_s: 80 }],
    });
  });
});

describe('the number of matches per episode', () => {
  /** The tool and the services under it as a server with this variable has them. */
  async function load(clamp: string, passages: number) {
    vi.stubEnv('PODCAST_INDEX_CLAMP_LIMITS', clamp);
    vi.resetModules();
    const [{ podcastSearchTranscripts: tool }, helpers] = await Promise.all([
      import('@/mcp-server/tools/definitions/podcast-search-transcripts.tool.js'),
      import('../helpers/live-tools.js'),
    ]);
    const { host } = await helpers.serveOwnShows({ 7001: feed });
    host.serve(FILE, passagesOf('bees', passages));
    const input = (matches?: number) => ({
      episodes: ['7001/g1'],
      query: 'bees',
      ...(matches !== undefined && { matches_per_episode: matches }),
    });
    return {
      count: async (matches?: number) => {
        const { notice, structured } = await helpers.ask(tool, input(matches));
        const [result] = structured.results;
        return { given: result?.matches.length, notice, total: result?.total_matches };
      },
      refused: (matches: number) => helpers.askInVain(tool, input(matches)),
    };
  }

  it.each(['true', 'false'])('is 5, and 20 at most, with the switch %s', async (clamp) => {
    const { count, refused } = await load(clamp, 23);
    const five = await count();
    expect(five).toMatchObject({ given: 5, total: 23 });
    expect(five.notice).toMatch(
      /Raise matches_per_episode.*podcast_get_transcript: 7001\/g1 from offset 5\./,
    );
    const all = await count(20);
    expect(all).toMatchObject({ given: 20, total: 23 });
    // It is at its maximum: raising it is no way on.
    expect(all.notice).toMatch(/podcast_get_transcript: 7001\/g1 from offset 20\./);
    expect(all.notice).not.toMatch(/matches_per_episode/);
    expect(await refused(0)).toMatchObject({ code: INVALID_PARAMS });
  });

  it('is reduced to the maximum, and total_matches still counts them all', async () => {
    const { count } = await load('true', 23);
    const { given, notice, total } = await count(21);
    expect([given, total]).toEqual([20, 23]);
    expect(notice).toMatch(
      /^matches_per_episode 21 is above .* 20 was applied\. total_matches counts/,
    );
    expect(notice).toContain('7001/g1 from offset 20');
    expect(notice).not.toMatch(/raise|next_offset/i);
  });

  it('that was reduced without leaving a match out sends nobody on', async () => {
    const { count } = await load('true', 3);
    const { given, notice } = await count(999);
    expect(given).toBe(3);
    expect(notice).toMatch(/^matches_per_episode 999 is above/);
    expect(notice).not.toMatch(/more matches|podcast_get_transcript/);
  });

  it('is refused above the maximum when the switch is off', async () => {
    const { refused } = await load('false', 3);
    const failure = await refused(21);
    expect(failure.code).toBe(INVALID_PARAMS);
    expect(failure.message).toMatch(/matches_per_episode/);
    expect(failure.message).toMatch(/20/);
  });

  it('leads to the first match left out', async () => {
    const { host } = serveShows({ 7001: feed });
    const cues = Array.from({ length: 30 }, (_, i) => (i % 4 === 3 ? 'bees' : 'nothing'));
    host.serve(FILE, vtt(...cues.map((text, i) => [`V${i % 2}`, `${text} ${i}`] as const)));
    const { notice, structured } = await ask(podcastSearchTranscripts, {
      episodes: ['7001/g1'],
      matches_per_episode: 2,
      query: 'bees',
    });
    expect(structured.results[0]?.matches.map(({ passage }) => passage)).toEqual([3, 7]);
    const offset = Number(/7001\/g1 from offset (\d+)/.exec(notice ?? '')?.[1]);
    const next = await ask(podcastGetTranscript, { episode: '7001/g1', limit: 1, offset });
    expect(next.structured.passages).toMatchObject([{ index: 11, text: 'bees 11' }]);
  });
});

it('carries the same passages on both surfaces, whatever was said', async () => {
  const segments = HOSTILE.map((text, index) => ({
    body: `bees ${text}`,
    endTime: index * 10 + 9.5,
    speaker: text.slice(0, 40).trim(),
    startTime: index * 10,
  }));
  const url = 'https://t.example/a|b\\c.json?x=<1>&y=(2)';
  const rest = `${transcriptLink('https://t.example/no|ne', DEAD_TYPE)}${transcriptLink(url, 'application/json')}`;
  const { host } = serveShows({
    7001: rss(
      `<title>Hive | *Hour*</title>${item(`${HOSTILE[0]}/1`, { rest, title: 'A `title` | <b>' })}`,
    ),
  });
  host.serve(url, JSON.stringify({ segments, version: '1.0.0' }));
  host.serve('https://t.example/no|ne', { status: 404 });
  const { blocks, structured } = await ask(podcastSearchTranscripts, {
    episodes: [`7001/${HOSTILE[0]}/1`],
    matches_per_episode: 20,
    query: 'bees',
  });
  const [result] = structured.results;
  expect(result).toMatchObject({
    episode: `7001/${HOSTILE[0]}/1`,
    failed_formats: [{ reason: 'unreachable', type: DEAD_TYPE, url: 'https://t.example/no|ne' }],
    show_title: 'Hive | *Hour*',
    source_url: url,
    title: 'A `title` | <b>',
    total_matches: HOSTILE.length,
  });
  expect(result?.matches.map(({ speaker, text }) => [speaker, text])).toEqual(
    segments.map(({ body, speaker }) => [speaker, body]),
  );
  const [section = []] = sections(blocks, 2);
  expect(notShown(result ?? {}, section, ['matches.text'])).toEqual([]);
  expect(section[1]).toMatchObject({ lines: [{ codes: [result?.episode] }, {}] });
  const speakers = section.flatMap((block) =>
    block.kind === 'paragraph' ? block.lines.flatMap((line) => line.bold) : [],
  );
  expect(speakers).toEqual(segments.map(({ speaker }) => speaker));
});

it('takes no contact of an owner or author from a feed', async () => {
  const contact =
    '<itunes:owner><itunes:name>zqname</itunes:name><itunes:email>zqa@mail.example</itunes:email></itunes:owner><managingEditor>zqc@mail.example (zqname)</managingEditor>';
  const rest = `<author>zqe@mail.example (zqname)</author>${transcriptLink(FILE, 'text/vtt')}`;
  const { host } = serveShows({
    7001: rss(contact + item('g', { rest })),
    7002: rss(contact + item('g', { rest })).slice(0, -20),
  });
  host.serve(FILE, vtt(['A', 'bees']));
  const { blocks, logged, notice, structured } = await ask(podcastSearchTranscripts, {
    episodes: ['7001/g', '7001/gone', '7002/g'],
    query: 'bees',
  });
  expect(structured.results.map(({ status }) => status)).toEqual([
    'searched',
    'not_listed',
    'feed_unavailable',
  ]);
  expect(JSON.stringify([structured, blocks, notice, logged])).not.toMatch(/zq/);
  const failure = await askInVain(podcastSearchTranscripts, {
    episodes: ['7002/g'],
    query: 'bees',
  });
  expect(JSON.stringify(failure)).not.toMatch(/zq/);
  expect(failure.message).toContain('feed 7002 (');
});

it('publishes whole numbers as plain integers', () => {
  expect(numbersIn(podcastSearchTranscripts.output)).toEqual({
    'results.replaced_by': { type: 'integer', minimum: 1 },
    ...plainIntegers(
      'results.failed_formats.http_status',
      'results.total_matches',
      'results.next_match_offset',
      'results.matches.passage',
      'results.no_match.passages',
    ),
    ...plainNumbers(
      'results.matches.end_s',
      'results.matches.passage_start_s',
      'results.matches.start_s',
    ),
  });
});

describe('paged feeds (rel="next")', () => {
  it('searches a transcript for an episode on page 2 and stops before page 3', async () => {
    const p2 = `${feedUrl(7001)}?page=2`;
    const p3 = `${feedUrl(7001)}?page=3`;
    const { host } = serveShows({
      7001: rss(
        `<title>Paged</title><language>en</language><atom:link href="${p2}" rel="next"/>${item('ep-1', { day: '2024-04-02' })}`,
      ),
    });
    host.serve(
      p2,
      rss(
        `<atom:link href="${p3}" rel="next"/>${item('ep-2', { day: '2024-03-01', rest: transcriptLink(FILE, 'text/vtt'), title: 'Older' })}`,
      ),
    );
    host.serve(p3, rss(item('ep-3', { day: '2024-02-01' })));
    host.serve(FILE, vtt(['Mara', 'Golden honey on page two']));

    const { notice, structured } = await ask(podcastSearchTranscripts, {
      episodes: ['7001/ep-2'],
      query: 'honey',
    });
    expect(notice).toBeUndefined();
    expect(host.count).toBe(3);
    expect(host.requests(p3)).toHaveLength(0);
    expect(structured.results[0]).toMatchObject({
      episode: '7001/ep-2',
      show_title: 'Paged',
      status: 'searched',
      title: 'Older',
      total_matches: 1,
    });
  });

  it('says linked pages were not read on not_listed when a later page fails', async () => {
    const p2 = `${feedUrl(7001)}?page=2`;
    const { host } = serveShows({
      7001: rss(`<atom:link href="${p2}" rel="next"/>${item('ep-1', { day: '2024-04-02' })}`),
    });
    host.serve(p2, { status: 503 });

    const { structured } = await ask(podcastSearchTranscripts, {
      episodes: ['7001/older'],
      query: 'honey',
    });
    expect(structured.results[0]).toMatchObject({ status: 'not_listed' });
    expect(structured.results[0]?.guidance).toMatch(/linked pages were not read/i);
    expect(structured.results[0]?.guidance).not.toMatch(/publishers drop old episodes/i);
  });
});
