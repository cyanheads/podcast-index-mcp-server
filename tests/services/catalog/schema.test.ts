/**
 * @fileoverview The rules that turn a source value into a stored key or an index tag. A store
 * outlives the process that wrote it, so the hashes and tags are held to fixed values.
 * @module tests/services/catalog/schema.test
 */

import { describe, expect, it } from 'vitest';
import {
  authorIdentity,
  CREATE_INDEXES,
  CREATE_TABLES,
  categoryKey,
  categoryTag,
  decodeGuid,
  encodeGuid,
  joinCategories,
  languageTag,
  SCHEMA_VERSION,
  searchableName,
  showTags,
  splitCategories,
  titleHash,
  urlHash,
  urlKey,
} from '@/services/catalog/schema.js';
import { openSqlite } from '@/services/catalog/sqlite.js';

describe('a language', () => {
  it('filters by every region when it is all letters, and else by its whole value', () => {
    expect(languageTag('en')).toBe('len');
    expect(languageTag('en-us')).toBe('f656e2d7573');
    expect(languageTag('["en-us"')).toBe('f5b22656e2d757322');
    expect(languageTag('#')).toBe('f23');
  });
});

describe('categories', () => {
  it('go in and out of one column, in order', () => {
    const categories = ['Society', 'Self-Improvement', 'TV & Film'];
    expect(joinCategories(categories)).toBe('Society|Self-Improvement|TV & Film');
    expect(splitCategories('Society|Self-Improvement|TV & Film')).toEqual(categories);
  });

  it('are NULL when there are none', () => {
    expect(joinCategories([])).toBeNull();
    expect(splitCategories(null)).toEqual([]);
    expect(splitCategories('')).toEqual([]);
  });

  it.each([
    ['Self-Improvement', 'selfimprovement'],
    ['self improvement', 'selfimprovement'],
    ['TV & Film', 'tvfilm'],
    ['Éducation 2', 'éducation2'],
  ])('compare %j as %j', (category, key) => {
    expect(categoryKey(category)).toBe(key);
    expect(categoryTag(category)).toBe(`c${key}`);
  });
});

describe('the tags of a show', () => {
  it('hold its rating, categories, base language and whole language', () => {
    expect(
      showTags({ categories: ['Society', 'Social Sciences'], explicit: false, language: 'en-us' }),
    ).toBe('xall xclean csociety csocialsciences len f656e2d7573');
  });

  it('leave out what the show does not have', () => {
    expect(showTags({ categories: [], explicit: true, language: null })).toBe('xall xexplicit');
    expect(showTags({ categories: [], explicit: false, language: '#' })).toBe('xall xclean f23');
  });

  it('are one token each to the catalog’s own index, so a filter finds its shows and no others', () => {
    const db = openSqlite(':memory:', { readonly: false });
    try {
      db.exec(CREATE_TABLES);
      const languages = ['en', 'en-us', '["en-us"', 'en-us, e', '#', 'sv'];
      const insert = db.prepare('INSERT INTO search(rowid, tags) VALUES (?, ?)');
      languages.forEach((language, i) => {
        insert.run(i, showTags({ categories: ['Self-Improvement'], explicit: false, language }));
      });
      const search = db.prepare('SELECT rowid FROM search WHERE search MATCH ? ORDER BY rowid');
      const matches = (tag: string) =>
        search.all<{ rowid: number }>(`tags : "${tag}"`).map(({ rowid }) => languages[rowid]);
      expect(matches('xall')).toEqual(languages);
      expect(matches(categoryTag('self improvement'))).toEqual(languages);
      expect(matches(languageTag('en'))).toEqual(['en', 'en-us', '["en-us"', 'en-us, e']);
      for (const language of languages.slice(1)) {
        expect(matches(languageTag(language))).toEqual([language]);
      }
    } finally {
      db.close();
    }
  });
});

describe('a title hash', () => {
  // Computed by a separate implementation from the folded title.
  it.each([
    ['Hive Hour', 936_100_489_872],
    ['HIVE HOUR!', 936_100_489_872],
    ['  hivé   hour ', 936_100_489_872],
    ['Café Crème & Croissants', 15_349_013_431_357],
    ['Café Crème and Croissants', 15_349_013_431_357],
    ['Café Crème, Croissants', 123_702_234_607_378],
    ['War ＆ Peace', 85_235_550_611_189],
    ['Łódź', 277_110_329_060_926],
    ['ミツバチの時間', 65_652_200_240_377],
  ])('of %j is %i', (title, hash) => {
    expect(titleHash(title)).toBe(hash);
  });

  it.each(['', '   ', '!!! ???', '🐝', '&', '%'])(
    'is NULL for %j, which nothing can match',
    (title) => {
      expect(titleHash(title)).toBeNull();
    },
  );

  it('matches across %, percent, per cent, Greek accents, and Russian yo, while staying language-independent for &', () => {
    expect(titleHash('99% Invisible')).toBe(titleHash('99 percent invisible'));
    expect(titleHash('99% Invisible')).toBe(titleHash('99 per cent invisible'));
    expect(titleHash('99% Invisible')).not.toBe(titleHash('99 Invisible'));
    expect(titleHash('Ελλάδα')).toBe(titleHash('ΕΛΛΑΔΑ'));
    expect(titleHash('Ελλάδα')).toBe(titleHash('Ελλαδα'));
    expect(titleHash('Чёрный')).toBe(titleHash('Черный'));
    expect(titleHash('Retrogames & Technik')).toBe(titleHash('Retrogames and Technik'));
    expect(titleHash('Retrogames & Technik')).not.toBe(titleHash('Retrogames und Technik'));
  });
});

describe('searchableName', () => {
  it('separates localized & and % spellings with the private-use break', () => {
    expect(searchableName('Retrogames & Technik', 'de-de')).toBe(
      'retrogames technik \ue000 retrogames and technik \ue000 retrogames und technik',
    );
    expect(searchableName('99% Invisible')).toBe(
      '99 invisible \ue000 99 percent invisible \ue000 99 per cent invisible',
    );
  });
});

describe('an author', () => {
  it('preserves distinct author identities and title hashes across keyboard variants', () => {
    expect(authorIdentity('کتاب', 1)).not.toBe(authorIdentity('كتاب', 2));
    expect(titleHash('أحمد')).not.toBe(titleHash('احمد'));
  });
  it('is the same person in another spelling', () => {
    expect(authorIdentity('Café Studio', 1)).toBe(168_803_457_267_447);
    expect(authorIdentity('CAFE STUDIO.', 2)).toBe(168_803_457_267_447);
  });

  it('is told apart by feed when it says nothing', () => {
    expect(authorIdentity('', 505)).toBe(-505);
    expect(authorIdentity(' — ', 506)).toBe(-506);
  });
});

describe('a feed address', () => {
  it('normalizes raw UTF-8, spaces and mixed hex case in paths and queries', () => {
    expect(urlKey('https://A.org/ب  🐝%2f?q=é+%c3%a9')).toBe(
      'a.org/%D8%A8%20%20%F0%9F%90%9D%2F?q=%C3%A9+%C3%A9',
    );
    expect(urlKey('https://a.org/\ud800')).toBe('a.org/%EF%BF%BD');
  });
  it('does not decode ASCII escapes or rewrite malformed ones', () => {
    expect(urlKey('https://A.org/A%2Fb+%41%zz%')).toBe('a.org/A%2Fb+%41%zz%');
  });
  it.each([
    ['https://feeds.example.com/shared/feed.xml'],
    ['http://FEEDS.Example.com/shared/feed.xml/'],
    ['feeds.example.com/shared/feed.xml#latest'],
    ['  feed://feeds.example.com/shared/feed.xml//  '],
  ])('%j has the key of the same feed elsewhere', (url) => {
    expect(urlKey(url)).toBe('feeds.example.com/shared/feed.xml');
    expect(urlHash(url)).toBe(158_107_060_126_578);
  });

  it('keeps the case of its path and its query string', () => {
    expect(urlKey('https://Feeds.example.com/RSS?Id=335&u=http://Other.example.com/')).toBe(
      'feeds.example.com/RSS?Id=335&u=http://Other.example.com',
    );
    expect(urlHash('https://feeds.example.com/rss?id=335&format=full')).toBe(129_770_489_377_882);
  });

  it('can be a bare host with a query', () => {
    expect(urlKey('HTTPS://Feeds.Example.com?Feed=A')).toBe('feeds.example.com?Feed=A');
  });
});

describe('a GUID', () => {
  const text = '0f1e2d3c-4b5a-5978-8695-000000abcdef';

  it.each([
    text,
    text.toUpperCase(),
    `urn:uuid:${text}`,
    `URN:UUID:${text}`,
    text.replaceAll('-', ''),
  ])('%s is stored as the same 16 bytes and read back in one form', (written) => {
    const stored = encodeGuid(written);
    expect(stored).toEqual(
      Uint8Array.of(15, 30, 45, 60, 75, 90, 89, 120, 134, 149, 0, 0, 0, 171, 205, 239),
    );
    expect(decodeGuid(stored)).toBe(text);
  });

  it.each([
    'hive-text-guid',
    'https://feeds.example.com/325',
    `${text}0`,
    text.slice(1),
    `x${text}`,
  ])('%s is no UUID and stays as written', (written) => {
    expect(encodeGuid(written)).toBe(written);
    expect(decodeGuid(written)).toBe(written);
  });
});

describe('the tables', () => {
  /**
   * What a store is made of. A store on disk is opened only when its version is the server's, so
   * a change here without a higher `SCHEMA_VERSION` has the server misread existing stores.
   */
  it('are those of version 4', () => {
    expect(SCHEMA_VERSION).toBe(4);
    const db = openSqlite(':memory:', { readonly: false });
    try {
      db.exec(CREATE_TABLES);
      for (const sql of CREATE_INDEXES) db.exec(sql);
      const tables = db
        .prepare(
          `SELECT t.name, group_concat(c.name || ' ' || c.type || iif(c."notnull", '!', ''), ', ' ORDER BY c.cid) AS columns
           FROM sqlite_master t JOIN pragma_table_info(t.name) c
           WHERE t.type = 'table' AND t.name NOT LIKE 'search_%' GROUP BY t.name`,
        )
        .all<{ columns: string; name: string }>();
      expect(Object.fromEntries(tables.map(({ columns, name }) => [name, columns]))).toEqual({
        facet: 'kind TEXT!, value TEXT!, shows INTEGER!',
        facts:
          'pos INTEGER, newest INTEGER, oldest INTEGER, added INTEGER, as_of INTEGER, episodes INTEGER!, popularity INTEGER!, recommended_by INTEGER!, explicit INTEGER!, duration_s INTEGER',
        replacement: 'retired INTEGER, target INTEGER!',
        lookalike: 'a INTEGER!, b INTEGER!, label TEXT!, confidence REAL!, a_is_original INTEGER!',
        meta: 'key TEXT!, value TEXT!',
        recommendation: 'target INTEGER!, source INTEGER!, author INTEGER!',
        search: 'title , author , description , tags ',
        show: 'pos INTEGER, feed_id INTEGER!, title TEXT, author TEXT, description TEXT, website TEXT, feed_url TEXT!, original_url TEXT, image_url TEXT, guid BLOB, apple_id INTEGER, language TEXT, categories TEXT, title_hash INTEGER',
        url_key: 'hash INTEGER!, pos INTEGER!',
      });
    } finally {
      db.close();
    }
  });
});
