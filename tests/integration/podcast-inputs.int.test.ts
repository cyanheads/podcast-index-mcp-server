/**
 * @fileoverview Optional arguments from form clients and whole-second boundaries shared by tools.
 * @module tests/integration/podcast-inputs.int.test
 */

import type { AnyToolDefinition } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { expect, it, vi } from 'vitest';
import { podcastGetEpisodes } from '@/mcp-server/tools/definitions/podcast-get-episodes.tool.js';
import { podcastGetRelatedShows } from '@/mcp-server/tools/definitions/podcast-get-related-shows.tool.js';
import { podcastGetShows } from '@/mcp-server/tools/definitions/podcast-get-shows.tool.js';
import { podcastGetTranscript } from '@/mcp-server/tools/definitions/podcast-get-transcript.tool.js';
import { podcastListEpisodes } from '@/mcp-server/tools/definitions/podcast-list-episodes.tool.js';
import { podcastListReference } from '@/mcp-server/tools/definitions/podcast-list-reference.tool.js';
import { podcastSearchShows } from '@/mcp-server/tools/definitions/podcast-search-shows.tool.js';
import { podcastSearchTranscripts } from '@/mcp-server/tools/definitions/podcast-search-transcripts.tool.js';
import { rss } from '../helpers/feeds.js';
import { item, serveShows, shareCatalog, transcriptLink, vtt } from '../helpers/live-tools.js';
import { failTool, runTool } from '../helpers/tool-calls.js';

vi.mock('node:worker_threads', async (original) =>
  (await import('../helpers/feed-workers.js')).withCatalogAndFeedWorkers(await original()),
);

shareCatalog({
  7001: { title: 'Beekeeping', createdOn: 1_767_225_600, newestItemPubdate: 1_767_225_600 },
});

const shows = ['7001'];
const episode = '7001/g1';
const transcript = 'https://t.example/one.vtt';
const feed = rss(item('g1', { day: '2026-01-01', rest: transcriptLink(transcript, 'text/vtt') }));

const forms: [AnyToolDefinition, Record<string, unknown>, string[]][] = [
  [
    podcastSearchShows,
    { query: 'beekeeping' },
    [
      'search_in',
      'categories',
      'exclude_categories',
      'languages',
      'min_episodes',
      'exclude_explicit',
      'sort',
      'limit',
      'offset',
    ],
  ],
  [podcastGetShows, { shows }, ['feed_details', 'other_offset']],
  [podcastGetRelatedShows, { shows }, ['limit', 'offset']],
  [
    podcastListEpisodes,
    { shows },
    ['season', 'number', 'type', 'has_transcript', 'order', 'limit', 'offset', 'full_count'],
  ],
  [podcastGetEpisodes, { episodes: [episode] }, ['include_chapters']],
  [
    podcastSearchTranscripts,
    { episodes: [episode], query: 'bees' },
    ['matches_per_episode', 'match_offset'],
  ],
  [podcastGetTranscript, { episode }, ['from_s', 'limit', 'offset']],
  [podcastListReference, { topic: 'categories' }, ['limit', 'offset']],
];

for (const [tool, input, fields] of forms) {
  it(`${tool.name} treats empty optional controls as omitted, separately and together`, async () => {
    serveShows({ 7001: feed }).host.serve(transcript, vtt(['Host', 'Bees and honey']));
    const omitted = await runToolContract(tool, input);
    expect(omitted.isError, JSON.stringify(omitted.structuredContent)).not.toBe(true);
    for (const names of [...fields.map((field) => [field]), fields]) {
      const blank = Object.fromEntries(names.map((field) => [field, '']));
      const sent = await runToolContract(tool, { ...input, ...blank });
      expect(sent.structuredContent, names.join(', ')).toEqual(omitted.structuredContent);
      expect(sent.content).toEqual(omitted.content);
    }
  });
}

it('still rejects blank required and invalid nonblank choices', async () => {
  const invalid: [AnyToolDefinition, Record<string, unknown>][] = [
    [podcastListReference, { topic: '' }],
    [podcastListEpisodes, { shows, number: -1 }],
    [podcastListEpisodes, { shows, number: 'abc' }],
    [podcastSearchShows, { sort: 'random' }],
    [podcastSearchTranscripts, { episodes: [episode], query: 'bees', match_offset: -1 }],
    [podcastSearchTranscripts, { episodes: [episode], query: 'bees', match_offset: 0.5 }],
  ];
  for (const [tool, input] of invalid) {
    const result = await runToolContract(tool, input);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { code: -32602 } });
  }
});

it('rejects punctuation-only transcript languages before lookup', async () => {
  const { host } = serveShows({ 7001: feed });
  for (const language of ['!!', ' — ', '🌐', '#?']) {
    for (const error of [
      await failTool(podcastGetTranscript, { episode, language }),
      await failTool(podcastSearchTranscripts, { episodes: [episode], language, query: 'bees' }),
    ]) {
      expect(error.code).toBe(-32007);
      expect(error.data.reason).toBe('invalid_language');
      expect(error.message).toMatch(/language.*en/);
    }
  }
  expect(host.count).toBe(0);
});

it('reports publisher tags verbatim but suggests only usable transcript choices', async () => {
  const invalid = transcriptLink(transcript, 'text/vtt', '!!');
  const valid = transcriptLink('https://t.example/other.vtt', 'text/vtt', 'de');
  serveShows({ 7001: rss(item('g1', { rest: invalid }) + item('g2', { rest: invalid + valid })) });
  for (const id of ['7001/g1', '7001/g2']) {
    const get = await runTool(podcastGetTranscript, { episode: id, language: 'fr' });
    const search = await runTool(podcastSearchTranscripts, {
      episodes: [id],
      language: 'fr',
      query: 'bees',
    });
    for (const row of [get.structured, search.structured.results[0]]) {
      expect(row?.available_languages).toContain('!!');
      expect(row?.guidance).not.toContain('!!');
      expect(row?.guidance).toMatch(/without language/);
      if (id === '7001/g2') expect(row?.guidance).toContain('de');
    }
  }
});

it('compares whole-second catalog values to both lower bounds', async () => {
  for (const field of ['added_since', 'published_since']) {
    for (const [fraction, total] of [
      ['000', 1],
      ['000000001', 0],
    ] as const) {
      const result = await runTool(podcastSearchShows, {
        query: 'Beekeeping',
        [field]: `2025-12-31T19:00:00.${fraction}-05:00`,
      });
      expect(result.structured.total, field).toBe(total);
      expect(result.text).toContain(`${total} show`);
    }
  }
});

it('distinguishes a valid empty interval from reversed instants before rounding', async () => {
  serveShows({ 7001: feed });
  const start = '2026-01-01T12:00:00.00001Z';
  const end = '2026-01-01T13:00:00.00002+01:00';
  for (const [since, until, total] of [
    ['2026-01-01T12:00:00.000Z', end, 1],
    [start, end, 0],
    [start, start, 0],
    ['2026-01-01T23:59:59.999Z', '2026-01-01', 0],
  ] as const) {
    const result = await runTool(podcastListEpisodes, { shows, since, until });
    expect(result.structured.total, since).toBe(total);
    expect(result.text).toContain(`${total} episode`);
  }
  const error = await failTool(podcastListEpisodes, { shows, since: end, until: start });
  expect(error.data.reason).toBe('invalid_date');
});
