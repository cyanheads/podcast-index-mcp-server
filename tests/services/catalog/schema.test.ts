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
  showTags,
  splitCategories,
  titleHash,
  urlHash,
  urlKey,
} from '@/services/catalog/schema.js';
import { openSqlite } from '@/services/catalog/sqlite.js';
import { baseLanguage, normalizeLanguage } from '@/services/text/language-names.js';

describe('a language', () => {
  it.each([
    ['en-US', 'en-us', 'en'],
    ['EN_us', 'en-us', 'en'],
    [' sv ', 'sv', 'sv'],
    ['in', 'id', 'id'],
    ['iw_IL', 'he-il', 'he'],
    ['ji', 'yi', 'yi'],
    ['en-us, e', 'en-us, e', 'en'],
    ['["en-us"', '["en-us"', 'en'],
    ['"IN"', '"id"', 'id'],
    ['English', 'en', 'en'],
    ['français', 'fr', 'fr'],
    ['中文', 'zh', 'zh'],
    ['klingon', 'klingon', 'klingon'],
    ['eng', 'en', 'en'],
    ['GER_at', 'de-at', 'de'],
    ['fil-PH', 'fil-ph', 'fil'],
    ['lao', 'lo', 'lo'],
    ['jp', 'jp', 'jp'],
    ['zh_Hant_TW', 'zh-hant-tw', 'zh'],
    ['日本語', 'ja', 'ja'],
    ['#', '#', undefined],
    ['', '', undefined],
  ])('%j is stored as %j and belongs to %j', (written, stored, base) => {
    expect(normalizeLanguage(written)).toBe(stored);
    expect(baseLanguage(stored)).toBe(base);
  });

  it('is replaced only when the whole first word is a code or a name', () => {
    expect(normalizeLanguage('inx')).toBe('inx');
    expect(normalizeLanguage('englisch')).toBe('englisch');
    expect(normalizeLanguage('english (us)')).toBe('english (us)');
    expect(normalizeLanguage('en-in')).toBe('en-in');
  });

  it.each([
    ['another English name', 'bn', ['Bengali', 'bangla', 'বাংলা']],
    ['another English name', 'fa', ['Farsi', 'Persian', 'فارسی']],
    ['the name of a code that runtimes call Filipino', 'tl', ['TAGALOG']],
    ['a name of two words, however they are joined', 'ht', ['Haitian Creole', 'haitian_creole']],
    ['a name without its accents', 'mi', ['Māori', 'Maori']],
    ['a name without its accents', 'es', ['Español', 'espanol']],
    ['a name without its accents', 'nb', ['Norwegian Bokmål', 'norwegian bokmal', 'Bokmål']],
    ['a name that Node also gives to Twi', 'ak', ['Akan']],
    ['a name that Bun and Node spell differently', 'dv', ['Dhivehi', 'Divehi']],
    ['a name that Bun and Node spell differently', 'se', ['Northern Sami', 'North Sámi']],
    ['a name that only Bun gives', 'co', ['corsu']],
    ['a name with something after it', 'ar', ['Arabic (']],
  ])('is known by %s: %s', (_name, code, names) => {
    expect(names.map(normalizeLanguage)).toEqual(names.map(() => code));
  });

  it.each([
    ['Norwegia', 'no'],
    ['Hungaria', 'hu'],
    ['Portuguê', 'pt'],
    ['Nederlan', 'nl'],
    ['Vietname', 'vi'],
  ])('is known by the eight characters the source keeps of a name: %s', (written, code) => {
    expect(normalizeLanguage(written)).toBe(code);
  });

  it.each([
    ['a language without a two-letter code', ['filipino', 'cantonese', 'hawaiian']],
    ['a name several languages share', ['gaelic', 'ndebele', 'sotho']],
    ['the first word of a longer name', ['northern', 'scottish', 'western']],
    ['the start of two names', ['interlin']],
    ['a name cut anywhere else', ['bengal', 'norwegi', 'engli']],
  ])('stays as written when it is %s', (_name, values) => {
    expect(values.map(normalizeLanguage)).toEqual(values);
  });

  it('is known by every English name this runtime has for a two-letter code', () => {
    const english = new Intl.DisplayNames('en', { fallback: 'none', type: 'language' });
    const letters = Array.from('abcdefghijklmnopqrstuvwxyz');
    const names = letters.flatMap((first) =>
      letters.flatMap((second) => {
        const code = `${first}${second}`;
        const name = english.of(code);
        // Withdrawn codes, and two that Node gives the name of another language.
        const isRenamed = ['bh', 'in', 'iw', 'ji', 'jw', 'mo', 'sh', 'tl', 'tw'].includes(code);
        return name && !isRenamed ? [[name, code]] : [];
      }),
    );
    expect(names.length).toBeGreaterThan(170);
    expect(names.map(([name = '']) => [name, normalizeLanguage(name)])).toEqual(names);
  });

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
    ['Café Crème & Croissants', 123_702_234_607_378],
    ['ミツバチの時間', 65_652_200_240_377],
  ])('of %j is %i', (title, hash) => {
    expect(titleHash(title)).toBe(hash);
  });

  it.each(['', '   ', '!!! ???', '🐝'])('is NULL for %j, which nothing can match', (title) => {
    expect(titleHash(title)).toBeNull();
  });
});

describe('an author', () => {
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
  it('are those of version 1', () => {
    expect(SCHEMA_VERSION).toBe(1);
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
          'pos INTEGER, newest INTEGER, oldest INTEGER, added INTEGER, episodes INTEGER!, popularity INTEGER!, recommended_by INTEGER!, explicit INTEGER!',
        lookalike: 'a INTEGER!, b INTEGER!, label TEXT!, confidence REAL!, a_is_original INTEGER!',
        meta: 'key TEXT!, value TEXT!',
        rank_group: 'first INTEGER, last INTEGER!, popularity INTEGER!, recommended_by INTEGER!',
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
