/**
 * @fileoverview Page sizes with `PODCAST_INDEX_CLAMP_LIMITS` in both positions. The schemas are
 * built while their module loads, so each position loads it anew.
 * @module tests/mcp-server/tools/limits.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { counted } = vi.hoisted(() => ({ counted: [] as unknown[] }));
vi.mock('@cyanheads/mcp-ts-core/utils', async (original) => ({
  ...(await original<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  createCounter: (name: string) => ({
    add: (value: number, attributes: unknown) => counted.push([name, value, attributes]),
  }),
}));

/** The module as a server with this variable has it. */
async function load(clamp: string | undefined) {
  vi.stubEnv('PODCAST_INDEX_CLAMP_LIMITS', clamp);
  vi.resetModules();
  return await import('@/mcp-server/tools/limits.js');
}

afterEach(() => {
  vi.unstubAllEnvs();
  counted.length = 0;
});

const options = { cap: 1_250, default: 25, noun: 'Shows per page' };
const NEVER = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '25', null, true];

describe.each([
  ['unset', undefined],
  ['true', 'true'],
])('with the switch %s', (_name, clamp) => {
  it('accepts a whole number of any size', async () => {
    const schema = (await load(clamp)).limitSchema(options);
    expect(schema.parse(undefined)).toBe(25);
    for (const value of [1, 25, 1_250, 1_251, 5_000_000_000, 2 ** 60, 1e300]) {
      expect(schema.parse(value)).toBe(value);
    }
    for (const value of NEVER) expect(schema.safeParse(value).success, String(value)).toBe(false);
  });

  it('says what happens above the maximum, and publishes none', async () => {
    const schema = (await load(clamp)).limitSchema({ ...options, note: 'Counts whole shows.' });
    expect(schema.description).toMatch(
      /^Shows per page\b.*\b25\b.*\b1,250\b.*Counts whole shows\.$/,
    );
    const published = z.toJSONSchema(schema, { io: 'input' });
    expect(published).toMatchObject({ default: 25, minimum: 1, type: 'integer' });
    expect(published).not.toHaveProperty('maximum');
  });
});

describe('with the switch off', () => {
  it('rejects a number above the maximum', async () => {
    const schema = (await load('false')).limitSchema(options);
    expect(schema.parse(undefined)).toBe(25);
    for (const value of [1, 25, 1_250]) expect(schema.parse(value)).toBe(value);
    for (const value of [1_251, 1e300, ...NEVER]) {
      expect(schema.safeParse(value).success, String(value)).toBe(false);
    }
  });

  it('publishes the maximum', async () => {
    const schema = (await load('false')).limitSchema(options);
    expect(schema.description).toMatch(/^Shows per page\b.*\b25\b.*\b1,250\b/);
    expect(z.toJSONSchema(schema, { io: 'input' })).toMatchObject({
      default: 25,
      maximum: 1_250,
      minimum: 1,
      type: 'integer',
    });
  });
});

describe('resolveLimit', () => {
  const resolve = async (requested: number, next?: string) => {
    const { resolveLimit } = await load(undefined);
    const ctx = createMockContext();
    const field = { cap: 1_250, field: 'limit', requested, tool: 'podcast_test' };
    const resolved = resolveLimit(ctx, { ...field, ...(next !== undefined && { next }) });
    return { logged: (ctx.log as MockContextLogger).calls, resolved };
  };

  it.each([1, 1_249, 1_250])('applies %i as asked, and says nothing', async (requested) => {
    const { logged, resolved } = await resolve(requested);
    expect(resolved).toEqual({ applied: requested });
    expect(logged).toEqual([]);
    expect(counted).toEqual([]);
  });

  it('applies the maximum to a larger number, and tells the caller, the log and the counter', async () => {
    const { logged, resolved } = await resolve(1_251);
    expect(resolved).toEqual({
      applied: 1_250,
      notice: expect.stringMatching(/\blimit 1251\b.*\b1,250\b.*\bnext_offset\b/),
    });
    expect(logged).toMatchObject([
      {
        level: 'info',
        data: { cap: 1_250, field: 'limit', requested: 1_251, tool: 'podcast_test' },
      },
    ]);
    expect(counted).toEqual([
      ['podcast_index.limit_clamped', 1, { field: 'limit', tool: 'podcast_test' }],
    ]);
  });

  it('ends its notice with the way to the rest, where a tool has another', async () => {
    const { resolved } = await resolve(5_000, 'Ask for the next passage.');
    expect(resolved.notice).toMatch(/\b1,250\b.*Ask for the next passage\.$/);
    expect(resolved.notice).not.toContain('next_offset');
  });
});

describe('offsetSchema', () => {
  it('accepts zero and any whole number above it', async () => {
    const schema = (await load(undefined)).offsetSchema('Shows to skip.');
    expect(schema.parse(undefined)).toBe(0);
    for (const value of [0, 1, 2 ** 60]) expect(schema.parse(value)).toBe(value);
    for (const value of [-1, 0.5, '1']) expect(schema.safeParse(value).success).toBe(false);
    expect(schema.description).toBe('Shows to skip.');
    expect(z.toJSONSchema(schema, { io: 'input' })).toMatchObject({ type: 'integer', minimum: 0 });
  });
});
