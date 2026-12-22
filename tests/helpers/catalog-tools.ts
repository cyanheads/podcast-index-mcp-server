/**
 * @fileoverview A catalog tool called the way a client calls it, over the shared service and its
 * worker threads, and answered on both surfaces. The test file mocks `node:worker_threads` as
 * `catalog-workers.ts` says.
 * @module tests/helpers/catalog-tools
 */

import type { AnyToolDefinition, z } from '@cyanheads/mcp-ts-core';
import { type RunToolContractOptions, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { onTestFinished } from 'vitest';
import { getCatalogService, initCatalogService } from '@/services/catalog/catalog-service.js';
import { type Block, readMarkdown } from './markdown.js';
import { installStore, type SmallStoreOptions } from './small-store.js';
import { temporaryDirectory } from './temporary-directory.js';

/** Starts the shared service over a new store, until the test ends. */
export async function serveCatalog(options: SmallStoreOptions): Promise<void> {
  const dataDir = temporaryDirectory();
  await installStore(dataDir, options);
  initCatalogService({ dataDir });
  onTestFinished(() => getCatalogService().close());
}

/** A successful call: `content[]` as a Markdown parser reads it, and `structuredContent`. */
export async function callTool<Tool extends AnyToolDefinition>(
  tool: Tool,
  input: z.input<Tool['input']>,
  options?: RunToolContractOptions,
): Promise<{ blocks: Block[]; structured: z.output<Tool['output']> }> {
  const { content, isError, structuredContent } = await runToolContract(tool, input, options);
  const text = content.map((block) => (block.type === 'text' ? block.text : '')).join('\n\n');
  if (isError) throw new Error(`${tool.name} failed: ${text}`);
  return {
    blocks: readMarkdown(text),
    structured: tool.output.parse(structuredContent) as z.output<Tool['output']>,
  };
}
