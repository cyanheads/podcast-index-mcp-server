/**
 * @fileoverview Tool calls as a client sees them, with what the handler logged beside them: a
 * success with its notice, and a failure once both surfaces have been checked against each other.
 * @module tests/helpers/tool-calls
 */

import type { AnyToolDefinition, z } from '@cyanheads/mcp-ts-core';
import { type MockContextLogger, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, expect, onTestFinished } from 'vitest';
import { getCatalogService, initCatalogService } from '@/services/catalog/catalog-service.js';
import { type Block, readMarkdown } from './markdown.js';
import { installStore, type SmallStoreOptions } from './small-store.js';
import { temporaryDirectory } from './temporary-directory.js';

/**
 * Serves one catalog to every test of the `describe` this is called in, since each start costs a
 * store and a thread. A test that needs its own stands outside and calls `serveCatalog`.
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
async function run<Tool extends AnyToolDefinition>(tool: Tool, input: z.input<Tool['input']>) {
  let logged: Logged = [];
  const recorded: AnyToolDefinition = {
    ...tool,
    handler: (args, ctx) => {
      logged = (ctx.log as MockContextLogger).calls;
      return tool.handler(args, ctx);
    },
  };
  const { content, isError, structuredContent } = await runToolContract(recorded, input);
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
  const { isError, logged, structuredContent, text } = await run(tool, input);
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

/**
 * A failed call. Checks that a reader of `content[]` alone gets the message, the reason, the
 * recovery hint and whether to retry, all as `structuredContent` has them.
 */
export async function failTool<Tool extends AnyToolDefinition>(
  tool: Tool,
  input: z.input<Tool['input']>,
): Promise<ToolFailure> {
  const { isError, logged, structuredContent, text } = await run(tool, input);
  if (!isError) throw new Error(`${tool.name} succeeded: ${text.slice(0, 200)}`);
  const { error } = structuredContent as { error: Omit<ToolFailure, 'logged' | 'text'> };
  const said = readMarkdown(text)
    .flatMap((block) => ('lines' in block ? block.lines.map((line) => line.text) : []))
    .join('\n');
  expect(said).toContain(error.message);
  expect(said).toContain(error.data.recovery.hint);
  expect(said).toContain(`reason ${error.data.reason}`);
  expect(/\bretryable\b/.test(said)).toBe(error.data.retryable !== undefined);
  expect(/\bnot retryable\b/.test(said)).toBe(error.data.retryable === false);
  return { ...error, logged, text };
}

/** The reasons a tool declares, for a test that covers each of them. */
export const reasonsOf = (tool: AnyToolDefinition) =>
  (tool.errors ?? []).map(({ reason }) => reason).toSorted();
