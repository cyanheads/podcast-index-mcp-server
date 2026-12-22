/**
 * @fileoverview Whole numbers in the tools' schemas, and the count inputs they share: the
 * page-size switch between clamping and rejecting, the notice for a clamped value, and the
 * matching `offset` schema.
 * @module mcp-server/tools/limits
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { createCounter } from '@cyanheads/mcp-ts-core/utils';
import { clampLimits } from '@/config/server-config.js';

const limitClamped = createCounter(
  'podcast_index.limit_clamped',
  'Requested page sizes above a tool maximum that were reduced to it.',
  '{request}',
);

/**
 * A whole number of any size, for inputs and outputs. `z.number().int()` rejects values past
 * the safe-integer range, which would turn an oversized count into an error before it could be
 * clamped, and it writes both ends of that range into every schema a client reads.
 */
export function wholeNumberSchema(minimum?: number): z.ZodNumber {
  const number = z.number();
  return (minimum === undefined ? number : number.min(minimum))
    .refine(Number.isInteger, 'Send a whole number.')
    .meta({ type: 'integer' });
}

/**
 * Schema for a count input. Adds `.max(cap)` only when PODCAST_INDEX_CLAMP_LIMITS=false.
 * @param options.noun What is counted, as the description's opening words: `Shows per page`.
 * @param options.note A closing sentence for the description.
 */
export function limitSchema(options: {
  default: number;
  cap: number;
  noun: string;
  note?: string;
}): z.ZodDefault<z.ZodNumber> {
  const { cap, noun } = options;
  const note = options.note === undefined ? '' : ` ${options.note}`;
  const count = wholeNumberSchema(1);
  const maximum = cap.toLocaleString('en-US');
  return clampLimits()
    ? count
        .default(options.default)
        .describe(
          `${noun}. Default ${options.default}; a larger value than ${maximum} returns ${maximum} and says so.${note}`,
        )
    : count
        .max(cap)
        .meta({ type: 'integer' })
        .default(options.default)
        .describe(`${noun}. Default ${options.default}, at most ${maximum}.${note}`);
}

/** Schema for the `offset` of a paged list. */
export function offsetSchema(description: string): z.ZodDefault<z.ZodNumber> {
  return wholeNumberSchema(0).default(0).describe(description);
}

/**
 * Applied value, plus the notice when it was clamped. Logs at info and adds 1 to the counter.
 * @param options.next The notice's closing sentence: how to get at the rest.
 */
export function resolveLimit(
  ctx: Pick<Context, 'log'>,
  options: { tool: string; field: string; requested: number; cap: number; next?: string },
): { applied: number; notice?: string } {
  const { tool, field, requested, cap } = options;
  const { next = 'If next_offset is present, continue from it.' } = options;
  if (requested <= cap) return { applied: requested };
  limitClamped.add(1, { tool, field });
  ctx.log.info('Requested page size reduced to the maximum', { tool, field, requested, cap });
  const maximum = cap.toLocaleString('en-US');
  return {
    applied: cap,
    notice: `${field} ${requested} is above this tool's maximum of ${maximum}, so ${maximum} was applied. ${next}`,
  };
}
