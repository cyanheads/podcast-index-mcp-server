/**
 * @fileoverview `podcast_get_episodes` through its real handler, over a small catalog, the
 * catalog's and the feeds' worker threads, and a fake network.
 * @module tests/integration/podcast-get-episodes.int.test
 */

import { describe, expect, it, vi } from 'vitest';
import { podcastGetEpisodes } from '@/mcp-server/tools/definitions/podcast-get-episodes.tool.js';
import { podcastListEpisodes } from '@/mcp-server/tools/definitions/podcast-list-episodes.tool.js';
import { rss } from '../helpers/feeds.js';
import {
  ask,
  askInVain,
  feedUrl,
  HOSTILE,
  item,
  outlastCall,
  outlastCatalog,
  outlastRequest,
  SERVICE_UNAVAILABLE,
  serveNoCatalog,
  serveShows,
  shareCatalog,
  smallFeed,
  TIMEOUT,
  TOO_LARGE,
  transcriptLink,
  VALIDATION_ERROR,
  xml,
} from '../helpers/live-tools.js';
import { numbersIn, plainIntegers, plainNumbers } from '../helpers/output-schemas.js';
import { NO_CONNECTION } from '../helpers/publisher-host.js';
import { listUnder, notShown, sections, textOf } from '../helpers/shown.js';
import { reasonsOf } from '../helpers/tool-calls.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/feed-workers.js')).withCatalogAndFeedWorkers(await original()),
);

shareCatalog({ 7028: { title: '' } });

/** A feed of one episode. */
const CUT_OFF = smallFeed('Cut').slice(0, 420);
const A_PAGE = '<!doctype html><html><body>Sign in</body></html>';

it('returns subtitle notes and the item’s own AI disclosure', async () => {
  const rest =
    '<itunes:subtitle><b>Bee</b> whisperer</itunes:subtitle><podcast:txt purpose="ai-content">false</podcast:txt>';
  serveShows({
    7001: rss('<podcast:txt purpose="ai-content">true</podcast:txt>' + item('bee', { rest })),
  });
  const result = await ask(podcastGetEpisodes, { episodes: ['7001/bee'] });
  expect(result.structured.results).toMatchObject([
    { notes: '**Bee** whisperer', ai_content: false },
  ]);
  expect(result.blocks).toContainEqual({
    kind: 'code',
    language: 'text',
    text: '**Bee** whisperer',
  });
  expect(textOf(result.blocks)).toContain('AI content: no');
});

describe('a call that fails', () => {
  it('declares no reason but those below', () => {
    expect(reasonsOf(podcastGetEpisodes)).toEqual([
      'catalog_not_ready',
      'feed_unavailable',
      'invalid_episode_reference',
      'search_timed_out',
    ]);
  });

  it('has no catalog to look the shows up in', async () => {
    await serveNoCatalog();
    const failure = await askInVain(podcastGetEpisodes, { episodes: ['7001/g1'] });
    expect(failure).toMatchObject({ code: SERVICE_UNAVAILABLE, reason: 'catalog_not_ready' });
    expect(failure.hint).toContain('mirror init');
    expect(failure.retryable).toBeUndefined();
  });

  it('waits for the catalog longer than ten seconds', async () => {
    const served = serveShows({ 7001: smallFeed('One') });
    const failure = await outlastCatalog(served, () =>
      askInVain(podcastGetEpisodes, { episodes: ['7001/g1'] }),
    );
    expect(failure).toMatchObject({ code: TIMEOUT, reason: 'search_timed_out', retryable: true });
    expect(failure.hint).toMatch(/again in a few seconds/);
    expect(served.host.count).toBe(0);
  });

  it('names no episode in the form of a list row', async () => {
    const { host } = serveShows({ 7001: smallFeed('One') });
    const bad = ['g1', '7001', '7001/', '/g1', 'show/g1', '-7001/g1', 'https://e.example/1', ' '];
    for (const episodes of [...bad.map((value) => [value]), bad]) {
      const failure = await askInVain(podcastGetEpisodes, { episodes });
      expect(failure, String(episodes)).toMatchObject({
        code: VALIDATION_ERROR,
        reason: 'invalid_episode_reference',
      });
      expect(failure.hint).toContain('podcast_list_episodes');
      expect(failure.retryable).toBeUndefined();
    }
    expect(host.count).toBe(0);
  });

  it.each([
    ['is too large', [TOO_LARGE], /50 MB/],
    ['is no feed', [A_PAGE], /something other than a podcast feed/],
    ['are too large and no feed', [TOO_LARGE, A_PAGE], /50 MB.*something other than/],
    ['is not there', [{ status: 404 }], /its host answered with HTTP 404\b/],
  ])('and would again, since every feed %s', async (_name, replies, causes) => {
    const ids = replies.map((_, index) => 7_001 + index);
    serveShows(Object.fromEntries(replies.map((reply, index) => [7_001 + index, reply])));
    const failure = await askInVain(podcastGetEpisodes, { episodes: ids.map((id) => `${id}/g1`) });
    expect(failure).toMatchObject({
      code: SERVICE_UNAVAILABLE,
      reason: 'feed_unavailable',
      retryable: false,
    });
    for (const id of ids) expect(failure.message).toContain(`feed ${id} (`);
    expect(failure.message).toMatch(causes);
    expect(failure.hint).toContain('podcast_get_related_shows');
    expect(failure.hint).not.toMatch(/\bcall (the tool )?again\b|\bin a minute\b/i);
  });

  it.each([
    ['does not answer', [NO_CONNECTION]],
    ['is cut off', [CUT_OFF]],
    ['has a host that is down, and another is too large', [{ status: 503 }, TOO_LARGE]],
  ])('and may not again, since a feed %s', async (_name, replies) => {
    const ids = replies.map((_, index) => 7_001 + index);
    serveShows(Object.fromEntries(replies.map((reply, index) => [7_001 + index, reply])));
    const failure = await askInVain(podcastGetEpisodes, { episodes: ids.map((id) => `${id}/g1`) });
    expect(failure).toMatchObject({
      code: SERVICE_UNAVAILABLE,
      reason: 'feed_unavailable',
      retryable: true,
    });
    for (const id of ids) expect(failure.message).toContain(`feed ${id} (`);
    expect(failure.hint).toMatch(/\bcall again in a minute\b/i);
  });

  it('names a feed once, however many of its episodes were asked for', async () => {
    serveShows({ 7001: { status: 503 } });
    const failure = await askInVain(podcastGetEpisodes, { episodes: ['7001/a', '7001/b'] });
    expect(failure.message.match(/feed 7001/g)).toHaveLength(1);
  });

  it('has thirty seconds in all', async () => {
    const served = serveShows({ 7001: smallFeed('One') });
    const failure = await outlastCall(served, feedUrl(7001), () =>
      askInVain(podcastGetEpisodes, { episodes: ['7001/g1'] }),
    );
    expect(failure).toMatchObject({ reason: 'feed_unavailable', retryable: true });
    expect(failure.message).toMatch(/feed 7001 \(there was no time/);
  });
});

describe('an episode that is not returned', () => {
  it('says which of the ways to miss it was, and what to do', async () => {
    const served = serveShows({
      7001: rss(
        item('new', { day: '2024-02-01', title: 'Found' }) + item('old', { day: '2023-11-30' }),
      ),
      7002: { status: 503 },
      7003: smallFeed('Slow'),
      7004: TOO_LARGE,
      7005: CUT_OFF,
      7006: A_PAGE,
      7007: rss(item('undated')),
      7008: { status: 410 },
    });
    const episodes = [
      '7001/new',
      '7001/gone',
      '7002/x',
      '7003/x',
      '7004/x',
      '7005/x',
      '7006/x',
      '7007/gone',
      '7999/x',
      'not one',
      '7008/x',
    ];
    const { blocks, notice, structured } = await outlastRequest(served, feedUrl(7003), () =>
      ask(podcastGetEpisodes, { episodes }),
    );
    const { results } = structured;
    expect(results.map(({ episode, found, miss }) => [episode, found, miss])).toEqual([
      ['7001/new', true, undefined],
      ['7001/gone', false, 'not_listed'],
      ['7002/x', false, 'feed_unavailable'],
      ['7003/x', false, 'feed_unavailable'],
      ['7004/x', false, 'feed_unavailable'],
      ['7005/x', false, 'feed_unavailable'],
      ['7006/x', false, 'feed_unavailable'],
      ['7007/gone', false, 'not_listed'],
      ['7999/x', false, 'not_in_catalog'],
      ['not one', false, 'invalid_reference'],
      ['7008/x', false, 'feed_unavailable'],
    ]);
    const guidance = results.map((result) => result.guidance ?? '');
    expect(guidance[0]).toBe('');
    expect(guidance[1]).toMatch(/Feed 7001 does not list.* 2 episodes, the oldest from 2023-11-30/);
    expect(guidance[1]).toContain('podcast_list_episodes with shows ["7001"]');
    expect(guidance[7]).toMatch(/It holds 1 episode;/);
    expect(guidance[7]).not.toMatch(/oldest from/);
    expect(guidance[8]).toMatch(/feed ID 7999 .*2026-12-19.*podcast_search_shows/);
    expect(guidance[9]).toMatch(/\{feed_id\}\/\{guid\}.*podcast_list_episodes/);

    // A feed that was not read says nothing about the episode, and only some are worth another call.
    const unread: [position: number, feedId: number, cause: RegExp, again: boolean][] = [
      [2, 7002, /its host answered with HTTP 503\b/, true],
      [3, 7003, /its host .*sent nothing for 10 seconds/, true],
      [4, 7004, /50 MB/, false],
      [5, 7005, /broke off/, true],
      [6, 7006, /something other than/, false],
      [10, 7008, /its host answered with HTTP 410\b/, false],
    ];
    for (const [position, feedId, cause, again] of unread) {
      const text = guidance[position] ?? '';
      expect(text).toMatch(/says nothing about the episode/);
      expect(text).toContain(`feed ${feedId} (`);
      expect(text).toMatch(cause);
      expect(/\bcall again in a minute\b/i.test(text), text).toBe(again);
      expect(text).not.toMatch(/does not list/);
    }
    expect(notice).toMatch(/^10 of 11 episodes were not found: see guidance on those results\.$/);

    const shown = sections(blocks, 2);
    for (const [index, result] of results.entries()) {
      const text = textOf(shown[index] ?? []);
      expect(text).toContain(`Found: ${result.found ? 'yes' : `no, ${result.miss}`}`);
      if (result.found) continue;
      expect(shown[index]?.[0]).toMatchObject({ line: { codes: [result.episode] } });
      expect(text).toContain(result.guidance);
      // Nothing is said of what is not known.
      expect(Object.keys(result).toSorted()).toEqual(['episode', 'found', 'guidance', 'miss']);
    }
  });

  it('is one episode in the singular, and never a failure when its feed was read', async () => {
    serveShows({ 7001: smallFeed('One') });
    const { notice, structured } = await ask(podcastGetEpisodes, { episodes: ['7001/gone'] });
    expect(structured.results).toMatchObject([{ found: false, miss: 'not_listed' }]);
    expect(notice).toMatch(/^1 of 1 episode was not found: see guidance on that result\.$/);
  });

  it('beside an unread feed leaves the call a success', async () => {
    serveShows({ 7001: { status: 503 } });
    for (const other of ['7999/x', 'not one']) {
      const { structured } = await ask(podcastGetEpisodes, { episodes: ['7001/g1', other] });
      expect(structured.results.map(({ miss }) => miss)).toEqual([
        'feed_unavailable',
        other === 'not one' ? 'invalid_reference' : 'not_in_catalog',
      ]);
    }
  });
});

describe('references', () => {
  it('lead back from a list row to its episode, whatever the GUID holds', async () => {
    const guids = [
      'https://e.example/2024/01/?p=1&q=2#top',
      'a\u0000b\u0007\tc\n\n d',
      ' spaced   out ',
      'tag:e.example,2024:/1/',
      ...HOSTILE,
    ];
    /** A zero byte cannot stand in XML; the reader takes it as it does any control character. */
    serveShows({
      7001: rss(guids.map((guid, index) => item(guid, { title: `Number ${index}` })).join('')),
    });
    const listed = await ask(podcastListEpisodes, { shows: ['7001'] });
    const episodes = listed.structured.episodes.map(({ episode }) => episode);
    expect(episodes.slice(0, 4)).toEqual([
      '7001/https://e.example/2024/01/?p=1&q=2#top',
      '7001/a b c d',
      '7001/spaced out',
      '7001/tag:e.example,2024:/1/',
    ]);
    const { notice, structured } = await ask(podcastGetEpisodes, { episodes });
    expect(structured.results.map(({ title }) => title)).toEqual(
      guids.map((_, index) => `Number ${index}`),
    );
    expect(notice).toBeUndefined();

    // As a client may send it that kept the feed's own text.
    const raw = await ask(podcastGetEpisodes, { episodes: [` 7001/${guids[1]} `] });
    expect(raw.structured.results).toMatchObject([
      { episode: '7001/a b c d', found: true, title: 'Number 1' },
    ]);
  });

  it('that repeat are read once, and one feed costs one request', async () => {
    const { host } = serveShows({ 7001: rss(item('a') + item('b')), 7002: smallFeed('Two') });
    const { notice, structured } = await ask(podcastGetEpisodes, {
      episodes: ['7001/b', '7002/g1', '7001/a', ' 7001/b', '7001/b\n', ''],
    });
    expect(structured.results.map(({ episode }) => episode)).toEqual([
      '7001/b',
      '7002/g1',
      '7001/a',
    ]);
    expect(notice).toBeUndefined();
    expect(host.count).toBe(2);
  });

  it('past the 25th are left for a call that sends them as they came back', async () => {
    const guids = Array.from({ length: 28 }, (_, index) => `e/${index}`);
    serveShows({ 7001: rss(guids.map((guid) => item(guid)).join('')) });
    const episodes = guids.map((guid) => `7001/${guid}`);
    const first = await ask(podcastGetEpisodes, { episodes: [...episodes, 'not one'] });
    expect(first.structured.results.map(({ episode }) => episode)).toEqual(episodes.slice(0, 25));
    expect(first.structured.deferred).toEqual([...episodes.slice(25), 'not one']);
    expect(first.notice).toMatch(/^Only the first 25 references .*\bepisodes\b.*\b4 in deferred/);
    expect(first.blocks.at(-1)).toMatchObject({
      lines: [{ codes: [...episodes.slice(25), 'not one'] }],
    });
    const rest = await ask(podcastGetEpisodes, { episodes: first.structured.deferred });
    expect(rest.structured.results.map(({ found }) => found)).toEqual([true, true, true, false]);
    expect(rest.structured.deferred).toEqual([]);
  });

  it('of which only a deferred one has the form are no failure', async () => {
    const { host } = serveShows({});
    const bad = Array.from({ length: 25 }, (_, index) => `guid ${index}`);
    const { structured } = await ask(podcastGetEpisodes, { episodes: [...bad, '7001/g1'] });
    expect(structured.results.map(({ miss }) => miss)).toEqual(Array(25).fill('invalid_reference'));
    expect(structured.deferred).toEqual(['7001/g1']);
    expect(host.count).toBe(0);
  });

  it('are answered from an older copy when their feed fails', async () => {
    const { clock } = serveShows({
      7001: [smallFeed('One'), { status: 503 }],
      7002: [smallFeed('Two'), smallFeed('Two')],
    });
    const episodes = ['7001/g1', '7001/gone', '7002/g1'];
    await ask(podcastGetEpisodes, { episodes });
    clock.nowMs += 16 * 60_000;
    const { notice, structured } = await ask(podcastGetEpisodes, { episodes });
    expect(structured.results.map(({ found }) => found)).toEqual([true, false, true]);
    expect(structured.results[1]?.guidance).toContain('in the copy read at 2024-03-05T12:00:00Z');
    expect(notice).toMatch(
      /One feed could not be read just now.*feed 7001 at 2024-03-05T12:00:00Z/,
    );
    expect(notice).not.toContain('7002');
  });
});

describe('chapters', () => {
  const link = (url: string) => `<podcast:chapters url="${url}" type="application/json+chapters"/>`;
  const FILE = 'https://c.example/chapters.json';
  const DEAD = 'https://c.example/dead.json';
  const inline = `<psc:chapters xmlns:psc="http://podlove.org/simple-chapters" version="1.2"><psc:chapter start="00:00:30" title="In the feed"/></psc:chapters>`;
  const feed = rss(
    [
      item('file', { rest: link(FILE) }),
      item('dead', { rest: link(DEAD) }),
      item('inline', { rest: inline }),
      item('both', { rest: link(DEAD) + inline }),
      item('none'),
    ].join(''),
  );
  const episodes = ['file', 'dead', 'inline', 'both', 'none'].map((guid) => `7001/${guid}`);
  const chapters = JSON.stringify({
    chapters: [
      { endTime: 750.5, startTime: 60, title: HOSTILE[0], url: 'https://p.example/a|b?c=(1)' },
      { startTime: 3_750 },
      { startTime: 0, title: 'Opening' },
    ],
    version: '1.2.0',
  });

  it('are read when asked for, from the file, else from the feed', async () => {
    const { host } = serveShows({ 7001: feed });
    host.serve(FILE, chapters);
    host.serve(DEAD, { status: 404 });
    const { blocks, notice, structured } = await ask(podcastGetEpisodes, {
      episodes,
      include_chapters: true,
    });
    const { results } = structured;
    expect(results.map((result) => [result.has_chapters, result.chapters_status])).toEqual([
      [true, 'ok'],
      [true, 'unavailable'],
      [true, 'ok'],
      [true, 'ok'],
      [false, undefined],
    ]);
    expect(results[0]?.chapters).toEqual([
      { start_s: 0, title: 'Opening' },
      { end_s: 750.5, start_s: 60, title: HOSTILE[0], url: 'https://p.example/a|b?c=(1)' },
      { start_s: 3_750 },
    ]);
    expect(results[1]).toMatchObject({ chapters_url: DEAD, found: true });
    expect(results[1]).not.toHaveProperty('chapters');
    expect(results[2]?.chapters).toEqual([{ start_s: 30, title: 'In the feed' }]);
    expect(results[3]?.chapters).toEqual(results[2]?.chapters);
    // A chapters file that cannot be read is no miss.
    expect(notice).toBeUndefined();

    const shown = sections(blocks, 2);
    for (const [index, result] of results.entries()) {
      expect(notShown(result, shown[index] ?? [], ['notes'])).toEqual([]);
    }
    expect(listUnder(shown[0] ?? [], 'Chapters:').map(({ text }) => text.slice(0, 7))).toEqual([
      '0:00:00',
      '0:01:00',
      '1:02:30',
    ]);
  });

  it('that a file lists none of are none, not unavailable', async () => {
    const { host } = serveShows({ 7001: feed });
    host.serve(FILE, '{"version":"1.2.0","chapters":[]}');
    const { blocks, structured } = await ask(podcastGetEpisodes, {
      episodes: ['7001/file'],
      include_chapters: true,
    });
    expect(structured.results[0]).toMatchObject({ chapters: [], chapters_status: 'ok' });
    expect(textOf(blocks)).toContain('Chapters: none');
  });

  it('are not read unless asked for', async () => {
    const { host } = serveShows({ 7001: feed });
    const { structured } = await ask(podcastGetEpisodes, { episodes });
    expect(structured.results.map((result) => result.has_chapters)).toEqual([
      true,
      true,
      true,
      true,
      false,
    ]);
    for (const result of structured.results) {
      expect(result).not.toHaveProperty('chapters');
      expect(result).not.toHaveProperty('chapters_status');
    }
    expect(host.count).toBe(1);
  });
});

describe('both surfaces', () => {
  it('carry everything a feed says, whatever the publisher wrote', async () => {
    const person = (text: string, index: number) =>
      `<podcast:person role="${xml(`${text} role`)}" href="${xml(`https://p.example/${index}|x\\y?z=<1>`)}">${xml(text)}</podcast:person>`;
    const feed = rss(
      `<title>${xml(HOSTILE[7])}</title>${HOSTILE.map((text, index) =>
        item(`${text}/${index}`, {
          day: '2024-01-10',
          rest: [
            `<link>${xml(`https://e.example/${index}|x\\y?z=<1>&(2)`)}</link>`,
            `<description>${xml(`<p>${xml(text)}</p><ul><li>${xml(text)}</li></ul><pre>\`\`\`\`\n${xml(text)}\n\`\`\`\`</pre>`)}</description>`,
            HOSTILE.map(person).join(''),
            `<enclosure url="${xml(`https://a.example/${index}|.mp3?x=<1>`)}" type="${xml(`${text} media`)}" length="12345678"/>`,
            `<itunes:image href="${xml(`https://i.example/${index}|x\\y.jpg`)}"/>`,
            HOSTILE.map((other, at) =>
              transcriptLink(`https://t.example/${index}/${at}|x\\y`, `${other} type`, 'en'),
            ).join(''),
            transcriptLink(`https://t.example/${index}/bare`),
            `<podcast:chapters url="${xml(`https://c.example/${index}|x`)}" type="application/json"/>`,
            HOSTILE.map(
              (other, at) =>
                `<podcast:soundbite startTime="${at + 100.5}" duration="${at + 30}">${xml(other)}</podcast:soundbite>`,
            ).join(''),
            '<podcast:soundbite startTime="9"/>',
            `<podcast:location geo="geo:47.6,-122.3" osm="R${index + 113_314}">${xml(text)}</podcast:location>`,
            `<podcast:license url="${xml(`https://l.example/${index}|x`)}">${xml(text)}</podcast:license>`,
            `<itunes:duration>${index + 3_600}</itunes:duration><itunes:season>3</itunes:season><itunes:episode>${index + 40}</itunes:episode>`,
            '<itunes:episodeType>full</itunes:episodeType><itunes:explicit>true</itunes:explicit>',
          ].join(''),
          title: text,
        }),
      ).join('')}`,
    );
    serveShows({ 7001: feed });
    const { blocks, notice, structured } = await ask(podcastGetEpisodes, {
      episodes: HOSTILE.map((text, index) => `7001/${text}/${index}`),
    });
    expect(notice).toBeUndefined();
    const shown = sections(blocks, 2);
    expect(shown).toHaveLength(HOSTILE.length);
    for (const [index, text] of HOSTILE.entries()) {
      const result = structured.results[index];
      const section = shown[index] ?? [];
      expect(result).toMatchObject({
        audio_bytes: 12_345_678,
        audio_type: `${text} media`,
        audio_url: `https://a.example/${index}|.mp3?x=<1>`,
        chapters_url: `https://c.example/${index}|x`,
        duration_s: index + 3_600,
        episode: `7001/${text}/${index}`,
        explicit: true,
        feed_url: feedUrl(7001),
        image_url: `https://i.example/${index}|x\\y.jpg`,
        license: { text, url: `https://l.example/${index}|x` },
        location: { geo: 'geo:47.6,-122.3', name: text, osm: `R${index + 113_314}` },
        number: index + 40,
        page_url: `https://e.example/${index}|x\\y?z=<1>&(2)`,
        people_from: 'episode',
        season: 3,
        show_title: HOSTILE[7],
        title: text,
        type: 'full',
      });
      expect(result?.people).toEqual(
        HOSTILE.map((name, at) => ({
          link: `https://p.example/${at}|x\\y?z=<1>`,
          name,
          role: `${name} role`.toLowerCase(),
        })),
      );
      expect(result?.soundbites?.at(-1)).toEqual({ start_s: 9 });
      expect(result?.soundbites?.slice(0, -1)).toEqual(
        HOSTILE.map((title, at) => ({ duration_s: at + 30, start_s: at + 100.5, title })),
      );
      expect(result?.transcripts).toHaveLength(HOSTILE.length + 1);
      expect(result?.notes).toContain('````');
      expect(notShown(result ?? {}, section, ['notes']), text).toEqual([]);
      expect(section[0]).toMatchObject({ kind: 'heading', line: { text } });
      expect(section.flatMap((block) => (block.kind === 'code' ? [block.text] : []))).toEqual([
        result?.notes,
      ]);
      // Found or not, then seven lines of one-line fields: none of them broke.
      expect(
        section.slice(1, 3).map((block) => (block.kind === 'paragraph' ? block.lines.length : 0)),
      ).toEqual([1, 7]);
      const line = textOf(section);
      expect(line).toContain('Explicit: yes');
      expect(line).toContain('Chapters: yes');
      expect(line).toContain('People (credits of the episode):');
    }
  });

  it('say whose credits the people are, when the episode names none', async () => {
    const host = '<podcast:person>Mara Quill</podcast:person>';
    serveShows({ 7001: rss(host + item('usual')), 7002: rss(item('nobody')) });
    const { blocks, structured } = await ask(podcastGetEpisodes, {
      episodes: ['7001/usual', '7002/nobody'],
    });
    const [usual, nobody] = structured.results;
    expect(usual).toMatchObject({ people: [{ name: 'Mara Quill' }], people_from: 'show' });
    expect(nobody?.people).toEqual([]);
    expect(nobody).not.toHaveProperty('people_from');
    const shown = sections(blocks, 2).map(textOf);
    expect(shown[0]).toContain('People (credits of the show):\nMara Quill');
    expect(shown[1]).toContain('People: none');
  });

  it('say of a bare episode that nothing was given, and give no zero for it', async () => {
    serveShows({
      7028: rss(item('bare', { rest: '<enclosure url="https://a.example/1.mp3" length="0"/>' })),
    });
    const { blocks, structured } = await ask(podcastGetEpisodes, { episodes: ['7028/bare'] });
    expect(structured.results).toEqual([
      {
        audio_url: 'https://a.example/1.mp3',
        episode: '7028/bare',
        feed_id: 7028,
        feed_url: feedUrl(7028),
        found: true,
        has_chapters: false,
        people: [],
        soundbites: [],
        transcript_formats: [],
        transcript_languages: [],
        transcripts: [],
      },
    ]);
    const text = textOf(blocks);
    for (const name of [
      'Show',
      'Published',
      'Duration',
      'Season',
      'Number',
      'Type',
      'Explicit',
      'Episode page',
      'Audio type',
      'Audio size',
      'Location',
      'License',
      'Chapters file',
      'Artwork',
      'Notes',
    ]) {
      expect(text, name).toContain(`${name}: Not given`);
    }
    for (const name of ['Transcripts', 'People', 'Transcript files', 'Soundbites', 'Deferred']) {
      expect(text, name).toContain(`${name}: none`);
    }
  });
});

it('gives notes without their control characters, on both surfaces', async () => {
  const notes = xml('<p>Bees&#27;[31m and&#7;</p><pre>a\tb&#8;\nc</pre>');
  serveShows({ 7001: rss(item('g', { rest: `<description>${notes}</description>` })) });
  const { blocks, structured } = await ask(podcastGetEpisodes, { episodes: ['7001/g'] });
  const shown = 'Bees[31m and\n\n```\na\tb\nc\n```';
  expect(structured.results[0]?.notes).toBe(shown);
  expect(blocks).toContainEqual({ kind: 'code', language: 'text', text: shown });
});

it('takes no contact of an owner or author from a feed', async () => {
  const contact =
    '<itunes:owner><itunes:name>zqname</itunes:name><itunes:email>zqa@mail.example</itunes:email></itunes:owner><podcast:locked owner="zqb@mail.example">yes</podcast:locked><managingEditor>zqc@mail.example (zqname)</managingEditor><webMaster>zqd@mail.example</webMaster>';
  const rest =
    '<author>zqe@mail.example (zqname)</author><dc:creator>zqname</dc:creator><podcast:person href="mailto:zqf@mail.example">Mara Quill</podcast:person>';
  serveShows({
    7001: rss(contact + item('g', { rest }) + item('uncredited')),
    7002: rss(contact + item('g', { rest })).slice(0, -20),
  });
  const { blocks, logged, notice, structured } = await ask(podcastGetEpisodes, {
    episodes: ['7001/g', '7001/uncredited', '7001/gone', '7002/g'],
    include_chapters: true,
  });
  expect(structured.results[0]?.people).toEqual([{ name: 'Mara Quill' }]);
  expect(structured.results[1]?.people).toEqual([]);
  expect(structured.results[3]?.miss).toBe('feed_unavailable');
  expect(JSON.stringify([structured, blocks, notice, logged])).not.toMatch(/zq/);
  const failure = await askInVain(podcastGetEpisodes, { episodes: ['7002/g'] });
  expect(JSON.stringify(failure)).not.toMatch(/zq/);
});

it('publishes whole numbers as plain integers', () => {
  expect(numbersIn(podcastGetEpisodes.output)).toEqual({
    'results.replaced_by': { type: 'integer', minimum: 1 },
    ...plainIntegers('results.feed_id', 'results.audio_bytes'),
    ...plainNumbers(
      'results.chapters.end_s',
      'results.chapters.start_s',
      'results.duration_s',
      'results.number',
      'results.season',
      'results.soundbites.duration_s',
      'results.soundbites.start_s',
    ),
  });
});

describe('paged feeds (rel="next")', () => {
  it('finds an episode on page 2 and stops before page 3', async () => {
    const p2 = `${feedUrl(7001)}?page=2`;
    const p3 = `${feedUrl(7001)}?page=3`;
    const { host } = serveShows({
      7001: rss(
        `<title>Paged</title><podcast:person>Page One Host</podcast:person><atom:link href="${p2}" rel="next"/>${item('ep-1', { day: '2024-04-02', title: 'One' })}`,
      ),
    });
    host.serve(
      p2,
      rss(
        `<atom:link href="${p3}" rel="next"/>${item('ep-2', { day: '2024-03-01', title: 'Two' })}`,
      ),
    );
    host.serve(p3, rss(item('ep-3', { day: '2024-02-01', title: 'Three' })));

    const { notice, structured } = await ask(podcastGetEpisodes, { episodes: ['7001/ep-2'] });
    expect(notice).toBeUndefined();
    expect(host.count).toBe(2);
    expect(host.requests(p3)).toHaveLength(0);
    expect(structured.results[0]).toMatchObject({
      episode: '7001/ep-2',
      found: true,
      people: [{ name: 'Page One Host' }],
      people_from: 'show',
      show_title: 'Paged',
      title: 'Two',
    });
  });

  it('says linked pages were not read on not_listed when a later page fails', async () => {
    const p2 = `${feedUrl(7001)}?page=2`;
    const { host } = serveShows({
      7001: rss(`<atom:link href="${p2}" rel="next"/>${item('ep-1', { day: '2024-04-02' })}`),
    });
    host.serve(p2, { status: 500 });

    const { structured } = await ask(podcastGetEpisodes, { episodes: ['7001/older'] });
    expect(structured.results[0]).toMatchObject({ found: false, miss: 'not_listed' });
    expect(structured.results[0]?.guidance).toMatch(/linked pages were not read/i);
    expect(structured.results[0]?.guidance).toContain('2024-04-02');
    expect(structured.results[0]?.guidance).not.toMatch(/publishers drop old episodes/i);
  });
});
