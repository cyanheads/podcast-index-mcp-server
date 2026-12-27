/**
 * @fileoverview Dates as callers write them, read as the first or the last second they stand for.
 * @module tests/mcp-server/tools/date-input.test
 */

import { describe, expect, it } from 'vitest';
import {
  compareDateInstants,
  parseDateInput,
  parseDateInstant,
} from '@/mcp-server/tools/date-input.js';

/** Unix seconds as a UTC timestamp, so that a failure can be read. */
const read = (value: string, edge: 'end' | 'start') => {
  const seconds = parseDateInput(value, edge);
  return seconds === undefined ? undefined : new Date(seconds * 1_000).toISOString().slice(0, 19);
};

describe('a day, month or year', () => {
  it.each([
    ['2026-12-20', '2026-12-20T00:00:00', '2026-12-20T23:59:59'],
    ['2026-12', '2026-12-01T00:00:00', '2026-12-31T23:59:59'],
    ['2026-02', '2026-02-01T00:00:00', '2026-02-28T23:59:59'],
    ['2024-02', '2024-02-01T00:00:00', '2024-02-29T23:59:59'],
    ['2026', '2026-01-01T00:00:00', '2026-12-31T23:59:59'],
    ['2026-12-31', '2026-12-31T00:00:00', '2026-12-31T23:59:59'],
    ['1969-12-31', '1969-12-31T00:00:00', '1969-12-31T23:59:59'],
    ['  2026-12-20 ', '2026-12-20T00:00:00', '2026-12-20T23:59:59'],
  ])('%j runs from %s to %s', (value, start, end) => {
    expect(read(value, 'start')).toBe(start);
    expect(read(value, 'end')).toBe(end);
  });
});

describe('a timestamp', () => {
  it.each([
    ['2026-12-20T10:30:15Z', '2026-12-20T10:30:15'],
    ['2026-12-20t10:30:15z', '2026-12-20T10:30:15'],
    ['2026-12-20T10:30:15.000Z', '2026-12-20T10:30:15'],
    // Without an offset it is UTC, whatever this machine's zone is.
    ['2026-12-20T10:30', '2026-12-20T10:30:00'],
    ['2026-12-20 10:30:15', '2026-12-20T10:30:15'],
    ['2026-12-20T10:30:15+02:00', '2026-12-20T08:30:15'],
    ['2026-12-20T20:30:15-0530', '2026-12-21T02:00:15'],
    ['2026-12-20T00:30:00-00:00', '2026-12-20T00:30:00'],
  ])('%s is one moment, as a start and as an end', (value, moment) => {
    expect(read(value, 'start')).toBe(moment);
    expect(read(value, 'end')).toBe(moment);
  });

  it.each([
    ['2025-10-27T23:00:00.001Z', '2025-10-27T23:00:01', '2025-10-27T23:00:00'],
    ['2026-12-20T10:30:15.987Z', '2026-12-20T10:30:16', '2026-12-20T10:30:15'],
    ['2026-12-20T10:30:15.000001+02:00', '2026-12-20T08:30:16', '2026-12-20T08:30:15'],
  ])('%s rounds up to %s as start and down to %s as end', (value, start, end) => {
    expect(read(value, 'start')).toBe(start);
    expect(read(value, 'end')).toBe(end);
  });
});

describe('fractional instant ordering', () => {
  it('orders sub-second instants accurately for range validation', () => {
    const a = parseDateInstant('2025-10-27T23:00:00.001Z', 'start')!;
    const b = parseDateInstant('2025-10-27T23:00:00.999Z', 'end')!;
    expect(compareDateInstants(a, b)).toBeLessThan(0);

    // Reversed instants inside the same second are detected as out of order.
    const revStart = parseDateInstant('2025-10-27T23:00:00.999Z', 'start')!;
    const revEnd = parseDateInstant('2025-10-27T23:00:00.001Z', 'end')!;
    expect(compareDateInstants(revStart, revEnd)).toBeGreaterThan(0);

    // Equivalent instants across trailing zeros and zone offsets compare equal.
    const utc = parseDateInstant('2025-10-27T23:00:00.5Z', 'start')!;
    const zoned = parseDateInstant('2025-10-28T01:00:00.500+02:00', 'end')!;
    expect(compareDateInstants(utc, zoned)).toBe(0);

    // A date-only end bound covers fractional timestamps in its last second.
    const lateStart = parseDateInstant('2026-12-20T23:59:59.999Z', 'start')!;
    const dayEnd = parseDateInstant('2026-12-20', 'end')!;
    expect(compareDateInstants(lateStart, dayEnd)).toBeLessThan(0);
  });
});

describe('anything else', () => {
  it.each([
    '',
    'yesterday',
    '20',
    '202612',
    '20261220',
    '2026-1-5',
    '12/20/2026',
    '2026-12-20T',
    '2026-12-20T10',
    '2026-12-20Z',
    '2026-12-20T10:30 UTC',
    // Days and times that do not exist, which a `Date` would roll over.
    '2026-00',
    '2026-13',
    '2026-02-29',
    '2026-04-31',
    '2026-12-00',
    '2026-12-20T24:00',
    '2026-12-20T10:60',
    '2026-12-20T10:30:60',
    '2026-12-20T10:30:00+24:00',
    '2026-12-20T10:30:00-05:60',
    '2026-12-20T10:30:00+99:99',
  ])('%j is no date', (value) => {
    expect(parseDateInput(value, 'start')).toBeUndefined();
    expect(parseDateInput(value, 'end')).toBeUndefined();
  });
});
