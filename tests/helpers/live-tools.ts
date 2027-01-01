/**
 * @fileoverview The tools that read publishers' feeds, called the way a client calls them and
 * read back on both surfaces, over a small catalog and a fake network. With it, what the tests
 * write those feeds and transcripts from. The test file mocks `node:worker_threads` with
 * `withCatalogAndFeedWorkers`.
 * @module tests/helpers/live-tools
 */

import { inspect } from 'node:util';
import type { AnyToolDefinition, z } from '@cyanheads/mcp-ts-core';
import type { RunToolContractOptions } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, expect, onTestFinished, vi } from 'vitest';
import { getCatalogService, initCatalogService } from '@/services/catalog/catalog-service.js';
import { catalogWorkers } from './catalog-workers.js';
import { type Deadline, fakeDeadlines } from './deadlines.js';
import { type ServedFeeds, serveFeeds } from './feed-service.js';
import { rss } from './feeds.js';
import { type Block, readMarkdown } from './markdown.js';
import type { Reply } from './publisher-host.js';
import { installStore } from './small-store.js';
import { type SourceShow, sourceShow } from './source-catalog.js';
import { temporaryDirectory } from './temporary-directory.js';
import { failCall, runCall, serveCatalog } from './tool-calls.js';

// Calls

interface Answer<Tool extends AnyToolDefinition> {
  /** `content[]` as a Markdown parser reads it, without the notice. */
  blocks: Block[];
  /** Everything the handler passed to `ctx.log`, written out. */
  logged: string;
  /** The same on both surfaces, which {@link ask} checks. */
  notice: string | undefined;
  structured: z.output<Tool['output']>;
}

/** What a failed call says, the same on both surfaces. */
interface Failure {
  code: number;
  hint: string | undefined;
  logged: string;
  message: string;
  reason: string | undefined;
  /** Absent when the error does not say. */
  retryable: boolean | undefined;
}

const written = (logged: unknown) =>
  inspect(logged, { depth: null, maxArrayLength: null, maxStringLength: null });

/** A call that succeeds. */
export async function ask<Tool extends AnyToolDefinition>(
  tool: Tool,
  input: z.input<Tool['input']>,
  options?: RunToolContractOptions,
): Promise<Answer<Tool>> {
  const { isError, logged, structuredContent, text } = await runCall(tool, input, options);
  if (isError) throw new Error(`${tool.name} failed: ${text}`);
  const { notice } = structuredContent as { notice?: string };
  const all = readMarkdown(text);
  const quotes = all.flatMap((block) => (block.kind === 'quote' ? block.lines : []));
  expect(quotes.map((line) => line.text)).toEqual(notice === undefined ? [] : [notice]);
  return {
    blocks: all.filter(({ kind }) => kind !== 'quote'),
    logged: written(logged),
    notice,
    structured: tool.output.parse(structuredContent) as z.output<Tool['output']>,
  };
}

/** A call that fails. */
export async function askInVain<Tool extends AnyToolDefinition>(
  tool: Tool,
  input: z.input<Tool['input']>,
  options?: RunToolContractOptions,
): Promise<Failure> {
  const { code, data, logged, message } = await failCall(tool, input, options);
  const { reason, recovery, retryable } = data ?? {};
  return { code, hint: recovery?.hint, logged: written(logged), message, reason, retryable };
}

/** The three codes these tools fail with. */
export const SERVICE_UNAVAILABLE = -32_000;
export const TIMEOUT = -32_004;
export const VALIDATION_ERROR = -32_007;
/** Arguments the input schema rejects. */
export const INVALID_PARAMS = -32_602;

// A catalog and its feeds

export const feedUrl = (feedId: number) => `https://show-${feedId}.example/feed`;

/** Shows by feed ID, with what the catalog says of each beyond its feed's address. */
type Shows = Readonly<Record<number, Partial<SourceShow>>>;
/** What each show's feed replies: once each, the last from then on. */
type Feeds = Readonly<Record<number, Reply | readonly [Reply, ...Reply[]]>>;

export interface ServedShows extends ServedFeeds {
  /** Every deadline of a call or a catalog query, which passes only when a test says so. */
  deadlines: Deadline[];
}

/** Every show has a host of its own. */
const storeOf = (feedIds: readonly number[], shows: Shows) => ({
  shows: feedIds.map((id) => sourceShow({ id, url: feedUrl(id), ...shows[id] })),
});

let sharedDirectory: string | undefined;

/** The shows of {@link shareCatalog}. */
export const SHARED_SHOWS = Array.from({ length: 30 }, (_, index) => 7_001 + index);

/**
 * One catalog for all tests of a file, with the feed IDs 7001 to 7030. A test publishes the feeds
 * of the shows it needs with {@link serveShows}.
 */
export function shareCatalog(shows: Shows = {}, deadFeeds?: string): void {
  const dataDir = temporaryDirectory(afterAll);
  sharedDirectory = dataDir;
  beforeAll(async () => {
    await installStore(dataDir, {
      ...storeOf(SHARED_SHOWS, shows),
      ...(deadFeeds && { deadFeeds }),
    });
    initCatalogService({ dataDir });
  });
  afterAll(() => getCatalogService().close());
}

/** Publishes these feeds. The catalog is the one the file shares. */
export function serveShows(feeds: Feeds): ServedShows {
  /** On a busy machine a real deadline would pass in the middle of a test. */
  const deadlines = fakeDeadlines();
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const served = serveFeeds();
  for (const [id, reply] of Object.entries(feeds)) {
    const replies = (Array.isArray(reply) ? reply : [reply]) as [Reply, ...Reply[]];
    served.host.serve(feedUrl(Number(id)), ...replies);
  }
  return { ...served, deadlines };
}

/** The same over a catalog of the test's own, for modules that were loaded anew. */
export async function serveOwnShows(feeds: Feeds, shows: Shows = {}): Promise<ServedShows> {
  await serveCatalog(storeOf(Object.keys(feeds).map(Number), shows));
  return serveShows(feeds);
}

/** A server that no catalog was built for, until the test ends. */
export async function serveNoCatalog(): Promise<void> {
  await getCatalogService().close();
  initCatalogService({ dataDir: temporaryDirectory() });
  onTestFinished(async () => {
    await getCatalogService().close();
    if (sharedDirectory) initCatalogService({ dataDir: sharedDirectory });
  });
  serveShows({});
}

/** Lets the catalog's ten seconds pass while its worker holds the first question of `call`. */
export async function outlastCatalog<Result>(
  { deadlines }: ServedShows,
  call: () => Promise<Result>,
): Promise<Result> {
  onTestFinished(() => catalogWorkers.reset());
  catalogWorkers.hold('request');
  const calling = call();
  await catalogWorkers.held(1);
  deadlines.find(({ ms }) => ms === 10_000)?.pass();
  const result = await calling;
  catalogWorkers.release();
  return result;
}

/** Holds the reply of this address while `call` runs, until the ten seconds of that request are over. */
export async function outlastRequest<Result>(
  { host, timers }: ServedShows,
  url: string,
  call: () => Promise<Result>,
): Promise<Result> {
  host.hold(url);
  const calling = call();
  await host.arrived(1, url);
  /** Two are this request's own. Any other belongs to a file that is being read, and may finish. */
  while (timers.running > 2) await new Promise((resolve) => setImmediate(resolve));
  timers.passLimit();
  return calling;
}

/** Holds the reply of this address while `call` runs, until the thirty seconds of the call are over. */
export async function outlastCall<Result>(
  { deadlines, host }: ServedShows,
  url: string,
  call: () => Promise<Result>,
): Promise<Result> {
  host.hold(url);
  const calling = call();
  await host.arrived(1, url);
  deadlines.find(({ ms }) => ms === 30_000)?.pass();
  return calling;
}

/** A feed of one episode, `g1`. */
export const smallFeed = (title: string) =>
  rss(`<title>${title}</title>${item('g1', { day: '2024-01-10' })}`);

/** A reply that says it is larger than any file this server reads. */
export const TOO_LARGE: Reply = { headers: { 'content-length': '60000000' } };

// What publishers write

/** Text as it stands in an element or an attribute. */
export const xml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

/** An item. `day` is the UTC day it came out, at noon. */
export function item(guid: string, options: { day?: string; rest?: string; title?: string } = {}) {
  const { day, rest = '', title } = options;
  return [
    `<item><guid>${xml(guid)}</guid>`,
    ...(title === undefined ? [] : [`<title>${xml(title)}</title>`]),
    ...(day === undefined
      ? []
      : [`<pubDate>${new Date(`${day}T12:00:00Z`).toUTCString()}</pubDate>`]),
    `${rest}</item>`,
  ].join('');
}

/** A link to a transcript file, with what the feed declares of it. */
export function transcriptLink(url: string, type?: string, language?: string): string {
  const declared = [
    ...(type === undefined ? [] : [` type="${xml(type)}"`]),
    ...(language === undefined ? [] : [` language="${xml(language)}"`]),
  ];
  return `<podcast:transcript url="${xml(url)}"${declared.join('')}/>`;
}

/**
 * A WebVTT file of these cues, ten seconds each. A change of voice begins a new passage, so with
 * two voices taking turns every cue is one.
 */
export function vtt(...cues: readonly (readonly [voice: string, text: string])[]): string {
  const clock = (seconds: number) => new Date(seconds * 1_000).toISOString().slice(11, 23);
  const written = cues.map(
    ([voice, text], index) =>
      `${clock(index * 10)} --> ${clock(index * 10 + 10)}\n<v ${xml(voice)}>${xml(text)}`,
  );
  return ['WEBVTT', ...written].join('\n\n');
}

/** Texts that would run as Markdown or HTML, break out of a table cell or a fence, or vanish. */
export const HOSTILE = [
  '*one* _two_ `three` <b>four</b> [five](https://x.example) | six \\| seven\\',
  '# A heading',
  '1. A numbered item',
  '- An item',
  '> A quote',
  '```` a fence',
  '===',
  'a | b || c',
  '![An image](https://i.example/pixel.gif)',
  '<script>alert(1)</script> & <img src=x onerror=alert(2)>',
  '~~struck~~ **bold** __bold__',
  'ends in a backslash\\',
  '`',
  '`````',
  '|---|---|',
] as const;
