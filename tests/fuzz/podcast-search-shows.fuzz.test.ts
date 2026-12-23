/**
 * @fileoverview Random searches through `podcast_search_shows`, each compared with the model of
 * the made-up catalog: which shows, in what order, on which page, and what a zero is put down to.
 * @module tests/fuzz/podcast-search-shows.fuzz.test
 */

import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { podcastSearchShows } from '@/mcp-server/tools/definitions/podcast-search-shows.tool.js';
import { CatalogModel } from '../helpers/catalog-model.js';
import { combine, type FilterName, QUERIES } from '../helpers/search-cases.js';
import { SOURCE_SHOWS } from '../helpers/source-catalog.js';
import { runTool, serveTogether } from '../helpers/tool-calls.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/catalog-workers.js')).withCatalogWorkers(await original()),
);

type Input = Parameters<typeof runTool<typeof podcastSearchShows>>[1];

/** The filters of `search-cases.ts` as a caller writes them. */
const INPUTS: Record<FilterName, Input> = {
  category: { categories: ['ARTS'] },
  categories: { categories: ['Society & Culture', 'technology'] },
  excludedCategories: { exclude_categories: ['science', 'Tech-News'] },
  language: { languages: ['en'] },
  languages: { languages: ['en_US', 'fr-FR'] },
  publishedSince: { published_since: '2026-01-21' },
  addedSince: { added_since: '2020-07-11T00:08:20Z' },
  minEpisodes: { min_episodes: 30 },
  excludeExplicit: { exclude_explicit: true },
};
const nameOf = (filter: FilterName) => Object.keys(INPUTS[filter])[0];

/** At most one of the two filters that fill `categories`, and of the two that fill `languages`. */
const filters = fc
  .tuple(
    fc.subarray(['category', 'categories'] as const, { maxLength: 1 }),
    fc.subarray(['language', 'languages'] as const, { maxLength: 1 }),
    fc.subarray([
      'excludedCategories',
      'publishedSince',
      'addedSince',
      'minEpisodes',
      'excludeExplicit',
    ] as const),
  )
  .map((names): FilterName[] => names.flat());

describe('a random search', () => {
  serveTogether({ shows: SOURCE_SHOWS });
  const model = new CatalogModel({ shows: SOURCE_SHOWS });

  it('finds what the model finds', async () => {
    const seen = { firstPages: 0, laterPages: 0, pastEnd: 0, zeros: 0 };
    const searches = fc.record({
      filters,
      limit: fc.integer({ min: 1, max: 60 }),
      // Small ones start a page among the titles that are put first.
      offset: fc.oneof(
        fc.constant(0),
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 7, max: 120 }),
      ),
      query: fc.constantFrom(...QUERIES),
      searchIn: fc.constantFrom('all', 'title', 'author'),
      sort: fc.constantFrom('best', 'newest_episode', 'recently_added', 'most_recommended'),
    });
    await fc.assert(
      fc.asyncProperty(searches, async ({ filters, limit, offset, query, searchIn, sort }) => {
        const { structured } = await runTool(podcastSearchShows, {
          ...Object.assign({}, ...filters.map((filter) => INPUTS[filter])),
          ...(query.query !== undefined && { query: query.query }),
          limit,
          offset,
          search_in: searchIn,
          sort,
        });
        const found = (names: readonly FilterName[]) =>
          model.search({ keeps: combine(names).keeps, searchIn, sort, terms: query.terms });
        const matches = found(filters);
        const page = matches.slice(offset, offset + limit);
        const end = offset + page.length;

        expect(structured.total).toBe(matches.length);
        expect(structured.shows).toEqual(page.map((id) => model.row(id).show));
        expect(structured.next_offset).toBe(
          page.length > 0 && end < matches.length ? end : undefined,
        );
        /** The first page of a search by that date says which shows it can leave out. */
        const warns = offset === 0 && filters.includes('publishedSince');
        expect(structured.notice === undefined).toBe(page.length > 0 && !warns);
        expect(structured.no_match === undefined).toBe(matches.length > 0);
        for (const filter of matches.length === 0 ? filters : []) {
          expect(structured.no_match?.without_filter).toContainEqual({
            filter: nameOf(filter),
            matches: found(filters.filter((other) => other !== filter)).length,
          });
        }

        if (matches.length === 0) seen.zeros++;
        else if (page.length === 0) seen.pastEnd++;
        else if (offset === 0) seen.firstPages++;
        else seen.laterPages++;
      }),
      { numRuns: 150, seed: 20_261_222 },
    );
    // Each kind of answer came up, or the comparison would say little.
    for (const [kind, count] of Object.entries(seen)) expect(count, kind).toBeGreaterThan(3);
  });
});
