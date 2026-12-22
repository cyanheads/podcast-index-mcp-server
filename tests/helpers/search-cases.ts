/**
 * @fileoverview Searches over the made-up shows, each as the server is asked for it and as the
 * rule it stands for, written out by hand for the model.
 * @module tests/helpers/search-cases
 */

import { type ModelRow, type ModelTerms, NEW_YEAR } from './catalog-model.js';
import type { SearchOptions } from './open-catalog.js';

export interface QueryCase {
  query?: string;
  terms: ModelTerms;
}

export const QUERIES: readonly QueryCase[] = [
  { terms: {} },
  { query: 'hive hour', terms: { all: [['hive'], ['hour']], title: 'hive hour' } },
  { query: '"Hivé Hour!"', terms: { all: [['hive hour']], title: 'hive hour' } },
  { query: 'Hive', terms: { all: [['hive']], title: 'hive' } },
  { query: 'field notes', terms: { all: [['field'], ['notes']], title: 'field notes' } },
  { query: 'keepers', terms: { all: [['keepers']], title: 'keepers' } },
  { query: '"keeper s"', terms: { all: [['keeper s']], title: 'keeper s' } },
  {
    query: 'honey OR mirror field OR hive',
    terms: {
      all: [
        ['honey', 'mirror'],
        ['field', 'hive'],
      ],
    },
  },
  { query: '-hive', terms: { none: ['hive'] } },
  {
    query: 'studio -"meadow studio" -hour',
    terms: { all: [['studio']], none: ['meadow studio', 'hour'] },
  },
];

export interface FilterCase {
  keeps: (row: ModelRow) => boolean;
  name: string;
  options: SearchOptions;
}

const DAY = 86_400;
const isIn = ({ show }: ModelRow, category: string) => show.categories.includes(category);

/** One of each filter. */
export const FILTERS = {
  category: {
    options: { categories: ['ARTS'] },
    keeps: (row) => isIn(row, 'Arts'),
  },
  categories: {
    options: { categories: ['Society & Culture', 'technology'] },
    keeps: (row) => (isIn(row, 'Society') && isIn(row, 'Culture')) || isIn(row, 'Technology'),
  },
  excludedCategories: {
    options: { excludeCategories: ['science', 'Tech-News'] },
    keeps: (row) => !isIn(row, 'Science') && !isIn(row, 'Tech News'),
  },
  language: {
    options: { languages: ['en'] },
    // Whatever stands around it: `en-us, e` and `["en-us"` are English too.
    keeps: ({ show }) => /^[^a-z]*en(?![a-z])/.test(show.language ?? ''),
  },
  languages: {
    options: { languages: ['en_US', 'fr-FR'] },
    keeps: ({ show }) => show.language === 'en-us' || show.language === 'fr-fr',
  },
  publishedSince: {
    options: { publishedSince: NEW_YEAR + 20 * DAY },
    keeps: ({ newest }) => newest >= NEW_YEAR + 20 * DAY,
  },
  addedSince: {
    options: { addedSince: NEW_YEAR - 2_000 * DAY + 500 },
    keeps: ({ added }) => added >= NEW_YEAR - 2_000 * DAY + 500,
  },
  minEpisodes: {
    options: { minEpisodes: 30 },
    keeps: ({ show }) => show.episode_count >= 30,
  },
  excludeExplicit: {
    options: { excludeExplicit: true },
    keeps: ({ show }) => !show.explicit,
  },
} as const satisfies Record<string, Omit<FilterCase, 'name'>>;
export type FilterName = keyof typeof FILTERS;

/** Several filters in one search: a show has to pass them all. */
export function combine(names: readonly FilterName[]): FilterCase {
  return {
    name: names.join(' + ') || 'no filter',
    options: Object.assign({}, ...names.map((name) => FILTERS[name].options)),
    keeps: (row) => names.every((name) => FILTERS[name].keeps(row)),
  };
}
