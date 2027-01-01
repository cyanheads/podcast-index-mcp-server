/**
 * @fileoverview Feeds from text to episodes: what is read, what is recovered from a malformed
 * feed, what is refused, and that no contact detail gets through.
 * @module tests/services/feeds/feed-parser.test
 */

import { describe, expect, it } from 'vitest';
import { parseFeed } from '@/services/feeds/feed-parser.js';
import { feedOf, NAMESPACES, onlyEpisode, rss } from '../../helpers/feeds.js';
import { expectLinearCost } from '../../helpers/growth.js';

/** An episode with these elements besides its GUID, which is `a`. */
const episode = (inner: string, channel = '', namespaces = NAMESPACES) =>
  onlyEpisode(rss(`${channel}<item><guid>a</guid>${inner}</item>`, namespaces));
/** An episode with exactly these elements. */
const bareEpisode = (inner: string) => onlyEpisode(rss(`<item>${inner}</item>`));
const channel = (inner: string) => feedOf(rss(inner));
const idsOf = (...guids: string[]) =>
  channel(guids.map((guid) => `<item><guid>${guid}</guid></item>`).join('')).episodes.map(
    ({ id }) => id,
  );
const titlesOf = (xml: string) => feedOf(xml).episodes.map(({ id, title }) => [id, title]);

const atom = (inner: string) =>
  onlyEpisode(
    `<feed xmlns="http://www.w3.org/2005/Atom"><title>Hive Hour</title><entry><id>1</id>${inner}</entry></feed>`,
  );

/** Everything the parser reads, in one well-formed feed. */
const FULL_FEED = rss(`
  <title>Hive Hour</title>
  <language>en-GB</language>
  <itunes:author>Ada Quill</itunes:author>
  <podcast:medium>podcast</podcast:medium>
  <podcast:license url="https://example.com/license">cc-by-4.0</podcast:license>
  <podcast:location geo="geo:51.5,-0.12" osm="R113314">Lower Combe</podcast:location>
  <podcast:person role="Host" href="https://example.com/ada">Ada Quill</podcast:person>
  <podcast:person>Bo Thistle</podcast:person>
  <podcast:funding url="https://example.com/support">Keep the smoker lit</podcast:funding>
  <podcast:trailer pubdate="Mon, 01 Jan 2024 08:00:00 GMT" url="https://example.com/trailer.mp3" type="audio/mpeg">Season one</podcast:trailer>
  <item>
    <title>Queens &amp; drones</title>
    <guid isPermaLink="false">hive-2</guid>
    <link>https://example.com/2</link>
    <pubDate>Tue, 05 Mar 2024 10:00:00 +0100</pubDate>
    <description>Short.</description>
    <content:encoded><![CDATA[<p>All about <b>queens</b>.</p>]]></content:encoded>
    <enclosure url="https://example.com/2.mp3?a=1&amp;b=2" type="audio/mpeg" length="12345678"/>
    <itunes:duration>01:02:03</itunes:duration>
    <itunes:season>2</itunes:season>
    <itunes:episode>7</itunes:episode>
    <itunes:episodeType>full</itunes:episodeType>
    <itunes:explicit>false</itunes:explicit>
    <itunes:image href="https://example.com/2.jpg"/>
    <podcast:person role="guest" group="cast">Cy Marrow</podcast:person>
    <podcast:transcript url="https://example.com/2.vtt" type="text/vtt" language="en"/>
    <podcast:transcript url="https://example.com/2.html" type="text/html"/>
    <podcast:chapters url="https://example.com/2.json" type="application/json+chapters"/>
    <podcast:soundbite startTime="73.0" duration="60.5">Why queens pipe</podcast:soundbite>
    <podcast:location geo="geo:48.8,2.35">Rue des Abeilles</podcast:location>
    <podcast:license>cc-by-sa-4.0</podcast:license>
  </item>
  <item><guid>hive-1</guid><title>Pilot</title></item>`);

describe('a complete feed', () => {
  it('is read in full', () => {
    expect(parseFeed(FULL_FEED)).toMatchObject({
      ok: true,
      feed: {
        title: 'Hive Hour',
        language: 'en-GB',
        medium: 'podcast',
        license: { text: 'cc-by-4.0', url: 'https://example.com/license' },
        location: { name: 'Lower Combe', geo: 'geo:51.5,-0.12', osm: 'R113314' },
        people: [
          { name: 'Ada Quill', role: 'host', link: 'https://example.com/ada' },
          { name: 'Bo Thistle' },
        ],
        funding: [{ url: 'https://example.com/support', text: 'Keep the smoker lit' }],
        trailers: [
          {
            url: 'https://example.com/trailer.mp3',
            title: 'Season one',
            publishedMs: Date.UTC(2024, 0, 1, 8),
          },
        ],
        episodes: [
          {
            id: 'hive-2',
            title: 'Queens & drones',
            pageUrl: 'https://example.com/2',
            publishedMs: Date.UTC(2024, 2, 5, 9),
            notes: 'All about **queens**.',
            audio: {
              url: 'https://example.com/2.mp3?a=1&b=2',
              type: 'audio/mpeg',
              sizeBytes: 12_345_678,
            },
            durationS: 3_723,
            season: 2,
            number: 7,
            type: 'full',
            explicit: false,
            imageUrl: 'https://example.com/2.jpg',
            people: [{ name: 'Cy Marrow', role: 'guest' }],
            transcripts: [
              { url: 'https://example.com/2.vtt', type: 'text/vtt', language: 'en' },
              { url: 'https://example.com/2.html', type: 'text/html' },
            ],
            chaptersUrl: 'https://example.com/2.json',
            soundbites: [{ startS: 73, durationS: 60.5, title: 'Why queens pipe' }],
            location: { name: 'Rue des Abeilles', geo: 'geo:48.8,2.35' },
            license: { text: 'cc-by-sa-4.0' },
          },
          { id: 'hive-1', title: 'Pilot', people: [], soundbites: [], transcripts: [] },
        ],
      },
    });
  });

  it('is plain data that can cross a thread', () => {
    const result = parseFeed(FULL_FEED);
    expect(structuredClone(result)).toEqual(result);
  });

  it('leaves absent what the feed leaves out', () => {
    expect(feedOf('<rss><channel><item><guid>a</guid></item></channel></rss>')).toMatchObject({
      funding: [],
      people: [],
      trailers: [],
    });
    const { title, language, medium, license, location } = channel('');
    expect([title, language, medium, license, location]).toEqual(Array(5).fill(undefined));
  });
});

describe('a cut-off feed', () => {
  it('is truncated wherever it was cut inside its root, and never read in part', () => {
    const start = FULL_FEED.indexOf('<rss') + 4;
    const end = FULL_FEED.length;
    const reasons = new Set<string>();
    // Before the root's own tag is complete there is no feed to have been cut.
    const opened = FULL_FEED.indexOf('<channel>');
    for (let length = start; length < end; length++) {
      const result = parseFeed(FULL_FEED.slice(0, length));
      if (result.ok) throw new Error(`Read as complete when cut at ${length} of ${end}.`);
      if (length >= opened) reasons.add(result.reason);
    }
    expect([...reasons]).toEqual(['truncated']);
    expect(parseFeed(FULL_FEED).ok).toBe(true);
  });

  it.each([
    '<rss><channel><item>',
    '<rss><channel></channel>',
    '<rss><channel></channel></rs',
    '<rss><channel><title>x</channel></title>',
    '<feed><entry><id>1</id></entry>',
    '<rss><channel><![CDATA[ </channel></rss>',
    '<rss><channel><!-- </channel></rss>',
  ])('is truncated in the form %s', (xml) => {
    expect(parseFeed(xml)).toEqual({ ok: false, reason: 'truncated' });
  });
});

describe('what is not a feed', () => {
  it.each([
    ['nothing', ''],
    ['text', 'Not found'],
    ['JSON', '{"items":[]}'],
    ['a web page', '<!DOCTYPE html><html><body><rss><channel></channel></rss></body></html>'],
    ['OPML', '<opml version="2.0"><body/></opml>'],
    ['another namespace’s feed', '<x:rss xmlns:x="urn:x"><channel/></x:rss>'],
    ['only a declaration', '<?xml version="1.0"?>'],
  ])('includes %s', (_name, body) => {
    expect(parseFeed(body)).toEqual({ ok: false, reason: 'not_a_feed' });
  });

  it('includes elements nested past 256 levels, but not at 256', () => {
    const nested = (levels: number) =>
      `<rss>${'<a>'.repeat(levels - 1)}${'</a>'.repeat(levels - 1)}</rss>`;
    expect(parseFeed(nested(256)).ok).toBe(true);
    expect(parseFeed(nested(257))).toEqual({ ok: false, reason: 'not_a_feed' });
  });
});

describe('the document around the feed', () => {
  it.each([
    [
      'leading whitespace and comments',
      '\n <!-- x --> <rss><channel><item><guid>a</guid></item></channel></rss>',
    ],
    [
      'anything after the root',
      '<rss><channel><item><guid>a</guid></item></channel></rss><script>x</script><rss><channel>',
    ],
    ['upper case', '<RSS><CHANNEL><ITEM><GUID>a</GUID></ITEM></CHANNEL></RSS>'],
    ['a stray end tag', '<rss><channel></b><item></i><guid>a</guid></item></channel></rss>'],
  ])('may have %s', (_name, xml) => {
    expect(feedOf(xml).episodes.map(({ id }) => id)).toEqual(['a']);
  });

  it('may be empty of episodes', () => {
    expect(feedOf('<rss/>').episodes).toEqual([]);
    expect(channel('<title>Hive Hour</title><item/><item>  </item>').episodes).toEqual([]);
  });

  it('never has its own entities expanded', () => {
    const xml =
      '<!DOCTYPE rss [<!ENTITY a "boom"><!ENTITY b "&a;&a;"><!ENTITY c SYSTEM "file:///etc/hosts">]><rss><channel><item><guid>&b;</guid><title>&c; &a;</title></item></channel></rss>';
    expect(titlesOf(xml)).toEqual([['&b;', '&c; &a;']]);
  });
});

describe('namespaces', () => {
  it('are told apart by address, whatever the prefix', () => {
    expect(
      episode(
        '<i:season>3</i:season><p:person role="Host">Ada</p:person>',
        '',
        'xmlns:i="https://www.itunes.com/DTDs/PodCast-1.0.dtd/" xmlns:p="http://podcastindex.org/namespace/1.0/"',
      ),
    ).toMatchObject({ season: 3, people: [{ name: 'Ada', role: 'host' }] });
  });

  it('include the documentation page some feeds declare', () => {
    const address = 'https://github.com/Podcastindex-org/podcast-namespace/blob/main/docs/1.0.md';
    expect(
      episode('<podcast:person>Ada</podcast:person>', '', `xmlns:podcast="${address}"`).people,
    ).toEqual([{ name: 'Ada' }]);
  });

  it('are taken from the usual prefix when undeclared', () => {
    expect(episode('<itunes:season>3</itunes:season>', '', '').season).toBe(3);
  });

  it('that are unknown hide their elements', () => {
    expect(episode('<x:season xmlns:x="urn:x">3</x:season>').season).toBeUndefined();
    expect(episode('<x:title xmlns:x="urn:x">Not this</x:title>').title).toBeUndefined();
  });

  it('hold only inside the element that declares them', () => {
    // `duration` means nothing in the podcast namespace, so a declaration left behind would hide it.
    expect(
      episode(
        '<z xmlns:itunes="https://podcastindex.org/namespace/1.0"><b/></z><itunes:duration>5</itunes:duration>',
      ).durationS,
    ).toBe(5);
    expect(
      episode(
        '<itunes:person xmlns:itunes="https://podcastindex.org/namespace/1.0">Ada</itunes:person><itunes:duration>5</itunes:duration>',
      ),
    ).toMatchObject({ durationS: 5, people: [{ name: 'Ada' }] });
  });

  it('can be the default on one element', () => {
    expect(
      episode('<season xmlns="http://www.itunes.com/dtds/podcast-1.0.dtd">4</season>').season,
    ).toBe(4);
  });
});

describe('RSS 1.0 and Atom', () => {
  it('reads RSS 1.0, whose items stand beside the channel', () => {
    const xml =
      '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>Hive Hour</title><items><rdf:Seq><rdf:li resource="1"/></rdf:Seq></items></channel><item><title>One</title><link>https://example.com/1</link><dc:date>2024-03-05T10:00:00Z</dc:date></item><item><title>Two</title><link>https://example.com/2</link></item></rdf:RDF>';
    const feed = feedOf(xml);
    expect(feed.title).toBe('Hive Hour');
    expect(feed.episodes).toMatchObject([
      { id: 'https://example.com/1', title: 'One', publishedMs: Date.UTC(2024, 2, 5, 10) },
      { id: 'https://example.com/2', title: 'Two' },
    ]);
  });

  it('reads the links of an Atom entry by their purpose', () => {
    expect(
      atom(
        '<link rel="self" href="https://example.com/self"/><link href="https://example.com/1"/><link rel="Enclosure" type="audio/mpeg" length="5" href="https://example.com/1.mp3"/>',
      ),
    ).toMatchObject({
      pageUrl: 'https://example.com/1',
      audio: { url: 'https://example.com/1.mp3', type: 'audio/mpeg', sizeBytes: 5 },
    });
    expect(
      atom('<link rel="alternate" type="text/html" href="https://example.com/1"/>').pageUrl,
    ).toBe('https://example.com/1');
  });

  it('dates an Atom entry by when it was published, else when it was updated', () => {
    const updated = '<updated>2024-03-06T00:00:00Z</updated>';
    expect(atom(updated).publishedMs).toBe(Date.UTC(2024, 2, 6));
    expect(atom(`${updated}<published>2024-03-05T00:00:00Z</published>`).publishedMs).toBe(
      Date.UTC(2024, 2, 5),
    );
  });

  it('reads Atom under a prefix, and its language', () => {
    const feed = feedOf(
      '<a:feed xmlns:a="http://www.w3.org/2005/Atom" xml:lang="de"><a:title>Imkerei</a:title><a:entry><a:id>1</a:id><a:title>Eins</a:title></a:entry></a:feed>',
    );
    expect(feed).toMatchObject({
      language: 'de',
      title: 'Imkerei',
      episodes: [{ id: '1', title: 'Eins' }],
    });
  });

  it('does not take an Atom link inside RSS for the page', () => {
    expect(
      episode(
        '<atom:link href="https://example.com/self" rel="self"/><link>https://example.com/1</link>',
      ).pageUrl,
    ).toBe('https://example.com/1');
  });
});

describe('what belongs to an episode', () => {
  it('is only its direct children', () => {
    const nested = episode(
      '<image><title>Not this</title><link>https://example.com/not</link></image><podcast:value><podcast:person>Not them</podcast:person></podcast:value>',
      '<image><title>Nor this</title></image>',
    );
    expect(nested).toMatchObject({ id: 'a', people: [] });
    expect([nested.title, nested.pageUrl]).toEqual([undefined, undefined]);
  });

  it('never comes from a live item', () => {
    const feed = channel(
      '<podcast:liveItem status="live"><title>Live</title><guid>live</guid><item><guid>x</guid></item></podcast:liveItem><item><guid>a</guid></item>',
    );
    expect(feed.episodes.map(({ id }) => id)).toEqual(['a']);
    expect(feed.title).toBeUndefined();
  });

  it('is not the channel’s', () => {
    const feed = channel(
      '<title>Hive Hour</title><podcast:person>Ada</podcast:person><item><guid>a</guid><title>One</title><podcast:person>Bo</podcast:person></item>',
    );
    expect(feed).toMatchObject({
      title: 'Hive Hour',
      people: [{ name: 'Ada' }],
      episodes: [{ title: 'One', people: [{ name: 'Bo' }] }],
    });
  });
});

describe('missing end tags', () => {
  it.each([
    [
      'a title before other fields',
      '<title>One <guid>a</guid><link>https://example.com/1</link>',
      { id: 'a', title: 'One', pageUrl: 'https://example.com/1' },
    ],
    [
      'a title closed after other fields',
      '<title>One <guid>a</guid></title><itunes:season>2</itunes:season>',
      { id: 'a', title: 'One', season: 2 },
    ],
    [
      'an enclosure',
      '<enclosure url="https://example.com/1.mp3" type="audio/mpeg"><guid>a</guid><title>One</title>',
      { id: 'a', title: 'One' },
    ],
    [
      'a paragraph in the notes',
      '<description>Hi <p>there<pubDate>Tue, 05 Mar 2024 10:00:00 GMT</pubDate><guid>a</guid>',
      { id: 'a', notes: 'Hi\n\nthere', publishedMs: Date.UTC(2024, 2, 5, 10) },
    ],
  ])('recover %s', (_name, inner, expected) => {
    expect(bareEpisode(inner)).toMatchObject(expected);
  });

  it('do not merge one item into the next', () => {
    expect(
      titlesOf(
        rss('<item><title>One <guid>a</guid></item><item><title>Two</title><guid>b</guid></item>'),
      ),
    ).toEqual([
      ['a', 'One'],
      ['b', 'Two'],
    ]);
    expect(
      feedOf(
        '<rss><channel><item><guid>a</guid><item><guid>b</guid></item><item><guid>c</guid></channel></rss>',
      ).episodes.map(({ id }) => id),
    ).toEqual(['a', 'b', 'c']);
  });

  it('do not lose the episodes after an open channel title', () => {
    const feed = feedOf(
      '<rss><channel><title>Hive Hour<item><guid>a</guid></item><item><guid>b</guid></item></channel></rss>',
    );
    expect(feed.title).toBe('Hive Hour');
    expect(feed.episodes.map(({ id }) => id)).toEqual(['a', 'b']);
  });
});

describe('a feed that is too large', () => {
  const tooLarge = { ok: false, reason: 'too_large' };
  const items = (count: number) => '<item><guid>a</guid></item>'.repeat(count);
  /** A title, and as many people as it takes to make this many fields. */
  const fields = (count: number) =>
    `<title>One</title>${'<podcast:person>P</podcast:person>'.repeat(count - 1)}`;

  it('has more than 50,000 episodes', () => {
    expect(channel(items(50_000)).episodes).toHaveLength(50_000);
    expect(parseFeed(rss(items(50_001)))).toEqual(tooLarge);
  });

  it('or more than 10,000 fields in one item', () => {
    const item = (count: number) => rss(`<item>${fields(count)}</item>`);
    expect(onlyEpisode(item(10_000)).people).toHaveLength(9_999);
    expect(parseFeed(item(10_001))).toEqual(tooLarge);
    // Two items may have more between them.
    expect(channel(`<item>${fields(6_000)}</item>`.repeat(2)).episodes).toHaveLength(2);
  });

  it('or more than 10,000 fields in its channel, whose items do not count', () => {
    const feed = channel(`${fields(10_000)}<item>${fields(2)}</item>`);
    expect(feed.people).toHaveLength(9_999);
    expect(feed.episodes).toHaveLength(1);
    expect(parseFeed(rss(fields(10_001)))).toEqual(tooLarge);
  });

  it('counts each chapter written into an item as a field', () => {
    const chapters = (count: number) =>
      rss(
        `<item><guid>a</guid><psc:chapters>${'<psc:chapter start="1"/>'.repeat(count)}</psc:chapters></item>`,
      );
    // The GUID and the list itself are two fields more.
    expect(onlyEpisode(chapters(9_998)).chapters).toHaveLength(9_998);
    expect(parseFeed(chapters(9_999))).toEqual(tooLarge);
  });

  it('is too large also when it was cut off after that', () => {
    expect(parseFeed(`<rss><channel>${items(50_002)}`)).toEqual(tooLarge);
  });
});

describe('text values', () => {
  it.each([
    ['entities, once', 'Q&amp;A &#8217;n&#x2019; &lt;b&gt;', 'Q&A ’n’ <b>'],
    ['HTML entities a feed double-escaped', 'Caf&amp;eacute; &amp;amp; bar', 'Café & bar'],
    ['CDATA', '<![CDATA[Q&A <3]]> &amp; <![CDATA[more]]>', 'Q&A <3 & more'],
    ['a bare ampersand', 'Salt & honey', 'Salt & honey'],
    ['whitespace', '\n  One\n\ttwo  ', 'One two'],
    ['control characters as whitespace', '\u0007One\u0000\u001btwo\u0085', 'One two'],
    ['characters outside the basic plane', '🐝 東京', '🐝 東京'],
  ])('decode %s', (_name, title, expected) => {
    expect(episode(`<title>${title}</title>`).title).toBe(expected);
  });

  it('come from the first element of a name that has any', () => {
    expect(episode('<title/><title> </title><title>One</title><title>Two</title>').title).toBe(
      'One',
    );
    expect(episode('<title></title><itunes:title>One</itunes:title>').title).toBe('One');
    expect(episode('<itunes:title>Short</itunes:title><title>Full</title>').title).toBe('Full');
  });
});

describe('channel descriptions and declarations', () => {
  it('reads long channel text and skips live items, contact elements and invisible versions', () => {
    const long = 'long '.repeat(3000).trim();
    expect(
      channel(`<description>Short</description><itunes:summary>${long}</itunes:summary>`)
        .description,
    ).toBe(long);
    const other =
      '<podcast:liveItem><description>A much longer description</description></podcast:liveItem><item><itunes:type>serial</itunes:type></item>';
    const feed = channel(
      `<itunes:type>unknown</itunes:type>${other}<description>A<itunes:owner>private</itunes:owner> B</description><content:encoded><img width="1" height="1" src="https://example.org/pixel"/></content:encoded>`,
    );
    expect(feed.description).toBe('A B');
    expect(feed.showType).toBeUndefined();
  });

  it('only reads AI text and keeps each scope independent', () => {
    const ignored =
      '<podcast:txt purpose="verify">true</podcast:txt><podcast:txt>false</podcast:txt>';
    const valid =
      '<p:txt xmlns:p="https://podcastindex.org/namespace/1.0" purpose="ai-content"> TRUE </p:txt>';
    const feed = channel(
      `${ignored}${valid}<item><guid>a</guid><podcast:txt purpose="ai-content">False</podcast:txt></item><item><guid>b</guid>${ignored}<podcast:txt purpose="ai-content">yes</podcast:txt></item>`,
    );
    expect(feed.aiContent).toBe(true);
    expect(feed.episodes.map((e) => e.aiContent)).toEqual([false, undefined]);
    expect(channel(ignored.repeat(5100)).aiContent).toBeUndefined();
    expect(episode(`<description>before ${ignored}after</description>`).notes).toBe('before after');
    expect(channel(`<description>before ${ignored}after</description>`).description).toBe(
      'before after',
    );
  });
});

describe('notes', () => {
  it('only falls back to a distinct item subtitle after every usable notes source', () => {
    const sub = '<itunes:subtitle><b>Longer</b> subtitle</itunes:subtitle>';
    for (const name of ['content:encoded', 'description', 'itunes:summary', 'summary', 'content']) {
      expect(episode(`${sub}<${name}>Real</${name}>`).notes).toBe('Real');
    }
    expect(episode(`${sub}<description> </description>`).notes).toBe('**Longer** subtitle');
    expect(
      episode('<title>Café</title><itunes:subtitle>CAFE!</itunes:subtitle>').notes,
    ).toBeUndefined();
    expect(episode('', sub).notes).toBeUndefined();
    expect(episode('<title>🚲</title><itunes:subtitle>🎙</itunes:subtitle>').notes).toBe('🎙');
    expect(
      episode(
        `${sub}<description><img width="1" height="1" src="https://example.org/pixel"/></description>`,
      ).notes,
    ).toBe('**Longer** subtitle');
  });
  const notes = (inner: string) => episode(inner).notes;

  it.each([
    [
      'escaped HTML',
      '<description>&lt;p&gt;A &amp;amp; B&lt;/p&gt;&lt;p&gt;C&lt;/p&gt;</description>',
      'A & B\n\nC',
    ],
    [
      'HTML in CDATA',
      '<description><![CDATA[<p>A &amp; B</p><p>C</p>]]></description>',
      'A & B\n\nC',
    ],
    [
      'HTML written as elements',
      '<description>Tom &amp; <b>Jo</b> <a href="https://example.com/?a=1&amp;b=2">AT&amp;T</a><br/>x</description>',
      'Tom & **Jo** [AT&T](<https://example.com/?a=1&b=2>)  \nx',
    ],
    [
      'text inside elements that shows a tag',
      '<description><p>use &lt;b&gt; &amp;amp; <![CDATA[<i>]]></p></description>',
      'use \\<b> \\&amp; \\<i>',
    ],
    [
      'a quote inside an attribute',
      `<description><a href='https://example.com/"x"'>a</a></description>`,
      '[a](<https://example.com/"x">)',
    ],
    [
      'plain text with line breaks',
      '<description>One\nTwo\n\nThree</description>',
      'One  \nTwo\n\nThree',
    ],
  ])('convert %s', (_name, inner, expected) => {
    expect(notes(inner)).toBe(expected);
  });

  it('are the longest version there is', () => {
    const short = '<description>Short.</description>';
    const long = '<itunes:summary>A much longer summary.</itunes:summary>';
    expect(notes(short + long)).toBe('A much longer summary.');
    expect(notes(long + short)).toBe('A much longer summary.');
  });

  it('are the next longest when the longest shows nothing', () => {
    expect(
      notes(
        '<content:encoded><![CDATA[<img width="1" height="1" src="https://example.com/pixel.gif">]]></content:encoded><description>Real notes.</description>',
      ),
    ).toBe('Real notes.');
    expect(notes('<description> </description>')).toBeUndefined();
  });

  it('of far more than 10,000 pieces of markup come out whole and in order', () => {
    const numbers = Array.from({ length: 12_345 }, (_, i) => i);
    // A comma keeps one bold number from being joined to the next.
    const elements = numbers.map((i) => `<b>${i}</b>`).join(', ');
    const expected = numbers.map((i) => `**${i}**`).join(', ');
    // Compared as a whole, since a difference in 100 KB of text is slow to print.
    expect(notes(`<description>${elements}</description>`) === expected).toBe(true);
    const pieces = numbers.map((i) => `<![CDATA[${i} ]]>`).join('');
    expect(notes(`<description>${pieces}</description>`) === numbers.join(' ')).toBe(true);
  });

  it('read an Atom entry’s XHTML and its plain text', () => {
    expect(
      atom(
        '<content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>a &lt;b&gt;</p><ul><li>x</li></ul></div></content>',
      ).notes,
    ).toBe('a \\<b>\n\n- x');
    expect(
      atom(
        '<content type="xhtml"><h:div xmlns:h="http://www.w3.org/1999/xhtml"><h:b>x</h:b></h:div></content>',
      ).notes,
    ).toBe('**x**');
    expect(atom('<summary type="text">1 &lt;b&gt; 2</summary>').notes).toBe('1 \\<b> 2');
  });
});

describe('IDs', () => {
  it('number the copies of a GUID from the bottom, so a new copy changes none', () => {
    expect(idsOf('a', 'b', 'a')).toEqual(['a#2', 'b', 'a']);
    expect(idsOf('a', 'a', 'b', 'a')).toEqual(['a#3', 'a#2', 'b', 'a']);
  });

  it('skip a number that is somebody’s GUID', () => {
    expect(idsOf('a', 'a#2', 'a', 'a#2')).toEqual(['a#3', 'a#2#2', 'a', 'a#2']);
  });

  it('collapse the whitespace of a GUID, and keep an entity left in it', () => {
    expect(idsOf(' a \n  b ', 'x&amp;amp;y')).toEqual(['a b', 'x&amp;y']);
  });

  it('take a control character for whitespace', () => {
    expect(idsOf('a\u0007b', '\u0000c\u0001\u0002 d\u009f')).toEqual(['a b', 'c d']);
  });

  it('fall back to the audio address, then the page', () => {
    const audio = '<enclosure url="https://example.com/1.mp3" type="audio/mpeg"/>';
    const page = '<link>https://example.com/1</link>';
    expect(bareEpisode(`<guid> </guid>${page}${audio}`).id).toBe('https://example.com/1.mp3');
    expect(bareEpisode(page).id).toBe('https://example.com/1');
  });

  it('fall back to a hash of title and date that tells episodes apart and stays the same', () => {
    const item = (title: string, day: string) =>
      `<item><title>${title}</title><pubDate>${day} Mar 2024</pubDate></item>`;
    const items = item('One', '05') + item('One', '06') + item('Two', '05');
    const ids = channel(items).episodes.map(({ id }) => id);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toMatch(/^item-[0-9a-f]{16}$/);
    const later = channel(item('New', '07') + items).episodes.map(({ id }) => id);
    expect(later.slice(1)).toEqual(ids);
  });

  it('are unique even among episodes that say nothing', () => {
    const [first, second] = channel('<item><title/></item><item><title/></item>').episodes;
    expect(first?.id).toBe(`${second?.id}#2`);
  });
});

describe('numbers, dates and choices', () => {
  it.each([
    [
      'an audio enclosure over a document or an image',
      '<enclosure url="https://example.com/i.jpg" type="image/jpeg"/><enclosure url="https://example.com/n.pdf" type="application/pdf"/><enclosure url="https://example.com/1.mp3" type="Audio/MPEG"/>',
      { audio: { url: 'https://example.com/1.mp3', type: 'Audio/MPEG' } },
    ],
    [
      'a video enclosure',
      '<enclosure url="https://example.com/1.mp4" type="video/mp4" length="9"/>',
      { audio: { url: 'https://example.com/1.mp4', type: 'video/mp4', sizeBytes: 9 } },
    ],
    [
      'an enclosure without a type',
      '<enclosure url="https://example.com/1"/>',
      { audio: { url: 'https://example.com/1' } },
    ],
    ['a duration in seconds', '<itunes:duration>3723</itunes:duration>', { durationS: 3_723 }],
    [
      'the first readable duration',
      '<itunes:duration>soon</itunes:duration><itunes:duration>45:00</itunes:duration>',
      { durationS: 2_700 },
    ],
    [
      'the podcast namespace’s numbers',
      '<podcast:season name="Spring">3</podcast:season><podcast:episode display="Ch. 3">315.5</podcast:episode>',
      { season: 3, number: 315.5 },
    ],
    [
      'iTunes numbers first',
      '<podcast:episode>9</podcast:episode><itunes:episode>8</itunes:episode>',
      { number: 8 },
    ],
    ['episode 0', '<itunes:episode>0</itunes:episode>', { number: 0 }],
    ['a type in any case', '<itunes:episodeType> Bonus </itunes:episodeType>', { type: 'bonus' }],
    ['explicit as yes', '<itunes:explicit>Yes</itunes:explicit>', { explicit: true }],
    ['explicit as clean', '<itunes:explicit>clean</itunes:explicit>', { explicit: false }],
    [
      'chapters under href',
      '<podcast:chapters href="https://example.com/c.json"/>',
      { chaptersUrl: 'https://example.com/c.json' },
    ],
    [
      'a soundbite at the start',
      '<podcast:soundbite startTime="0" duration="0"/>',
      { soundbites: [{ startS: 0 }] },
    ],
    [
      'where it is about over where it was made',
      '<podcast:location rel="creator">Studio</podcast:location><podcast:location rel="subject">Lower Combe</podcast:location>',
      { location: { name: 'Lower Combe' } },
    ],
    [
      'where it was made if that is all',
      '<podcast:location rel="creator">Studio</podcast:location>',
      { location: { name: 'Studio' } },
    ],
  ])('take %s', (_name, inner, expected) => {
    expect(episode(inner)).toMatchObject(expected);
  });

  it.each([
    ['a duration of 0', 'durationS', '<itunes:duration>0</itunes:duration>'],
    ['a duration in words', 'durationS', '<itunes:duration>45 min</itunes:duration>'],
    ['a season that is not a number', 'season', '<itunes:season>S1</itunes:season>'],
    ['a negative number', 'number', '<itunes:episode>-3</itunes:episode>'],
    ['an unknown type', 'type', '<itunes:episodeType>special</itunes:episodeType>'],
    ['an unclear rating', 'explicit', '<itunes:explicit>maybe</itunes:explicit>'],
    ['an unreadable date', 'publishedMs', '<pubDate>yesterday</pubDate>'],
    ['the epoch', 'publishedMs', '<pubDate>Thu, 01 Jan 1970 00:00:00 +0000</pubDate>'],
    [
      'an image enclosure',
      'audio',
      '<enclosure url="https://example.com/i.jpg" type="image/jpeg"/>',
    ],
    [
      'an enclosure that is not http(s)',
      'audio',
      '<enclosure url="ftp://example.com/1.mp3" type="audio/mpeg"/>',
    ],
    ['a relative page', 'pageUrl', '<link>/1</link>'],
    ['an empty location', 'location', '<podcast:location/>'],
    ['an empty license', 'license', '<podcast:license/>'],
    ['relative chapters', 'chaptersUrl', '<podcast:chapters url="/c.json"/>'],
  ] as const)('leave out %s', (_name, key, inner) => {
    expect(episode(inner)[key]).toBeUndefined();
  });

  it('leave an enclosure’s unknown length out', () => {
    for (const length of ['0', '', '-1', 'unknown', '1.5']) {
      expect(
        episode(`<enclosure url="https://example.com/1.mp3" length="${length}"/>`).audio,
      ).toEqual({ url: 'https://example.com/1.mp3' });
    }
  });

  it('leave out entries of a list that hold nothing usable', () => {
    const feed = channel(`
      <podcast:person role="host"> </podcast:person>
      <podcast:funding>No address</podcast:funding>
      <podcast:trailer>No address</podcast:trailer>
      <item><guid>a</guid><podcast:transcript type="text/vtt"/><podcast:soundbite duration="5">No start</podcast:soundbite></item>`);
    expect(feed).toMatchObject({
      people: [],
      funding: [],
      trailers: [],
      episodes: [{ transcripts: [], soundbites: [] }],
    });
  });
});

describe('contact details', () => {
  /** Stands for every address, name and number that must not get through. */
  const SECRET = 'LEAKED';
  const leaks = (xml: string) => {
    const result = parseFeed(xml);
    expect(result.ok, 'the feed was read').toBe(true);
    return JSON.stringify(result).includes(SECRET);
  };

  it.each([
    [
      'the owner',
      `<itunes:owner><itunes:name>${SECRET}</itunes:name><itunes:email>${SECRET}@example.com</itunes:email></itunes:owner>`,
    ],
    [
      'the owner under another prefix',
      `<own:owner xmlns:own="http://www.itunes.com/dtds/podcast-1.0.dtd">${SECRET}<own:email>${SECRET}@example.com</own:email></own:owner>`,
    ],
    ['the managing editor', `<managingEditor>${SECRET}@example.com (Ada)</managingEditor>`],
    ['the webmaster', `<webMaster>${SECRET}@example.com</webMaster>`],
    ['the lock’s owner', `<podcast:locked owner="${SECRET}@example.com">yes</podcast:locked>`],
    ['the lock’s text', `<podcast:locked>${SECRET}</podcast:locked>`],
    [
      'a person’s email',
      `<podcast:person email="${SECRET}@example.com" href="https://example.com">Ada</podcast:person>`,
    ],
    [
      'a person’s mail link',
      `<podcast:person href="mailto:${SECRET}@example.com">Ada</podcast:person>`,
    ],
    ['a person’s phone link', `<podcast:person href="tel:${SECRET}">Ada</podcast:person>`],
    [
      'a funding mail link',
      `<podcast:funding url="mailto:${SECRET}@example.com">Write in</podcast:funding>`,
    ],
    ['an iTunes email of its own', `<itunes:email>${SECRET}@example.com</itunes:email>`],
    ['a verification text', `<podcast:txt purpose="verify">${SECRET}</podcast:txt>`],
    ['text between the elements', SECRET],
  ])('of a show leave out %s', (_name, inner) => {
    expect(leaks(rss(`<title>Hive Hour</title>${inner}<item><guid>a</guid></item>`))).toBe(false);
    // An item may not carry it either, and it may come before anything that is read.
    expect(leaks(rss(`${inner}<title>Hive Hour</title><item><guid>a</guid>${inner}</item>`))).toBe(
      false,
    );
  });

  it.each([
    ['the author, an address by definition', `<author>${SECRET}@example.com (Ada)</author>`],
    ['the Dublin Core creator', `<dc:creator>${SECRET}</dc:creator>`],
    ['the iTunes author', `<itunes:author>${SECRET}</itunes:author>`],
    ['an Atom author', `<atom:author><atom:email>${SECRET}@example.com</atom:email></atom:author>`],
    ['a comment', `<!-- ${SECRET} -->`],
    ['an unknown attribute', `<enclosure url="https://example.com/1.mp3" owner="${SECRET}"/>`],
  ])('of an episode leave out %s', (_name, inner) => {
    expect(leaks(rss(`<item><guid>a</guid><title>One</title>${inner}</item>`))).toBe(false);
  });

  it('stay out when they sit inside an element that is read', () => {
    const owner = `<itunes:owner><b>${SECRET}</b><guid>${SECRET}</guid></itunes:owner>`;
    const inside = episode(
      `<description>before ${owner} after<author>${SECRET}</author></description><title>One <dc:creator>${SECRET}</dc:creator></title>`,
    );
    expect(JSON.stringify(inside)).not.toContain(SECRET);
    expect(inside).toMatchObject({ title: 'One', notes: 'before after' });
  });

  it('stay out of a feed whose fields have no end tags', () => {
    expect(
      leaks(
        rss(
          `<title>Hive Hour<itunes:owner><itunes:email>${SECRET}@example.com</itunes:email></itunes:owner><item><title>One<author>${SECRET}</author><guid>a</guid></item>`,
        ),
      ),
    ).toBe(false);
  });

  it('are not in what a failure reports', () => {
    const open = `<rss><channel><managingEditor>${SECRET}</managingEditor>`;
    expect(parseFeed(open)).toEqual({ ok: false, reason: 'truncated' });
  });

  it('are let through by the same check when a field is meant to be shown', () => {
    expect(leaks(rss(`<item><guid>a</guid><description>${SECRET}</description></item>`))).toBe(
      true,
    );
  });

  it('leave out a mailto next-page link', () => {
    expect(leaks(rss(`<atom:link rel="next" href="mailto:${SECRET}@example.com"/>`))).toBe(false);
  });
});

describe('paged feeds (rel="next")', () => {
  it('omits nextPageUrl on a single-page feed without rel="next"', () => {
    const feed = channel(
      '<atom:link href="https://kiupdate.podigee.io/feed/mp3" rel="self"/><atom:link href="https://kiupdate.podigee.io/feed/mp3" rel="first"/><atom:link href="https://kiupdate.podigee.io/feed/mp3?page=2" rel="last"/><link>https://www.heise.de/</link>',
    );
    expect(feed).not.toHaveProperty('nextPageUrl');
  });

  it.each([
    [
      'Podigee href-before-rel',
      rss(
        '<atom:link href="https://kiupdate.podigee.io/feed/mp3" rel="self"/><atom:link href="https://kiupdate.podigee.io/feed/mp3?page=2" rel="next"/>',
      ),
      'https://kiupdate.podigee.io/feed/mp3?page=2',
    ],
    [
      'Omny rel-before-href with type',
      rss(
        '<atom:link rel="self" type="application/rss+xml" href="https://www.omnycontent.com/d/playlist/p/podcast.rss" /><atom:link rel="next" type="application/rss+xml" href="https://www.omnycontent.com/d/playlist/p/podcast.rss?page=2" />',
      ),
      'https://www.omnycontent.com/d/playlist/p/podcast.rss?page=2',
    ],
    [
      'SoundCloud cursor query',
      rss(
        '<atom:link href="https://feeds.soundcloud.com/users/soundcloud:users:21436304/sounds.rss?before=727824955" rel="next" type="application/rss+xml"/>',
      ),
      'https://feeds.soundcloud.com/users/soundcloud:users:21436304/sounds.rss?before=727824955',
    ],
    [
      'custom Atom prefix',
      rss(
        '<a:link rel="next" href="https://example.com/feed?page=2"/>',
        'xmlns:a="http://www.w3.org/2005/Atom"',
      ),
      'https://example.com/feed?page=2',
    ],
    [
      'undeclared atom: prefix',
      rss('<atom:link rel="next" href="https://example.com/feed?page=2"/>', ''),
      'https://example.com/feed?page=2',
    ],
    [
      'default Atom namespace on link in RSS',
      rss(
        '<link xmlns="http://www.w3.org/2005/Atom" rel="next" href="https://example.com/feed?page=2"/>',
        '',
      ),
      'https://example.com/feed?page=2',
    ],
    [
      'Atom feed <link>',
      '<feed xmlns="http://www.w3.org/2005/Atom"><title>Hive</title><link rel="self" href="https://example.com/atom"/><link rel="next" href="https://example.com/atom?page=2"/></feed>',
      'https://example.com/atom?page=2',
    ],
    [
      'prefixed Atom feed <a:link>',
      '<a:feed xmlns:a="http://www.w3.org/2005/Atom"><a:link rel="next" href="https://example.com/atom?page=2"/></a:feed>',
      'https://example.com/atom?page=2',
    ],
    [
      'space-separated and uppercase rel tokens',
      rss('<atom:link rel="  archive  NEXT " href="https://example.com/feed?page=2&amp;a=1"/>'),
      'https://example.com/feed?page=2&a=1',
    ],
  ])('extracts channel-level rel="next" from %s', (_name, xml, expected) => {
    const result = parseFeed(xml);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.feed.nextPageUrl).toBe(expected);
  });

  it('resolves relative hrefs against baseUrl and strips fragments', () => {
    const base = 'https://cdn.example/shows/hive/feed.xml';
    for (const [href, expected] of [
      ['?page=2', 'https://cdn.example/shows/hive/feed.xml?page=2'],
      ['page-2.xml', 'https://cdn.example/shows/hive/page-2.xml'],
      ['/v2/feed?page=2#top', 'https://cdn.example/v2/feed?page=2'],
      ['//other.example/feed?page=2', 'https://other.example/feed?page=2'],
    ] as const) {
      const result = parseFeed(rss(`<atom:link rel="next" href="${href}"/>`), base);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.feed.nextPageUrl).toBe(expected);
    }
    // Without a base URL, a relative href cannot be resolved and is dropped.
    expect(channel('<atom:link rel="next" href="?page=2"/>').nextPageUrl).toBeUndefined();
  });

  it('ignores item-level, nested, non-next, and non-http(s) links', () => {
    const base = 'https://example.com/feed.xml';
    for (const xml of [
      rss(
        '<item><guid>a</guid><atom:link rel="next" href="https://example.com/item-next"/></item>',
      ),
      '<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>1</id><link rel="next" href="https://example.com/entry-next"/></entry></feed>',
      rss('<image><atom:link rel="next" href="https://example.com/nested-next"/></image>'),
      rss('<atom:link rel="next-page" href="https://example.com/p2"/>'),
      rss('<atom:link rel="previous" href="https://example.com/p0"/>'),
      rss('<atom:link rel="next" href="ftp://example.com/p2"/>'),
      rss('<atom:link rel="next" href="file:///etc/passwd"/>'),
      rss('<atom:link rel="next" href="javascript:alert(1)"/>'),
      rss('<atom:link rel="next" href="mailto:a@example.com"/>'),
      rss('<atom:link rel="next" href="  "/>'),
    ]) {
      const result = parseFeed(xml, base);
      expect(result.ok, xml).toBe(true);
      if (result.ok) expect(result.feed.nextPageUrl, xml).toBeUndefined();
    }
    // Falls through an invalid rel="next" to the first valid http(s) one.
    const fallback = parseFeed(
      rss(
        '<atom:link rel="next" href="javascript:void(0)"/><atom:link rel="next" href="?page=2"/>',
      ),
      base,
    );
    expect(fallback.ok && fallback.feed.nextPageUrl).toBe('https://example.com/feed.xml?page=2');
  });
});

describe('cost', () => {
  const item = (inner: string) => rss(`<item><guid>a</guid>${inner}</item>`);

  it.each([5000, 20000, 80000])(
    'preserves long subtitle lines and handles incomplete entities at %i characters',
    (size) => {
      const long = 'a'.repeat(size);
      const lines = item(
        `<title>Title</title><itunes:subtitle>${long}\n${'x\r\n'.repeat(size)}</itunes:subtitle>`,
      );
      expect(onlyEpisode(lines).notes?.startsWith(long)).toBe(true);
      expect(
        channel(`<description>${'&amp'.repeat(size)}\n</description>`).description,
      ).toBeTruthy();
    },
  );

  it.each<[name: string, make: (size: number) => string, size: number]>([
    [
      'stray end tags deep inside',
      (size) => `<rss>${'<a>'.repeat(100)}${'</x>'.repeat(size)}${'</a>'.repeat(100)}</rss>`,
      200,
    ],
    ['copies of one GUID', (size) => rss('<item><guid>a</guid></item>'.repeat(size)), 20],
    [
      'fields inside an open title',
      (size) => rss('<item><title>x<guid>a</guid><link>y</link></title></item>'.repeat(size)),
      15,
    ],
    [
      'prefixes declared again and again',
      (size) =>
        rss(
          '<item xmlns:itunes="https://podcastindex.org/namespace/1.0"><itunes:person>P</itunes:person></item>'.repeat(
            size,
          ),
        ),
      15,
    ],
    [
      'attributes on one element',
      (size) =>
        item(`<enclosure ${Array.from({ length: size }, (_, i) => ` a${i}="b"`).join('')}/>`),
      50,
    ],
    ['entities in a title', (size) => item(`<title>${'&amp;'.repeat(size)}</title>`), 200],
    [
      'subtitle text with line endings',
      (size) =>
        item(`<title>Title</title><itunes:subtitle>${'x\r\n'.repeat(size)}</itunes:subtitle>`),
      625,
    ],
    [
      'incomplete references in a channel description',
      (size) => rss(`<description>${'&amp'.repeat(size)}\n</description>`),
      625,
    ],
    [
      'pieces of CDATA',
      (size) => item(`<description>${'<![CDATA[x]]>'.repeat(size)}</description>`),
      100,
    ],
    [
      'people in one episode',
      (size) => item('<podcast:person role="a">P</podcast:person>'.repeat(size)),
      50,
    ],
    [
      'versions of the notes that show nothing',
      (size) => item('<description>&amp;nbsp;</description>'.repeat(size)),
      50,
    ],
  ])('grows in proportion to %s', (_name, make, size) => {
    expectLinearCost(make, parseFeed, size);
  });
});
