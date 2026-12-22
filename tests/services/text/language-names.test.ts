/**
 * @fileoverview Language values in one form. A store holds what this gives, so the forms are fixed.
 * @module tests/services/text/language-names.test
 */

import { describe, expect, it } from 'vitest';
import { baseLanguage, normalizeLanguage } from '@/services/text/language-names.js';
import { expectLinearCost } from '../../helpers/growth.js';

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

  it('is no name when it is longer than any', () => {
    expect(normalizeLanguage(`English${' '.repeat(50)}`)).toBe('en');
    const long = `english${'!'.repeat(100)}`;
    expect(normalizeLanguage(long)).toBe(long);
  });

  it('costs in proportion to its length', () => {
    expectLinearCost((size) => `x${'\u0301\u0323'.repeat(size)}`, normalizeLanguage, 100);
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
});
