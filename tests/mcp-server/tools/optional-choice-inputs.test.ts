/**
 * @fileoverview Tests that blank optional choice inputs fall back to their defaults/omission
 * without changing the advertised JSON Schema in tools/list.
 * @module tests/mcp-server/tools/optional-choice-inputs.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { describe, expect, it } from 'vitest';
import { podcastListEpisodes } from '@/mcp-server/tools/definitions/podcast-list-episodes.tool.js';
import { podcastListReference } from '@/mcp-server/tools/definitions/podcast-list-reference.tool.js';
import { podcastSearchShows } from '@/mcp-server/tools/definitions/podcast-search-shows.tool.js';

describe('blank optional choice inputs', () => {
  it('treats blank and whitespace-only sort and search_in as their defaults in podcast_search_shows', () => {
    const omitted = podcastSearchShows.input.parse({ query: 'beekeeping' });
    const blank = podcastSearchShows.input.parse({
      query: 'beekeeping',
      sort: '',
      search_in: '   ',
    });
    expect(blank.sort).toBe('best');
    expect(blank.search_in).toBe('all');
    expect(blank).toEqual(omitted);

    const chosen = podcastSearchShows.input.parse({
      query: 'beekeeping',
      sort: 'most_recommended',
      search_in: 'title',
    });
    expect(chosen.sort).toBe('most_recommended');
    expect(chosen.search_in).toBe('title');

    expect(
      podcastSearchShows.input.safeParse({ query: 'beekeeping', sort: 'unknown' }).success,
    ).toBe(false);
    expect(
      podcastSearchShows.input.safeParse({ query: 'beekeeping', search_in: 'body' }).success,
    ).toBe(false);
  });

  it('treats blank and whitespace-only order and type as default/omitted in podcast_list_episodes', () => {
    const omitted = podcastListEpisodes.input.parse({ shows: ['7116756'] });
    const blank = podcastListEpisodes.input.parse({
      shows: ['7116756'],
      order: '',
      type: '  \t ',
    });
    expect(blank.order).toBe('newest');
    expect(blank.type).toBeUndefined();
    expect(blank).toEqual(omitted);

    const chosen = podcastListEpisodes.input.parse({
      shows: ['7116756'],
      order: 'oldest',
      type: 'trailer',
    });
    expect(chosen.order).toBe('oldest');
    expect(chosen.type).toBe('trailer');

    expect(
      podcastListEpisodes.input.safeParse({ shows: ['7116756'], order: 'random' }).success,
    ).toBe(false);
    expect(podcastListEpisodes.input.safeParse({ shows: ['7116756'], type: 'clip' }).success).toBe(
      false,
    );
  });

  it('keeps required topic and numeric/boolean fields strict', () => {
    expect(podcastListReference.input.safeParse({ topic: '' }).success).toBe(false);
    expect(podcastListReference.input.safeParse({ topic: '   ' }).success).toBe(false);
    expect(
      podcastSearchShows.input.safeParse({ query: 'beekeeping', exclude_explicit: '' }).success,
    ).toBe(false);
    expect(podcastSearchShows.input.safeParse({ query: 'beekeeping', limit: '' }).success).toBe(
      false,
    );
    expect(podcastListEpisodes.input.safeParse({ shows: ['7116756'], season: '' }).success).toBe(
      false,
    );
    expect(
      podcastListEpisodes.input.safeParse({ shows: ['7116756'], has_transcript: '' }).success,
    ).toBe(false);
  });

  it('keeps the advertised enums and defaults unchanged in JSON Schema', () => {
    const searchSchema = z.toJSONSchema(podcastSearchShows.input, { io: 'input' }) as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(searchSchema.properties.search_in).toMatchObject({
      type: 'string',
      enum: ['all', 'title', 'author'],
      default: 'all',
    });
    expect(searchSchema.properties.sort).toMatchObject({
      type: 'string',
      enum: ['best', 'newest_episode', 'recently_added', 'most_recommended'],
      default: 'best',
    });

    const episodesSchema = z.toJSONSchema(podcastListEpisodes.input, { io: 'input' }) as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(episodesSchema.properties.type).toMatchObject({
      type: 'string',
      enum: ['full', 'trailer', 'bonus'],
    });
    expect(episodesSchema.properties.type?.default).toBeUndefined();
    expect(episodesSchema.properties.order).toMatchObject({
      type: 'string',
      enum: ['newest', 'oldest'],
      default: 'newest',
    });
  });
});
