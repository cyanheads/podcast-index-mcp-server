/**
 * @fileoverview Listing, filtering and searching the episodes of one feed, and looking them up by ID.
 * @module tests/services/feeds/feed-index.episodes.test
 */

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { listEpisodes } from '@/services/feeds/feed-episodes.js';
import { parseQuery } from '@/services/text/query-parser.js';
import { ask, list, present } from '../../helpers/feed-index.js';
import { feedOf, rss } from '../../helpers/feeds.js';
import { expectLinearCost } from '../../helpers/growth.js';

const PSC = '<psc:chapters xmlns:psc="http://podlove.org/simple-chapters">';
const MONDAY = Date.UTC(2024, 2, 4, 10);
const TUESDAY = Date.UTC(2024, 2, 5, 10);
const WEDNESDAY = Date.UTC(2024, 2, 6, 10);

const HIVE_HOUR = rss(`<title>Hive Hour</title><language>en</language>
<podcast:person role="host">Ana Example</podcast:person>
<item><guid>swarm</guid><title>Swarm season</title><pubDate>Wed, 06 Mar 2024 10:00:00 GMT</pubDate>
  <itunes:season>2</itunes:season><description>All about swarms and honey.</description>
  <podcast:transcript url="https://files.example.com/3.vtt" type="text/vtt" language="en-US"/>
  <podcast:transcript url="https://files.example.com/3.srt" type="Application/SRT" language="en_us"/></item>
<item><guid>winter</guid><title>Winter bees</title><pubDate>Tue, 05 Mar 2024 10:00:00 GMT</pubDate>
  <itunes:episodeType>bonus</itunes:episodeType><description>Queens, and pacific pressure.</description>
  <podcast:person>Bo Guest</podcast:person><podcast:person>Example Bo</podcast:person>
  ${PSC}<psc:chapter start="0" title="In"/></psc:chapters></item>
<item><guid>no date</guid><title>Undated honey</title></item>
<item><guid>first</guid><title>First honey</title><pubDate>Mon, 04 Mar 2024 10:00:00 GMT</pubDate>
  <itunes:season>1</itunes:season><itunes:episodeType>full</itunes:episodeType>
  <podcast:chapters url="https://files.example.com/1.json"/></item>`);

const ids = (filter?: Parameters<typeof list>[1], xml = HIVE_HOUR) =>
  list(xml, filter).rows.map(({ id }) => id);

/** Each match of a query, and where it was found. */
const found = (query: string) =>
  list(HIVE_HOUR, { query }).rows.map(({ id, matchedIn }) => [id, matchedIn]);

describe('a list', () => {
  it('locates symbols, joined names, spelling alternatives and inherited credits', () => {
    const xml = rss(`<podcast:person>Jane Ph.D.</podcast:person>
      <item><guid>one</guid><title>C++ Spider-Man</title><description>${'pad '.repeat(90)} ecommerce كتاب</description></item>
      <item><guid>two</guid><title>C#</title><description>Spider-Man</description><podcast:person>Joe</podcast:person></item>`);
    const { rows } = list(xml, { query: 'C++ spiderman phd e-commerce کتاب' });
    expect(rows).toMatchObject([
      { id: 'one', peopleFrom: 'show', excerpt: expect.stringContaining('ecommerce') },
    ]);
    expect(rows[0]?.matchedIn?.toSorted()).toEqual(['notes', 'people', 'title']);
    expect(ids({ query: 'C# -e-commerce' }, xml)).toEqual(['two']);
    expect(ids({ query: '"spiderman"' }, xml)).toEqual([]);
  });
  it('finds Catalan spellings in names and credits, and centers excerpts on the notes hit', () => {
    const xml = rss(`<podcast:person>Col·legi</podcast:person>
      <item><guid>one</guid><title>Intel•ligència</title><description>${'pad '.repeat(100)}El Paral·lel</description></item>
      <item><guid>two</guid><title>El la</title><podcast:person>Collegi</podcast:person></item>`);
    const { rows } = list(xml, { query: 'intelligencia parallel collegi' });
    expect(rows[0]?.matchedIn?.toSorted()).toEqual(['notes', 'people', 'title']);
    expect(rows[0]?.excerpt).toContain('Paral·lel');
    expect(ids({ query: 'col·legi -intelligencia' }, xml)).toEqual(['two']);
    expect(ids({ query: 'ella' }, xml)).toEqual([]);
    expect(ids({ query: 'el·la' }, xml)).toEqual([]);
    expect(ids({ query: '"el la" -el·la' }, xml)).toEqual(['two']);
    const rest = Array.from({ length: 31 }, (_, i) => `-term${i}`).join(' ');
    expect(ids({ query: `"el la" -el·la ${rest}` }, xml)).toEqual(['two']);
  });
  it('has a row for every episode, newest first, and counts the whole feed', () => {
    const { counts, rows, title } = list(HIVE_HOUR);
    expect(rows.map(({ id }) => id)).toEqual(['swarm', 'winter', 'first', 'no date']);
    expect(counts).toEqual({
      episodesInFeed: 4,
      episodesWithChapters: 2,
      episodesWithNumber: 0,
      episodesWithTranscript: 1,
      matches: 4,
      newestMs: WEDNESDAY,
      oldestMs: MONDAY,
      undatedLeftOut: 0,
    });
    expect(title).toBe('Hive Hour');
    expect(rows[0]).toEqual({
      excerpt: 'All about swarms and honey.',
      hasChapters: false,
      id: 'swarm',
      publishedMs: WEDNESDAY,
      season: 2,
      title: 'Swarm season',
      transcriptLanguages: ['en-us'],
      transcriptTypes: ['text/vtt', 'application/srt'],
    });
    // An episode that says next to nothing has a row that says no more.
    expect(rows[3]).toEqual({
      hasChapters: false,
      id: 'no date',
      title: 'Undated honey',
      transcriptLanguages: [],
      transcriptTypes: [],
    });
  });

  it('has the undated last in either order, and keeps the order of the feed among equals', () => {
    const item = (guid: string, day?: number) =>
      `<item><guid>${guid}</guid>${day ? `<pubDate>2024-03-0${day}T10:00:00Z</pubDate>` : ''}</item>`;
    const xml = rss(
      `${item('u1')}${item('b', 2)}${item('old', 1)}${item('a', 2)}${item('u2')}${item('c', 2)}${item('new', 3)}`,
    );
    expect(ids({ order: 'newest' }, xml)).toEqual(['new', 'b', 'a', 'c', 'old', 'u1', 'u2']);
    expect(ids({ order: 'oldest' }, xml)).toEqual(['old', 'b', 'a', 'c', 'new', 'u1', 'u2']);
  });

  it('is cut to the slice asked for, while its counts are of the whole', () => {
    const { counts, rows } = list(HIVE_HOUR, { count: 2, skip: 1 });
    expect(rows.map(({ id }) => id)).toEqual(['winter', 'first']);
    expect(counts.matches).toBe(4);
    expect(ids({ count: 1, skip: 3 })).toEqual(['no date']);
    expect(ids({ skip: 4 })).toEqual([]);
  });

  it('of a feed without episodes has none, and no oldest date', () => {
    expect(list(rss('<title>Empty</title>'))).toEqual({
      counts: {
        episodesInFeed: 0,
        episodesWithChapters: 0,
        episodesWithNumber: 0,
        episodesWithTranscript: 0,
        matches: 0,
        undatedLeftOut: 0,
      },
      rows: [],
      title: 'Empty',
    });
  });
});

describe('a filter', () => {
  it('by date includes both ends', () => {
    expect(ids({ sinceMs: TUESDAY, untilMs: TUESDAY })).toEqual(['winter']);
    expect(ids({ sinceMs: TUESDAY + 1 })).toEqual(['swarm']);
    expect(ids({ untilMs: TUESDAY - 1 })).toEqual(['first']);
    expect(ids({ sinceMs: MONDAY, untilMs: WEDNESDAY })).toEqual(['swarm', 'winter', 'first']);
  });

  it('by date counts the undated it leaves out, if they pass every other filter', () => {
    const leftOut = (filter: Parameters<typeof list>[1]) =>
      list(HIVE_HOUR, filter).counts.undatedLeftOut;
    expect(leftOut({ sinceMs: MONDAY })).toBe(1);
    expect(leftOut({ untilMs: MONDAY })).toBe(1);
    expect(leftOut({ sinceMs: MONDAY, query: 'honey' })).toBe(1);
    expect(leftOut({ sinceMs: MONDAY, query: 'swarms' })).toBe(0);
    expect(leftOut({ sinceMs: MONDAY, season: 1 })).toBe(0);
    expect(leftOut({ query: 'honey' })).toBe(0);
  });

  const numbered = rss(`<item><guid>a</guid><itunes:episode>0</itunes:episode></item>
    <item><guid>b</guid><podcast:episode>315.5</podcast:episode><itunes:season>1</itunes:season></item>
    <item><guid>c</guid><podcast:episode>315.5</podcast:episode><itunes:season>2</itunes:season></item>
    <item><guid>d</guid><title>Episode 315.5</title></item>`);

  it('keeps declared numbers separate from searchable text', () => {
    expect(list(numbered).rows.map((row) => row.number)).toEqual([0, 315.5, 315.5, undefined]);
    expect(ids({ query: '315.5' }, numbered)).toEqual(['d']);
  });

  it('matches every declaration until another filter narrows the list', () => {
    expect(ids({ number: 0 }, numbered)).toEqual(['a']);
    expect(ids({ number: 315.5 }, numbered)).toEqual(['b', 'c']);
    expect(ids({ number: 315.5, season: 2 }, numbered)).toEqual(['c']);
    expect(ids({ number: 315.5, query: '315.5' }, numbered)).toEqual([]);
  });

  it('by season takes only episodes that give it', () => {
    expect(ids({ season: 1 })).toEqual(['first']);
    expect(ids({ season: 3 })).toEqual([]);
  });

  it('by type takes an episode that declares none for a full one', () => {
    expect(ids({ type: 'full' })).toEqual(['swarm', 'first', 'no date']);
    expect(ids({ type: 'bonus' })).toEqual(['winter']);
    expect(ids({ type: 'trailer' })).toEqual([]);
  });

  it('by transcript takes those with one, or those without', () => {
    expect(ids({ hasTranscript: true })).toEqual(['swarm']);
    expect(ids({ hasTranscript: false })).toEqual(['winter', 'first', 'no date']);
  });

  it('holds together with the others', () => {
    expect(ids({ hasTranscript: false, query: 'honey', season: 1, type: 'full' })).toEqual([
      'first',
    ]);
    expect(ids({ hasTranscript: true, query: 'honey', season: 1 })).toEqual([]);
  });
});

describe('a query', () => {
  it('finds words in the title, the people and the notes, and says in which', () => {
    expect(found('honey')).toEqual([
      ['swarm', ['notes']],
      ['first', ['title']],
      ['no date', ['title']],
    ]);
    expect(found('"bo guest"')).toEqual([['winter', ['people']]]);
    expect(found('swarm OR swarms')).toEqual([['swarm', ['title', 'notes']]]);
  });

  it('may have its words in different fields', () => {
    expect(found('pressure guest winter')).toEqual([['winter', ['title', 'people', 'notes']]]);
    expect(found('pressure guest summer')).toEqual([]);
  });

  it('takes the show’s credits for an episode that has none of its own', () => {
    expect(found('ana')).toEqual([
      ['swarm', ['people']],
      ['first', ['people']],
      ['no date', ['people']],
    ]);
  });

  it('counts the show’s credits in every part of it, for those episodes alone', () => {
    expect(found('ana honey')).toEqual([
      ['swarm', ['people', 'notes']],
      ['first', ['title', 'people']],
      ['no date', ['title', 'people']],
    ]);
    expect(found('swarms OR ana undated')).toEqual([['no date', ['title', 'people']]]);
    expect(found('honey -ana')).toEqual([]);
    expect(found('-ana')).toEqual([['winter', undefined]]);

    const xml = rss(
      `<podcast:person>Ana Example</podcast:person><podcast:person>Cy O’Brell</podcast:person>
<item><guid>a</guid><title>Bees</title></item>`,
    );
    const where = (query: string) => list(xml, { query }).rows.map(({ matchedIn }) => matchedIn);
    expect(where('"example cy"')).toEqual([]);
    expect(where('"cy obrell" "ana example" bees')).toEqual([['title', 'people']]);
    expect(where('"cy obrell" "ana example" wasps')).toEqual([]);
  });

  it('finds no phrase that runs from one field or one name into the next', () => {
    expect(found('"guest example"')).toEqual([]);
    expect(found('"bees queens"')).toEqual([]);
    expect(found('"example bo"')).toEqual([['winter', ['people']]]);
  });

  it('of exclusions alone finds the rest, and says nothing of where', () => {
    const { rows } = list(HIVE_HOUR, { query: '-honey' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ excerpt: 'Queens, and pacific pressure.', id: 'winter' });
    expect(rows[0]).not.toHaveProperty('matchedIn');
  });

  it('finds a title or a name whose apostrophe was left out, and notes only as written', () => {
    const xml = rss(`<item><guid>title</guid><title>It’s Been a Day</title></item>
<item><guid>name</guid><title>An interview</title><podcast:person>Dana O'Brell</podcast:person></item>
<item><guid>notes</guid><title>The rest</title><description>It's been a day, says O'Brell.</description></item>`);
    const where = (query: string) =>
      list(xml, { query }).rows.map(({ id, matchedIn }) => [id, matchedIn]);
    expect(where('its been a day')).toEqual([['title', ['title']]]);
    expect(where('"ITS been a day"')).toEqual([['title', ['title']]]);
    expect(where('obrell interview')).toEqual([['name', ['title', 'people']]]);
    expect(where("it's been a day")).toEqual([
      ['title', ['title']],
      ['notes', ['notes']],
    ]);
    expect(where('day OR interview OR rest -obrell').map(([id]) => id)).toEqual(['title', 'notes']);
  });

  it('finds a title or a name with & by "and", and the reverse, and notes only as written', () => {
    const xml = rss(`<item><guid>amp</guid><title>LIVE Q&amp;A</title></item>
<item><guid>word</guid><title>Salt and Smoke</title></item>
<item><guid>name</guid><title>Talk</title><podcast:person>Bo &amp; Ana's Studio</podcast:person></item>
<item><guid>notes</guid><title>The rest</title><description>A live Q&amp;A on salt &amp; smoke.</description></item>`);
    const where = (query: string) =>
      list(xml, { query }).rows.map(({ id, matchedIn }) => [id, matchedIn]);
    expect(where('"live q and a"')).toEqual([['amp', ['title']]]);
    expect(where('"live q&a"')).toEqual([
      ['amp', ['title']],
      ['notes', ['notes']],
    ]);
    expect(where('"salt & smoke"')).toEqual([
      ['word', ['title']],
      ['notes', ['notes']],
    ]);
    expect(where('"salt and smoke"')).toEqual([['word', ['title']]]);
    expect(where('"bo and anas studio"')).toEqual([['name', ['people']]]);
    // Two spellings of one name are two fields, so no phrase runs from one into the next.
    expect(where('"a live"')).toEqual([['notes', ['notes']]]);
    expect(where('live OR salt OR talk -and').map(([id]) => id)).toEqual(['notes']);
  });

  it('takes the show’s credits in every spelling too', () => {
    const xml = rss(`<podcast:person>Bo &amp; Ana</podcast:person>
<item><guid>a</guid><title>Bees</title></item>`);
    expect(ids({ query: '"bo and ana" bees' }, xml)).toEqual(['a']);
    expect(ids({ query: 'bees -and' }, xml)).toEqual([]);
  });

  it('finds a letter that no accent makes by the one typed for it, and the reverse', () => {
    const xml =
      rss(`<item><guid>pl</guid><title>Działalność</title><description>Zarabiać na życie.</description></item>
<item><guid>de</guid><title>Die STRASSE</title><description>Weiße Bienen und die Straße.</description></item>
<item><guid>person</guid><title>Talk</title><podcast:person>Søren Bjørnsson</podcast:person></item>`);
    const where = (query: string) =>
      list(xml, { query }).rows.map(({ id, matchedIn }) => [id, matchedIn]);
    for (const query of ['działalność', 'dzialalnosc', 'DZIAŁALNOŚĆ']) {
      expect(where(query), query).toEqual([['pl', ['title']]]);
    }
    for (const query of ['straße', 'strasse']) {
      expect(where(query), query).toEqual([['de', ['title', 'notes']]]);
    }
    expect(where('"soren bjornsson"')).toEqual([['person', ['people']]]);
  });

  it('reads localized & using feed language or catalog showLanguage fallback, with notes literal', () => {
    const germanFeed = rss(`<language>de-DE</language>
<podcast:person>Hans &amp; Gretel</podcast:person>
<item><guid>ep</guid><title>Retrogames &amp; Technik</title><description>Film &amp; Spiel.</description></item>
<item><guid>guest</guid><title>Folge 2</title><podcast:person>Max &amp; Moritz</podcast:person></item>`);
    const whereDe = (query: string) =>
      list(germanFeed, { query }).rows.map(({ id, matchedIn }) => [id, matchedIn]);
    expect(whereDe('"retrogames und technik"')).toEqual([['ep', ['title']]]);
    expect(whereDe('"retrogames and technik"')).toEqual([['ep', ['title']]]);
    expect(whereDe('"hans und gretel"')).toEqual([['ep', ['people']]]);
    expect(whereDe('"max und moritz"')).toEqual([['guest', ['people']]]);
    // Notes match as written: & in notes does not expand to und.
    expect(whereDe('"film und spiel"')).toEqual([]);
    expect(whereDe('retrogames -und')).toEqual([]);

    // Feed declares no <language>: falls back to catalog showLanguage via ListQuestion.
    const noLangFeed = rss(`<podcast:person>Ana &amp; Luis</podcast:person>
<item><guid>es</guid><title>Café &amp; Té</title></item>`);
    expect(
      list(noLangFeed, { query: '"cafe y te"', showLanguage: 'es-mx' }).rows.map(
        ({ id, matchedIn }) => [id, matchedIn],
      ),
    ).toEqual([['es', ['title']]]);
    expect(
      list(noLangFeed, { query: '"cafe e te"', showLanguage: 'es-mx' }).rows.map(
        ({ id, matchedIn }) => [id, matchedIn],
      ),
    ).toEqual([['es', ['title']]]);
    expect(
      list(noLangFeed, { query: '"ana y luis"', showLanguage: 'es-mx' }).rows.map(
        ({ id, matchedIn }) => [id, matchedIn],
      ),
    ).toEqual([['es', ['people']]]);
    expect(list(noLangFeed, { query: '"cafe y te"' }).rows).toEqual([]);

    // Feed language name (unnormalized) is normalized too.
    const namedLangFeed = rss(`<language>German</language>
<item><guid>named</guid><title>Retrogames &amp; Technik</title></item>`);
    expect(
      list(namedLangFeed, { query: '"retrogames und technik"' }).rows.map(({ id }) => id),
    ).toEqual(['named']);
  });

  it('folds Greek accents and Russian yo, and expands % in titles and credits while keeping notes literal', () => {
    const xml =
      rss(`<item><guid>gr</guid><title>Ελλάδα και Μαΐου</title><description>Ιστορία για τῇ ᾼ ῥυθμός.</description></item>
<item><guid>ru</guid><title>Чёрный кофе</title><description>Свежий мёд и йод.</description></item>
<item><guid>pct</guid><title>99% Invisible</title><podcast:person>100 % Studio</podcast:person><description>50% off today.</description></item>`);
    const where = (query: string) =>
      list(xml, { query }).rows.map(({ id, matchedIn }) => [id, matchedIn]);
    expect(where('ΕΛΛΑΔΑ μαιου')).toEqual([['gr', ['title']]]);
    expect(where('τη α ρυθμος')).toEqual([['gr', ['notes']]]);
    expect(where('Черный мед')).toEqual([['ru', ['title', 'notes']]]);
    expect(where('иод')).toEqual([]);
    expect(where('"99 percent invisible"')).toEqual([['pct', ['title']]]);
    expect(where('"99 per cent invisible"')).toEqual([['pct', ['title']]]);
    expect(where('"100 percent studio"')).toEqual([['pct', ['people']]]);
    expect(where('"50 percent off"')).toEqual([]);
    expect(where('invisible -percent')).toEqual([]);
  });

  it('reads capital NOT as a word when an episode title contains NOT before the negated word', () => {
    const xml =
      rss(`<item><guid>lazy</guid><title>Moment 177: You're NOT Lazy! This Is The REAL Reason You Procrastinate: The Performance Doctor</title></item>
<item><guid>other</guid><title>You're Ready for Today</title></item>
<item><guid>lower</guid><title>Why you are not lazy at all</title></item>`);
    const full = list(xml, {
      query:
        "Moment 177: You're NOT Lazy! This Is The REAL Reason You Procrastinate: The Performance Doctor",
    });
    expect(full.hasNotTitle).toBe(true);
    expect(full.rows.map(({ id }) => id)).toEqual(['lazy']);

    const short = list(xml, { query: "You're NOT Lazy" });
    expect(short.hasNotTitle).toBe(true);
    expect(short.rows.map(({ id }) => id)).toEqual(['lazy']);

    // Lowercase "not" does not trigger the override, and explicit ASCII minus still excludes.
    const explicit = list(xml, { query: "You're NOT -Lazy" });
    expect(explicit.hasNotTitle).toBeUndefined();
    expect(explicit.rows.map(({ id }) => id)).toEqual(['other']);

    const genuine = list(xml, { query: "You're NOT Ready" });
    expect(genuine.hasNotTitle).toBeUndefined();
    expect(genuine.rows.map(({ id }) => id)).toEqual(['lazy']);

    const lowerOnly = rss(
      '<item><guid>a</guid><title>You are not lazy</title></item><item><guid>b</guid><title>You are ready</title></item>',
    );
    const lowerRes = list(lowerOnly, { query: 'you NOT lazy' });
    expect(lowerRes.hasNotTitle).toBeUndefined();
    expect(lowerRes.rows.map(({ id }) => id)).toEqual(['b']);
  });
});

describe('episodes looked up by ID', () => {
  it('come in the order asked for, a missing one as nothing and a repeated one twice', () => {
    const answer = ask(HIVE_HOUR, {
      ids: ['winter', 'gone', 'first', 'winter'],
      operation: 'episodes',
    });
    expect(answer.episodes.map((episode) => episode?.id)).toEqual([
      'winter',
      undefined,
      'first',
      'winter',
    ]);
    expect(answer).toMatchObject({
      episodesInFeed: 4,
      language: 'en',
      oldestMs: MONDAY,
      title: 'Hive Hour',
    });
  });

  it('say whose their credits are, and carry the chapters of the feed itself', () => {
    const { episodes } = ask(HIVE_HOUR, { ids: ['winter', 'first'], operation: 'episodes' });
    expect(episodes[0]).toMatchObject({
      hasChapters: true,
      inlineChapters: [{ startS: 0, title: 'In' }],
      people: [{ name: 'Bo Guest' }, { name: 'Example Bo' }],
      peopleFrom: 'episode',
    });
    expect(episodes[1]).toMatchObject({
      chaptersUrl: 'https://files.example.com/1.json',
      hasChapters: true,
      people: [{ name: 'Ana Example', role: 'host' }],
      peopleFrom: 'show',
    });
    expect(episodes[1]).not.toHaveProperty('inlineChapters');
  });

  it('say of nobody that they are credited when nobody is', () => {
    const { episodes } = ask(rss('<item><guid>a</guid></item>'), {
      ids: ['a'],
      operation: 'episodes',
    });
    expect(episodes).toEqual([
      {
        hasChapters: false,
        id: 'a',
        people: [],
        soundbites: [],
        transcriptLanguages: [],
        transcriptTypes: [],
        transcripts: [],
      },
    ]);
  });

  it('are found by an ID exactly as written, one that every object has included', () => {
    const xml = rss(
      '<item><guid>a&amp;amp;b</guid></item><item><guid>__proto__</guid></item><item><guid>constructor</guid></item>',
    );
    const { episodes } = ask(xml, {
      ids: ['a&amp;b', 'a&b', 'A&amp;B', '__proto__', 'constructor', 'toString'],
      operation: 'episodes',
    });
    expect(episodes.map((episode) => episode?.id)).toEqual([
      'a&amp;b',
      undefined,
      undefined,
      '__proto__',
      'constructor',
      undefined,
    ]);
  });

  it('finds episodes by MD5 of their GUID and uses fallbackId only when MD5 misses', () => {
    const md5Of = (guid: string) => createHash('md5').update(guid).digest('hex');
    const xml = rss(
      '<item><guid>560776fc-e337-11ef-93dc-638793d73d19</guid><title>By MD5</title></item>' +
        `<item><guid>${'kG4'.repeat(8)}</guid><title>Fallback GUID</title></item>`,
    );
    const { episodes } = ask(xml, {
      ids: [
        { md5: md5Of('560776fc-e337-11ef-93dc-638793d73d19') },
        { md5: md5Of('missing-guid') },
        // MD5 misses, fallbackId matches
        { md5: 'a0c0'.repeat(8), fallbackId: 'kG4'.repeat(8) },
        // MD5 matches first episode even though fallbackId points at second episode
        { md5: md5Of('560776fc-e337-11ef-93dc-638793d73d19'), fallbackId: 'kG4'.repeat(8) },
      ],
      operation: 'episodes',
    });
    expect(episodes.map((episode) => episode?.title)).toEqual([
      'By MD5',
      undefined,
      'Fallback GUID',
      'By MD5',
    ]);
  });
});

describe('the details of a show', () => {
  it('are what its feed says, and nothing it leaves out', () => {
    expect(ask(HIVE_HOUR, { operation: 'details' })).toEqual({
      episodesInFeed: 4,
      funding: [],
      newestMs: WEDNESDAY,
      people: [{ name: 'Ana Example', role: 'host' }],
      trailers: [],
    });
    const channel = `<podcast:medium>music</podcast:medium>
      <podcast:funding url="https://example.com/give">Give</podcast:funding>
      <podcast:license url="https://example.com/by">cc-by</podcast:license>
      <podcast:location geo="geo:1,2">Here</podcast:location>
      <podcast:trailer pubdate="2024-03-04T10:00:00Z" url="https://example.com/t.mp3">Soon</podcast:trailer>`;
    expect(ask(rss(channel), { operation: 'details' })).toEqual({
      episodesInFeed: 0,
      funding: [{ text: 'Give', url: 'https://example.com/give' }],
      license: { text: 'cc-by', url: 'https://example.com/by' },
      location: { geo: 'geo:1,2', name: 'Here' },
      medium: 'music',
      people: [],
      trailers: [{ publishedMs: MONDAY, title: 'Soon', url: 'https://example.com/t.mp3' }],
    });
  });

  it('sets hasMorePages when page 1 links rel="next", and omits it otherwise', () => {
    const paged = rss(
      '<atom:link rel="next" href="https://example.com/feed?page=2"/><item><guid>a</guid></item>',
    );
    expect(ask(paged, { operation: 'details' })).toMatchObject({
      episodesInFeed: 1,
      hasMorePages: true,
    });
    expect(ask(HIVE_HOUR, { operation: 'details' })).not.toHaveProperty('hasMorePages');
  });
});

describe('the newest date in the details of a show', () => {
  const newestOf = (items: string) => ask(rss(items), { operation: 'details' }).newestMs;
  const monday = '<item><guid>m</guid><pubDate>Mon, 04 Mar 2024 10:00:00 GMT</pubDate></item>';
  const wednesday = '<item><guid>w</guid><pubDate>Wed, 06 Mar 2024 10:00:00 GMT</pubDate></item>';
  const undated = '<item><guid>u</guid><title>Undated</title></item>';

  it('is that of the newest episode, wherever the feed lists it', () => {
    for (const items of [
      wednesday + monday,
      monday + wednesday,
      undated + monday + wednesday + undated,
    ]) {
      expect(newestOf(items), items).toBe(WEDNESDAY);
    }
  });

  it('is not there when no episode has one', () => {
    for (const items of [
      '',
      undated,
      `${undated}<item><guid>x</guid><pubDate>soon</pubDate></item>`,
    ]) {
      expect(ask(rss(items), { operation: 'details' }), items).not.toHaveProperty('newestMs');
    }
  });
});

describe('a search of a feed with many credits', () => {
  /** A show with this many credits, and as many episodes that have none of their own. */
  const credited = (size: number) =>
    feedOf(
      rss(
        '<podcast:person>Ana</podcast:person>'.repeat(size) +
          Array.from(
            { length: size },
            (_, i) => `<item><guid>${i}</guid><title>Bees</title></item>`,
          ).join(''),
      ),
    );

  it.each([
    ['finds nothing', 'wasps'],
    ['finds every episode by its title', 'bees'],
  ])('costs in proportion to the feed when it %s', (_what, words) => {
    const query = parseQuery(words);
    const everything = { count: 10_000, order: 'newest', query, skip: 0 } as const;
    expectLinearCost(credited, (feed) => listEpisodes(feed, everything, present), 50);
  });
});
