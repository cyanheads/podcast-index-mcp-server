/**
 * @fileoverview `podcast_get_transcript` through its real handler, over a small catalog, the
 * catalog's and the feeds' worker threads, and a fake network.
 * @module tests/integration/podcast-get-transcript.int.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { podcastGetTranscript } from '@/mcp-server/tools/definitions/podcast-get-transcript.tool.js';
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
import { notShown, textOf } from '../helpers/shown.js';
import { reasonsOf } from '../helpers/tool-calls.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/feed-workers.js')).withCatalogAndFeedWorkers(await original()),
);

shareCatalog({ 7028: { title: '' } });

afterEach(() => vi.unstubAllEnvs());

type Page = z.output<typeof podcastGetTranscript.output>;

const FILE = 'https://t.example/one.vtt';
const feed = rss(
  `<title>Hive Hour</title>${item('g1', { rest: transcriptLink(FILE, 'text/vtt'), title: 'Smoke and honey' })}`,
);
/** This many passages of ten seconds, each its own index as text. */
const passagesOf = (count: number) =>
  vtt(...Array.from({ length: count }, (_, i) => [`V${i % 2}`, `number ${i}`] as const));
const indexes = ({ passages }: Page) => passages.map(({ index }) => index);

describe('a call that fails', () => {
  it('declares no reason but those below', () => {
    expect(reasonsOf(podcastGetTranscript)).toEqual([
      'catalog_not_ready',
      'feed_unavailable',
      'invalid_episode_reference',
      'invalid_language',
      'search_timed_out',
      'transcript_unavailable',
    ]);
  });

  const input = { episode: '7001/g1' };

  it('has no catalog to look the show up in', async () => {
    await serveNoCatalog();
    const failure = await askInVain(podcastGetTranscript, input);
    expect(failure).toMatchObject({ code: SERVICE_UNAVAILABLE, reason: 'catalog_not_ready' });
    expect(failure.hint).toContain('mirror init');
    expect(failure.retryable).toBeUndefined();
  });

  it('waits for the catalog longer than ten seconds', async () => {
    const served = serveShows({ 7001: feed });
    const failure = await outlastCatalog(served, () => askInVain(podcastGetTranscript, input));
    expect(failure).toMatchObject({ code: TIMEOUT, reason: 'search_timed_out', retryable: true });
    expect(failure.hint).toMatch(/again in a few seconds/);
  });

  it('names no episode in the form of a list row', async () => {
    const { host } = serveShows({ 7001: feed });
    for (const episode of ['g1', '7001', '7001/', 'show/g1', ' ', '*bees* | `x` <b>']) {
      const failure = await askInVain(podcastGetTranscript, { episode });
      expect(failure).toMatchObject({
        code: VALIDATION_ERROR,
        reason: 'invalid_episode_reference',
      });
      expect(failure.message).toContain(`"${episode.trim()}"`);
      expect(failure.hint).toContain('podcast_list_episodes');
      expect(failure.retryable).toBeUndefined();
    }
    expect(host.count).toBe(0);
  });

  it.each<[string, Reply, boolean, RegExp]>([
    ['is too large', TOO_LARGE, false, /50 MB/],
    ['is no feed', '<html></html>', false, /something other than a podcast feed/],
    ['does not answer', NO_CONNECTION, true, /could not be reached/],
    ['has a host that is down', { status: 503 }, true, /its host answered with HTTP 503\b/],
    ['is gone', { status: 410 }, false, /its host answered with HTTP 410\b/],
    ['is cut off', feed.slice(0, 400), true, /broke off/],
  ])('has a feed that %s', async (_name, reply, retryable, cause) => {
    serveShows({ 7001: reply });
    const failure = await askInVain(podcastGetTranscript, input);
    expect(failure).toMatchObject({
      code: SERVICE_UNAVAILABLE,
      reason: 'feed_unavailable',
      retryable,
    });
    expect(failure.message).toContain('feed 7001 (');
    expect(failure.message).toMatch(cause);
    expect(failure.hint).toContain('podcast_get_related_shows');
    expect(/\bcall (the tool )?again\b/i.test(failure.hint ?? '')).toBe(retryable);
  });

  it('has a feed that takes the whole thirty seconds', async () => {
    const served = serveShows({ 7001: feed });
    const failure = await outlastCall(served, feedUrl(7001), () =>
      askInVain(podcastGetTranscript, input),
    );
    expect(failure).toMatchObject({ reason: 'feed_unavailable', retryable: true });
    expect(failure.message).toMatch(/feed 7001 \(there was no time/);
  });

  it.each<[string, Reply[], string[], boolean]>([
    ['holds no text', ['WEBVTT\n\n'], ['empty'], false],
    ['is no transcript', ['<html><body><p>Sign in</p></body></html>'], ['unreadable'], false],
    ['is too large', [TOO_LARGE], ['too_large'], false],
    [
      'fails in one of those ways',
      ['WEBVTT\n\n', '%PDF-1.7', TOO_LARGE],
      ['empty', 'unreadable', 'too_large'],
      false,
    ],
    ['does not answer', [NO_CONNECTION], ['unreachable'], true],
    [
      'is empty or gone',
      ['WEBVTT\n\n', { status: 404 }],
      ['empty', 'unreachable, HTTP 404'],
      false,
    ],
    [
      'is gone or on a host that is down',
      [{ status: 404 }, { status: 503 }],
      ['unreachable, HTTP 404', 'unreachable, HTTP 503'],
      true,
    ],
  ])('has only transcripts of which each %s', async (_name, replies, reasons, retryable) => {
    const urls = replies.map((_, index) => `https://t.example/${index}.vtt`);
    const { host } = serveShows({
      7001: rss(item('g1', { rest: urls.map((url) => transcriptLink(url, 'text/vtt')).join('') })),
    });
    for (const [index, reply] of replies.entries()) host.serve(urls[index] as string, reply);
    const failure = await askInVain(podcastGetTranscript, input);
    expect(failure).toMatchObject({
      code: SERVICE_UNAVAILABLE,
      reason: 'transcript_unavailable',
      retryable,
    });
    expect(failure.message).toContain(reasons.map((reason) => `text/vtt (${reason})`).join(', '));
    expect(failure.hint).toMatch(/podcast_get_episodes with include_chapters true/);
    expect(/\bcall again\b/i.test(failure.hint ?? '')).toBe(retryable);
  });

  it('has a transcript that takes too long, whose type may be undeclared', async () => {
    const served = serveShows({ 7001: rss(item('g1', { rest: transcriptLink(FILE) })) });
    served.host.serve(FILE, passagesOf(1));
    const failure = await outlastRequest(served, FILE, () =>
      askInVain(podcastGetTranscript, input),
    );
    expect(failure).toMatchObject({ reason: 'transcript_unavailable', retryable: true });
    expect(failure.message).toContain('undeclared type (unreachable)');
    expect(failure.hint).toMatch(/\bcall again in a minute\b/i);
  });

  it('is cancelled, which is not an outage', async () => {
    const { host } = serveShows({ 7001: feed });
    host.serve(FILE, passagesOf(1));
    host.hold(FILE);
    const caller = new AbortController();
    const calling = askInVain(podcastGetTranscript, input, { context: { signal: caller.signal } });
    await host.arrived(1, FILE);
    caller.abort();
    const failure = await calling;
    expect(failure.code).toBe(-32_011);
    expect(failure.reason).not.toBe('transcript_unavailable');
  });
});

describe('an episode without a transcript to read', () => {
  it('is an answer that says what is missing', async () => {
    const { host } = serveShows({
      7001: rss(
        [
          '<title>Hive Hour</title>',
          item('silent', { day: '2024-01-10', title: 'Silent' }),
          item('german', { rest: transcriptLink(FILE, 'text/vtt', 'de'), title: 'Auf Deutsch' }),
        ].join(''),
      ),
    });
    const nothing = { available_languages: [], found: false, passages: [] };
    const read = async (episode: string, language?: string) => {
      const answer = await ask(podcastGetTranscript, { episode, ...(language && { language }) });
      expect(answer.notice).toBeUndefined();
      expect(notShown(answer.structured, answer.blocks)).toEqual([]);
      expect(textOf(answer.blocks)).toContain('Transcript found: no');
      const { guidance, ...rest } = answer.structured;
      return { guidance, rest };
    };

    const silent = await read('7001/silent', 'en');
    expect(silent.rest).toEqual({
      ...nothing,
      episode: '7001/silent',
      published: '2024-01-10T12:00:00Z',
      show_title: 'Hive Hour',
      title: 'Silent',
    });
    expect(silent.guidance).toMatch(/links no transcript.*podcast_get_episodes/);

    const german = await read('7001/german', 'en-US');
    expect(german.rest).toEqual({
      ...nothing,
      available_languages: ['de'],
      episode: '7001/german',
      show_title: 'Hive Hour',
      title: 'Auf Deutsch',
    });
    expect(german.guidance).toMatch(/is in "en-US".*It has: de\. .*without language/);

    const gone = await read('7001/gone');
    expect(gone.rest).toEqual({ ...nothing, episode: '7001/gone', show_title: 'Show 7001' });
    expect(gone.guidance).toMatch(/does not list.* 2 episodes, the oldest from 2024-01-10/);
    expect(gone.guidance).toContain('podcast_list_episodes with shows ["7001"]');

    const unknown = await read('7999/x');
    expect(unknown.rest).toEqual({ ...nothing, episode: '7999/x' });
    expect(unknown.guidance).toMatch(/feed ID 7999 .*2026-12-19.*podcast_search_shows/);
    expect(host.count).toBe(1);
  });
});

describe('pages', () => {
  const serve = (count: number) => {
    const { host } = serveShows({ 7001: feed });
    host.serve(FILE, passagesOf(count));
  };
  const read = (input: Omit<z.input<typeof podcastGetTranscript.input>, 'episode'> = {}) =>
    ask(podcastGetTranscript, { episode: '7001/g1', ...input });

  it('followed to the end give every passage once, in order', async () => {
    serve(23);
    const seen: Page['passages'] = [];
    const starts: number[] = [];
    for (let offset: number | undefined = 0; offset !== undefined; ) {
      starts.push(offset);
      const page: Page = (await read({ limit: 10, offset })).structured;
      expect(page.total_passages).toBe(23);
      seen.push(...page.passages);
      offset = page.next_offset;
    }
    expect(starts).toEqual([0, 10, 20]);
    expect(seen).toEqual(
      Array.from({ length: 23 }, (_, index) => ({
        end_s: index * 10 + 10,
        index,
        speaker: `V${index % 2}`,
        start_s: index * 10,
        text: `number ${index}`,
      })),
    );
  });

  it('that end with the last passage name no next one', async () => {
    serve(20);
    const { blocks, notice, structured } = await read({ limit: 10, offset: 10 });
    expect(indexes(structured)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    expect(structured).not.toHaveProperty('next_offset');
    expect(textOf(blocks)).not.toContain('next offset');
    expect(notice).toBeUndefined();
  });

  it('past the end are empty and lead back', async () => {
    serve(20);
    for (const offset of [20, 21, 1e15]) {
      const { notice, structured } = await read({ limit: 7, offset });
      expect(structured).toMatchObject({ found: true, passages: [], total_passages: 20 });
      expect(structured).not.toHaveProperty('next_offset');
      expect(notice).toContain(`Offset ${offset} is past the last of 20 passages`);
      expect(notice).toContain('offset 14.');
    }
    // The last of two full pages, not an empty third.
    expect((await read({ limit: 10, offset: 20 })).notice).toContain('offset 10.');
  });

  it('start at the passage that holds a second, unless an offset says otherwise', async () => {
    serve(20);
    for (const [from, first] of [
      [0, 0],
      [9.9, 0],
      [10, 1],
      [125.5, 12],
    ] as const) {
      const { notice, structured } = await read({ from_s: from, limit: 2 });
      expect(indexes(structured), String(from)).toEqual([first, first + 1]);
      expect(structured.next_offset).toBe(first + 2);
      expect(notice).toBeUndefined();
    }
    const continued = await read({ from_s: 125.5, limit: 2, offset: 3 });
    expect(indexes(continued.structured)).toEqual([3, 4]);
    expect(continued.notice).toBeUndefined();
  });

  it('after the last second give the last passage, and say where it ends', async () => {
    serve(20);
    const late = await read({ from_s: 4_000 });
    expect(indexes(late.structured)).toEqual([19]);
    expect(late.notice).toMatch(/^from_s 4000 is after the last passage, which ends at 0:03:20/);
    const within = await read({ from_s: 195 });
    expect(indexes(within.structured)).toEqual([19]);
    expect(within.notice).toBeUndefined();
    // On a continued page the second asked for no longer counts.
    const continued = await read({ from_s: 4_000, offset: 19 });
    expect(indexes(continued.structured)).toEqual([19]);
    expect(continued.notice).toBeUndefined();
  });

  it('of a transcript without times start at the first passage, and say so', async () => {
    const { host } = serveShows({
      7001: rss(item('g1', { rest: transcriptLink(FILE, 'text/plain') })),
    });
    host.serve(FILE, 'Mara: Good evening.\nIlse: Hello.\nMara: Smoke first.');
    const { blocks, notice, structured } = await read({ from_s: 60 });
    expect(structured).toMatchObject({ format: 'text', total_passages: 3 });
    expect(structured.passages[0]).toEqual({ index: 0, speaker: 'Mara', text: 'Good evening.' });
    expect(notice).toMatch(/gives no times.*from_s was ignored/);
    expect(textOf(blocks)).toContain('Mara · no times · passage 0');
    expect((await read()).notice).toBeUndefined();
  });

  it('refuse a start or an offset below zero', async () => {
    serve(1);
    for (const input of [{ offset: -1 }, { offset: 0.5 }, { from_s: -1 }]) {
      const failure = await askInVain(podcastGetTranscript, { episode: '7001/g1', ...input });
      expect(failure).toMatchObject({ code: INVALID_PARAMS });
      expect(failure.message).toContain(Object.keys(input)[0]);
    }
  });
});

describe('the page size', () => {
  /** The tool and the services under it as a server with this variable has them. */
  async function load(clamp: string) {
    vi.stubEnv('PODCAST_INDEX_CLAMP_LIMITS', clamp);
    vi.resetModules();
    const [{ podcastGetTranscript: tool }, helpers] = await Promise.all([
      import('@/mcp-server/tools/definitions/podcast-get-transcript.tool.js'),
      import('../helpers/live-tools.js'),
    ]);
    const { host } = await helpers.serveOwnShows({ 7001: feed });
    host.serve(FILE, passagesOf(1_010));
    const input = (limit?: number) => ({
      episode: '7001/g1',
      ...(limit !== undefined && { limit }),
    });
    return {
      count: async (limit?: number) => {
        const { notice, structured } = await helpers.ask(tool, input(limit));
        return { next: structured.next_offset, notice, rows: structured.passages.length };
      },
      refused: (limit: number) => helpers.askInVain(tool, input(limit)),
    };
  }

  it.each(['true', 'false'])('is 40, and 1,000 at most, with the switch %s', async (clamp) => {
    const { count, refused } = await load(clamp);
    expect(await count()).toEqual({ next: 40, notice: undefined, rows: 40 });
    expect(await count(1_000)).toEqual({ next: 1_000, notice: undefined, rows: 1_000 });
    expect(await refused(0)).toMatchObject({ code: INVALID_PARAMS });
  });

  it('is reduced to the maximum, and says so', async () => {
    const { count } = await load('true');
    const { next, notice, rows } = await count(1_001);
    expect([next, rows]).toEqual([1_000, 1_000]);
    expect(notice).toMatch(/^limit 1001 is above .*1,000 was applied\. .*next_offset/);
  });

  it('is refused above the maximum when the switch is off', async () => {
    const { refused } = await load('false');
    const failure = await refused(1_001);
    expect(failure.code).toBe(INVALID_PARAMS);
    expect(failure.message).toMatch(/limit/);
    expect(failure.message).toMatch(/1,?000/);
  });
});

it('reads the file that can be read, and names those that cannot', async () => {
  const dead = 'https://t.example/dead.vtt';
  const good = 'https://t.example/good.srt';
  const rest = transcriptLink(dead, 'text/vtt') + transcriptLink(good, 'application/srt', 'de');
  const { host } = serveShows({ 7001: rss(item('g1', { rest })) });
  host.serve(dead, { status: 404 });
  host.serve(good, '1\n00:00:01,000 --> 00:00:02,500\nEndlich Bienen\n');
  const { blocks, notice, structured } = await ask(podcastGetTranscript, { episode: '7001/g1' });
  expect(structured).toEqual({
    available_languages: ['en', 'de'],
    episode: '7001/g1',
    failed_formats: [{ http_status: 404, reason: 'unreachable', type: 'text/vtt', url: dead }],
    format: 'srt',
    found: true,
    language: 'de',
    passages: [{ end_s: 2.5, index: 0, start_s: 1, text: 'Endlich Bienen' }],
    show_title: 'Show 7001',
    source_url: good,
    total_passages: 1,
  });
  expect(notice).toBeUndefined();
  expect(notShown(structured, blocks, ['passages.text'])).toEqual([]);
});

it('reads the language asked for, blank meaning any', async () => {
  const rest = `${transcriptLink('https://t.example/en.vtt', 'text/vtt', 'en-GB')}${transcriptLink('https://t.example/de.vtt', 'text/vtt', 'de')}`;
  const { host } = serveShows({ 7001: rss(item('g1', { rest })) });
  for (const name of ['en', 'de']) host.serve(`https://t.example/${name}.vtt`, passagesOf(1));
  for (const [language, source] of [
    ['de', 'de'],
    ['en', 'en-gb'],
    [' ', 'en-gb'],
  ] as const) {
    const { structured } = await ask(podcastGetTranscript, { episode: '7001/g1', language });
    expect(structured.language, language).toBe(source);
    expect(structured.available_languages).toEqual(['en-gb', 'de']);
  }
});

it('finds an episode whose GUID holds slashes and control characters', async () => {
  const guid = 'https://e.example/2024/?p=1\u0007\n#top';
  const { host } = serveShows({ 7001: rss(item(guid, { rest: transcriptLink(FILE) })) });
  host.serve(FILE, passagesOf(1));
  for (const episode of [`7001/${guid}`, '7001/https://e.example/2024/?p=1 #top']) {
    const { structured } = await ask(podcastGetTranscript, { episode });
    expect(structured).toMatchObject({
      episode: '7001/https://e.example/2024/?p=1 #top',
      found: true,
    });
  }
});

it('says when the feed it went by is an older copy', async () => {
  const { clock, host } = serveShows({ 7001: [feed, { status: 503 }] });
  host.serve(FILE, passagesOf(1));
  expect((await ask(podcastGetTranscript, { episode: '7001/g1' })).notice).toBeUndefined();
  clock.nowMs += 16 * 60_000;
  const { notice, structured } = await ask(podcastGetTranscript, { episode: '7001/g1' });
  expect(structured.found).toBe(true);
  expect(notice).toMatch(/^One feed could not be read just now.*feed 7001 at 2024-03-05T12:00:00Z/);
  const gone = await ask(podcastGetTranscript, { episode: '7001/gone' });
  expect(gone.structured.guidance).toContain('in the copy read at 2024-03-05T12:00:00Z');
});

it('carries the same passages on both surfaces, whatever was said', async () => {
  const segments = HOSTILE.map((text, index) => ({
    body: text,
    endTime: index * 10 + 9.5,
    speaker: text.slice(0, 40).trim(),
    startTime: index * 10 + 0.25,
  }));
  const url = 'https://t.example/a|b\\c.json?x=<1>&y=(2)';
  const deadType = 'text/vtt; note=a | *b* <i>c</i>';
  const rest = `${transcriptLink('https://t.example/no|ne', deadType)}${transcriptLink(url, 'application/json')}`;
  const { host } = serveShows({
    7001: rss(
      `<title>Hive | *Hour*</title>${item(`${HOSTILE[0]}/1`, { rest, title: '# A `title` | <b>' })}`,
    ),
  });
  host.serve(url, JSON.stringify({ segments, version: '1.0.0' }));
  host.serve('https://t.example/no|ne', { status: 404 });
  const { blocks, structured } = await ask(podcastGetTranscript, {
    episode: `7001/${HOSTILE[0]}/1`,
    limit: HOSTILE.length - 1,
  });
  expect(structured).toMatchObject({
    episode: `7001/${HOSTILE[0]}/1`,
    failed_formats: [{ reason: 'unreachable', type: deadType, url: 'https://t.example/no|ne' }],
    next_offset: HOSTILE.length - 1,
    show_title: 'Hive | *Hour*',
    source_url: url,
    title: '# A `title` | <b>',
    total_passages: HOSTILE.length,
  });
  expect(structured.passages.map(({ speaker, text }) => [speaker, text])).toEqual(
    segments.slice(0, -1).map(({ body, speaker }) => [speaker, body]),
  );
  expect(notShown(structured, blocks, ['passages.text'])).toEqual([]);
  expect(blocks[0]).toMatchObject({ kind: 'heading', level: 1, line: { text: structured.title } });
  expect(blocks[1]).toMatchObject({ lines: [{ codes: [structured.episode] }, {}, {}, {}] });
  expect(textOf(blocks)).toContain('Transcript found: yes');
});

it('says of an episode without names or languages that none was given', async () => {
  const { host } = serveShows({ 7028: rss(item('bare', { rest: transcriptLink(FILE) })) });
  host.serve(FILE, 'Only words.');
  const { blocks, structured } = await ask(podcastGetTranscript, { episode: '7028/bare' });
  expect(structured).not.toHaveProperty('title');
  expect(structured).not.toHaveProperty('show_title');
  expect(structured.passages).toEqual([{ index: 0, text: 'Only words.' }]);
  const text = textOf(blocks);
  expect(text).toMatch(/^Not given\n/);
  expect(text).toContain('Show: Not given');
  expect(text).toContain('Speaker not given · no times · passage 0');
});

it('takes no contact of an owner or author from a feed', async () => {
  const contact =
    '<itunes:owner><itunes:name>zqname</itunes:name><itunes:email>zqa@mail.example</itunes:email></itunes:owner><managingEditor>zqc@mail.example (zqname)</managingEditor>';
  const rest = `<author>zqe@mail.example (zqname)</author>${transcriptLink(FILE, 'text/vtt')}`;
  const { host } = serveShows({
    7001: rss(contact + item('g', { rest })),
    7002: rss(contact + item('g', { rest })).slice(0, -20),
  });
  host.serve(FILE, passagesOf(1));
  for (const episode of ['7001/g', '7001/gone']) {
    const answer = await ask(podcastGetTranscript, { episode });
    expect(JSON.stringify(answer)).not.toMatch(/zq/);
  }
  const failure = await askInVain(podcastGetTranscript, { episode: '7002/g' });
  expect(failure.reason).toBe('feed_unavailable');
  expect(JSON.stringify(failure)).not.toMatch(/zq/);
});

it('publishes whole numbers as plain integers', () => {
  expect(numbersIn(podcastGetTranscript.output)).toEqual({
    replaced_by: { type: 'integer', minimum: 1 },
    ...plainIntegers(
      'failed_formats.http_status',
      'passages.index',
      'total_passages',
      'next_offset',
    ),
    ...plainNumbers('passages.end_s', 'passages.start_s'),
  });
});

describe('paged feeds (rel="next")', () => {
  it('reads a transcript for an episode on page 2 and stops before page 3', async () => {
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
    host.serve(FILE, passagesOf(2));

    const { notice, structured } = await ask(podcastGetTranscript, { episode: '7001/ep-2' });
    expect(notice).toBeUndefined();
    expect(host.count).toBe(3);
    expect(host.requests(p3)).toHaveLength(0);
    expect(structured).toMatchObject({
      episode: '7001/ep-2',
      found: true,
      show_title: 'Paged',
      title: 'Older',
      total_passages: 2,
    });
  });

  it('says linked pages were not read on not_listed when a later page fails', async () => {
    const p2 = `${feedUrl(7001)}?page=2`;
    const { host } = serveShows({
      7001: rss(`<atom:link href="${p2}" rel="next"/>${item('ep-1', { day: '2024-04-02' })}`),
    });
    host.serve(p2, { status: 404 });

    const { structured } = await ask(podcastGetTranscript, { episode: '7001/older' });
    expect(structured.found).toBe(false);
    expect(structured.guidance).toMatch(/linked pages were not read/i);
    expect(structured.guidance).not.toMatch(/publishers drop old episodes/i);
  });
});
