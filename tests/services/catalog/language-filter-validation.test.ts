/**
 * @fileoverview Tests that punctuation-only and symbol-only language values are rejected before
 * lookup and filtered from language facet reads while valid codes, regions, and native names work.
 * @module tests/services/catalog/language-filter-validation.test
 */

import { describe, expect, it } from 'vitest';
import { CatalogQueries } from '@/services/catalog/catalog-queries.js';
import { openSqlite } from '@/services/catalog/sqlite.js';
import { hasLanguageLetters, normalizeLanguage } from '@/services/text/language-names.js';

function createStoreWithMalformedLanguages() {
  const db = openSqlite(':memory:', { readonly: false });
  db.exec(`
    CREATE TABLE facet (kind TEXT NOT NULL, value TEXT NOT NULL, shows INTEGER NOT NULL);
    INSERT INTO facet (kind, value, shows) VALUES
      ('language', 'en', 100),
      ('language', '#', 11),
      ('language', 'en-gb', 25),
      ('language', '?', 1),
      ('language', '!!', 3),
      ('language', 'fr', 10),
      ('category', 'history', 50);
  `);
  return new CatalogQueries(db);
}

describe('hasLanguageLetters', () => {
  it('rejects punctuation, digits, and combining-mark-only strings', () => {
    for (const bad of ['', '   ', '?', '#', '!!', '---', '123', '\u0301']) {
      expect(hasLanguageLetters(bad)).toBe(false);
    }
  });

  it('accepts ISO codes, regional tags, and native language names', () => {
    for (const good of ['en', 'eng', 'EN_GB', 'fr', 'français', '日本語', 'العربية']) {
      expect(hasLanguageLetters(good)).toBe(true);
    }
    expect(normalizeLanguage('eng')).toBe('en');
    expect(normalizeLanguage('EN_GB')).toBe('en-gb');
    expect(normalizeLanguage('日本語')).toBe('ja');
  });
});

describe('CatalogQueries.facets language filtering', () => {
  it('filters malformed publisher language facets before counting and paging', () => {
    const queries = createStoreWithMalformedLanguages();
    const page1 = queries.facets('language', { limit: 2, offset: 0 });
    expect(page1.total).toBe(3);
    expect(page1.rows).toEqual([
      { value: 'en', shows: 100 },
      { value: 'en-gb', shows: 25 },
    ]);

    const page2 = queries.facets('language', { limit: 2, offset: 2 });
    expect(page2.total).toBe(3);
    expect(page2.rows).toEqual([{ value: 'fr', shows: 10 }]);

    const pastEnd = queries.facets('language', { limit: 2, offset: 3 });
    expect(pastEnd.total).toBe(3);
    expect(pastEnd.rows).toEqual([]);
  });
});
