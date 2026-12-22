/**
 * @fileoverview Tools called the way a client calls them, over the shared catalog service, with
 * what the handler logged beside each answer. A failure is checked on both surfaces. The test file
 * mocks `node:worker_threads` as `catalog-workers.ts` says.
 * @module tests/helpers/tool-calls
 */

import type { AnyToolDefinition, z } from '@cyanheads/mcp-ts-core';
import {
  type MockContextLogger,
  type RunToolContractOptions,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, expect, onTestFinished } from 'vitest';
import { getCatalogService, initCatalogService } from '@/services/catalog/catalog-service.js';
import { type Block, readMarkdown } from './markdown.js';
import { installStore, type SmallStoreOptions } from './small-store.js';
import { temporaryDirectory } from './temporary-directory.js';

/** Starts the shared service over a new store, until the test ends. */
export async function serveCatalog(options: SmallStoreOptions): Promise<void> {
  const dataDir = temporaryDirectory();
  await installStore(dataDir, options);
  serveDirectory(dataDir);
}

/**
 * Serves one catalog to every test of the `describe` this is called in, since each start costs a
 * store and a thread. A test that needs its own stands outside and calls {@link serveCatalog}.
 */
export function serveTogether(options: SmallStoreOptions): void {
  beforeAll(async () => {
    const dataDir = temporaryDirectory(afterAll);
    await installStore(dataDir, options);
    initCatalogService({ dataDir });
    afterAll(() => getCatalogService().close());
  });
}

/** Serves a data directory as it is, one without a catalog included, until the test ends. */
export function serveDirectory(dataDir: string): void {
  initCatalogService({ dataDir });
  onTestFinished(() => getCatalogService().close());
}

type Logged = MockContextLogger['calls'];

/** Runs the real handler, and keeps the calls it makes to `ctx.log`. */
export async function runCall<Tool extends AnyToolDefinition>(
  tool: Tool,
  input: z.input<Tool['input']>,
  options?: RunToolContractOptions,
) {
  let logged: Logged = [];
  const recorded = {
    ...tool,
    handler: (...[args, ctx]: Parameters<Tool['handler']>) => {
      logged = (ctx.log as MockContextLogger).calls;
      return tool.handler(args, ctx);
    },
  } as Tool;
  const { content, isError, structuredContent } = await runToolContract(recorded, input, options);
  const text = content.map((block) => (block.type === 'text' ? block.text : '')).join('\n\n');
  return { isError: isError === true, logged, structuredContent, text };
}

export interface ToolResult<Tool extends AnyToolDefinition> {
  logged: Logged;
  /** `structuredContent`, notice included. The contract runner has checked it against the output schema. */
  structured: z.output<Tool['output']> & { notice?: string };
  /** `content[]` as one Markdown text. */
  text: string;
}

/** A successful call. Parsing `content[]` costs a process under Node, so that is left to {@link blocksOf}. */
export async function runTool<Tool extends AnyToolDefinition>(
  tool: Tool,
  input: z.input<Tool['input']>,
): Promise<ToolResult<Tool>> {
  const { isError, logged, structuredContent, text } = await runCall(tool, input);
  if (isError) throw new Error(`${tool.name} failed: ${text}`);
  return { logged, structured: structuredContent as ToolResult<Tool>['structured'], text };
}

export const blocksOf = ({ text }: { text: string }): Block[] => readMarkdown(text);

export interface ToolFailure {
  code: number;
  data: Record<string, unknown> & { reason: string; recovery: { hint: string } };
  logged: Logged;
  message: string;
  text: string;
}

/** What `structuredContent` says of a failure. Arguments the schema rejects have no reason. */
interface SaidFailure {
  code: number;
  data?: Record<string, unknown> & {
    reason?: string;
    recovery?: { hint: string };
    retryable?: boolean;
  };
  message: string;
}

/**
 * A failed call of any kind. Checks that a reader of `content[]` alone gets the message and, where
 * `structuredContent` has them, the recovery hint, the reason and whether to retry.
 */
export async function failCall<Tool extends AnyToolDefinition>(
  tool: Tool,
  input: z.input<Tool['input']>,
  options?: RunToolContractOptions,
) {
  const { isError, logged, structuredContent, text } = await runCall(tool, input, options);
  if (!isError) throw new Error(`${tool.name} succeeded: ${text.slice(0, 200)}`);
  const { error } = structuredContent as { error: SaidFailure };
  const lines = readMarkdown(text).flatMap((block) =>
    block.kind === 'paragraph' ? block.lines.map((line) => line.text) : [],
  );
  const said = lines.join('\n');
  const { reason, recovery, retryable } = error.data ?? {};
  expect(said).toContain(error.message);
  if (recovery) expect(said).toContain(recovery.hint);
  if (reason !== undefined) {
    const again = retryable === undefined ? '' : ` · ${retryable ? '' : 'not '}retryable`;
    expect(lines.at(-1)).toBe(`(reason ${reason}${again})`);
    expect(/\bretryable\b/.test(said)).toBe(retryable !== undefined);
    expect(/\bnot retryable\b/.test(said)).toBe(retryable === false);
  }
  return { ...error, logged, text };
}

/** A failed call that names a reason and says how to recover, as every declared failure does. */
export async function failTool<Tool extends AnyToolDefinition>(
  tool: Tool,
  input: z.input<Tool['input']>,
): Promise<ToolFailure> {
  const failure = await failCall(tool, input);
  expect(failure.data?.reason).toEqual(expect.any(String));
  expect(failure.data?.recovery?.hint).toEqual(expect.any(String));
  return failure as ToolFailure;
}

/** The reasons a tool declares, for a test that covers each of them. */
export const reasonsOf = (tool: AnyToolDefinition) =>
  (tool.errors ?? []).map(({ reason }) => reason).toSorted();
