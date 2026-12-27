/**
 * @fileoverview Random bodies, dates, times and chapters files.
 * @module tests/fuzz/feed-values.fuzz.test
 */

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseChapters } from '@/services/feeds/chapters.js';
import { parseClock, parseDate, parseSeconds } from '@/services/feeds/dates.js';
import { decodeBody } from '@/services/feeds/decode.js';

const seed = 20_261_222;

describe('decodeBody', () => {
  it('returns any UTF-8 text unchanged, whatever encoding is claimed for it', async () => {
    const claim = fc.constantFrom('', 'utf-8', 'windows-1252', 'shift_jis', 'utf-16', 'nonsense');
    await fc.assert(
      fc.property(fc.string({ unit: 'grapheme' }), claim, (text, charset) => {
        const feed = `<?xml version="1.0" encoding="${charset}"?>${text}`;
        const bytes = new TextEncoder().encode(feed);
        expect(decodeBody(bytes, `text/xml; charset=${charset}`)).toBe(feed);
      }),
      { numRuns: 500, seed },
    );
  });

  it('returns a text for any bytes', async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 200 }), fc.string(), (bytes, contentType) => {
        expect(decodeBody(bytes, contentType)).toBeTypeOf('string');
      }),
      { numRuns: 500, seed },
    );
  });
});

describe('dates', () => {
  const second = fc
    .integer({ min: Date.UTC(1900, 0) / 1_000, max: Date.UTC(2100, 0) / 1_000 })
    .filter((s) => Math.abs(s) >= 86_400)
    .map((s) => s * 1_000);
  const pad = (value: number) => String(value).padStart(2, '0');

  it('reads what a clock in any zone shows', async () => {
    const offset = fc.integer({ min: -14 * 60, max: 14 * 60 });
    await fc.assert(
      fc.property(second, offset, (ms, minutes) => {
        const local = new Date(ms + minutes * 60_000);
        // Before 1900 there is no date, and the zone can move one there.
        if (local.getUTCFullYear() < 1900) return;
        const zone = `${minutes < 0 ? '-' : '+'}${pad(Math.trunc(Math.abs(minutes) / 60))}`;
        const rest = pad(Math.abs(minutes) % 60);
        const iso = local.toISOString().slice(0, 19);
        expect(parseDate(`${iso}${zone}:${rest}`)).toBe(ms);
        expect(parseDate(local.toUTCString().replace('GMT', zone + rest))).toBe(ms);
      }),
      { numRuns: 2_000, seed },
    );
  });

  it('gives a time or nothing for any text', async () => {
    const text = fc.string({ unit: fc.constantFrom(...'0123456789:-+/ ,.TZGMar'), maxLength: 40 });
    await fc.assert(
      fc.property(text, (value) => {
        for (const time of [parseDate(value), parseClock(value), parseSeconds(value)]) {
          expect(time === undefined || Number.isFinite(time)).toBe(true);
        }
        expect(parseClock(value) ?? 0).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 2_000, seed },
    );
  });
});

describe('clock times', () => {
  it('come back to the millisecond', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 359_999_999 }), (ms) => {
        const pad = (value: number, length = 2) => String(value).padStart(length, '0');
        const seconds = Math.trunc(ms / 1_000);
        const text = `${pad(Math.trunc(seconds / 3_600))}:${pad(Math.trunc(seconds / 60) % 60)}:${pad(seconds % 60)}.${pad(ms % 1_000, 3)}`;
        expect(parseClock(text)).toBe(ms / 1_000);
        expect(parseSeconds(String(ms / 1_000))).toBe(ms / 1_000);
      }),
      { numRuns: 2_000, seed },
    );
  });
});

describe('parseChapters', () => {
  it('reads or refuses any JSON, and what it reads is in time order', async () => {
    const value = fc.oneof(fc.jsonValue({ maxDepth: 1 }), fc.nat(9_999), fc.constant('1:30'));
    const chapter = fc.dictionary(
      fc.constantFrom('startTime', 'endTime', 'title', 'url', 'toc', '__proto__'),
      value,
    );
    const document = fc.oneof(
      fc.jsonValue(),
      fc.record({ chapters: fc.array(fc.oneof(chapter, value), { maxLength: 12 }) }),
    );
    await fc.assert(
      fc.property(document, (written) => {
        const result = parseChapters(JSON.stringify(written));
        if (!result.ok) return;
        const starts = result.chapters.map(({ startS }) => startS);
        expect(starts).toEqual(starts.toSorted((a, b) => a - b));
        for (const { endS, startS, url } of result.chapters) {
          if (endS !== undefined) expect(endS).toBeGreaterThan(startS);
          if (url !== undefined) expect(url).toMatch(/^https?:/i);
        }
      }),
      { numRuns: 500, seed },
    );
  });
});
