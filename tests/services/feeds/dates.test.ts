/**
 * @fileoverview Feed dates and clock times: what is read, and what is left out.
 * @module tests/services/feeds/dates.test
 */

import { describe, expect, it } from 'vitest';
import { parseClock, parseDate, parseSeconds } from '@/services/feeds/dates.js';
import { expectLinearCost } from '../../helpers/growth.js';

const iso = (text: string) => {
  const ms = parseDate(text);
  return ms === undefined ? undefined : new Date(ms).toISOString();
};

describe('parseDate', () => {
  it.each([
    ['Tue, 05 Mar 2024 10:00:00 +0100', '2024-03-05T09:00:00.000Z'],
    ['Tue, 5 Mar 2024 10:00:00 GMT', '2024-03-05T10:00:00.000Z'],
    ['05 Mar 2024 10:00 +0000', '2024-03-05T10:00:00.000Z'],
    ['Tue,5 March 2024 10:00:00 Z', '2024-03-05T10:00:00.000Z'],
    ['Tuesday, 05 Sept. 2023 10:00:00 +0000 (UTC)', '2023-09-05T10:00:00.000Z'],
    ['05-Mar-2024 10:00:00', '2024-03-05T10:00:00.000Z'],
    ['Tue, 05 Mar 2024', '2024-03-05T00:00:00.000Z'],
    ['Tue, 05 MAR 2024 10:00:00.250 GMT', '2024-03-05T10:00:00.000Z'],
    ['mar., 05 mar 2024 10:00:00 GMT', '2024-03-05T10:00:00.000Z'],
    ['Thu, 29 Feb 2024 23:59:60 GMT', '2024-03-01T00:00:00.000Z'],
    ['Sun, 30 Oct 1938 20:00:00 EST', '1938-10-31T01:00:00.000Z'],
  ])('reads the RFC 822 form %s', (text, expected) => {
    expect(iso(text)).toBe(expected);
  });

  it.each([
    ['2024-03-05T10:00:00Z', '2024-03-05T10:00:00.000Z'],
    ['2024-03-05T10:00:00.123-08:00', '2024-03-05T18:00:00.000Z'],
    ['2024-03-05T10:00:00,5+0530', '2024-03-05T04:30:00.000Z'],
    ['2024-03-05 10:00', '2024-03-05T10:00:00.000Z'],
    ['2024-03-05t9:05z', '2024-03-05T09:05:00.000Z'],
    ['  2024-03-05\n', '2024-03-05T00:00:00.000Z'],
  ])('reads the ISO 8601 form %j', (text, expected) => {
    expect(iso(text)).toBe(expected);
  });

  it.each([
    ['EST', '15:00'],
    ['EDT', '14:00'],
    ['pst', '18:00'],
    ['PDT', '17:00'],
    ['CET', '09:00'],
    ['CEST', '08:00'],
    ['JST', '01:00'],
    ['ACST', '00:30'],
    ['UT', '10:00'],
    ['GMT+2', '08:00'],
    ['UTC-03:30', '13:30'],
    ['-0330', '13:30'],
    ['+5', '05:00'],
    ['', '10:00'],
    ['XYZ', '10:00'],
    ['EST5EDT', '15:00'],
  ])('reads 10:00 in the zone %j as %s UTC', (zone, time) => {
    expect(iso(`Tue, 05 Mar 2024 10:00:00 ${zone}`)).toBe(`2024-03-05T${time}:00.000Z`);
  });

  it.each([
    ['24', 2024],
    ['49', 2049],
    ['50', 1950],
    ['99', 1999],
    ['124', 2024],
  ])('reads the year %s as %i, as RFC 2822 says', (year, expected) => {
    expect(iso(`05 Mar ${year} 10:00:00 GMT`)).toBe(`${expected}-03-05T10:00:00.000Z`);
  });

  it.each([
    ['the last day of a leap February', '29 Feb 2024', '2024-02-29T00:00:00.000Z'],
    ['1900', '1900-01-01', '1900-01-01T00:00:00.000Z'],
    ['a day after the epoch', '1970-01-02', '1970-01-02T00:00:00.000Z'],
  ])('accepts %s', (_name, text, expected) => {
    expect(iso(text)).toBe(expected);
  });

  it.each([
    ['nothing', ''],
    ['a number', '0'],
    ['words', 'soon'],
    ['an unknown month', '05 Foo 2024 10:00:00 GMT'],
    ['a day the month lacks', '31 Apr 2024 00:00:00 GMT'],
    ['the 29th of a common February', '2023-02-29'],
    ['day 0', '00 Mar 2024'],
    ['month 13', '2024-13-01'],
    ['month 0', '2024-00-01'],
    ['hour 24', 'Tue, 05 Mar 2024 24:00:00 GMT'],
    ['minute 60', '2024-03-05T10:60:00Z'],
    ['the epoch', 'Thu, 01 Jan 1970 00:00:00 +0000'],
    ['the epoch in another zone', 'Wed, 31 Dec 1969 16:00:00 -0800'],
    ['the year 1', 'Mon, 01 Jan 0001 00:00:00 GMT'],
    ['1899', '1899-12-31'],
    ['a longer text that begins with a date', `05 Mar 2024 10:00:00 ${'x'.repeat(80)}`],
    ['the American order', '03/05/2024 10:00'],
  ])('leaves out %s', (_name, text) => {
    expect(parseDate(text)).toBeUndefined();
  });
});

describe('parseClock', () => {
  it.each([
    ['0:05', 5],
    ['1:30', 90],
    ['120:34', 7_234],
    ['01:02:03', 3_723],
    ['1:2:3', 3_723],
    ['30:00:01.5', 108_001.5],
    ['00:00:21,390', 21.39],
    ['00:00:01,500', 1.5],
    ['00:00:01.500', 1.5],
    ['00:00:01.5', 1.5],
    ['00:00:01,43', 1.43],
    ['0:00:00.990', 0.99],
    [' 00:01.0004 ', 1],
    ['00:00:00,49.999999999997', 0.05],
    ['00:12:25,226.76500238', 745.227],
    ['00:00:58,43.375', 58.043],
    ['00:00:58,183.375', 58.183],
    ['00:03:26,0.47357771', 206],
    ['00:12:58,1.76500238', 778.002],
    ['00:00:55,474.473668306', 55.474],
    ['12:25,226.765', 745.227],
    ['00:00:00,999.9', 1],
    ['00:00:00,49.99999999999999999999', 0.05],
    ['00:00:00,49.49999999999999999999', 0.049],
  ])('reads %j as %f seconds', (text, expected) => {
    expect(parseClock(text)).toBe(expected);
  });

  it.each([
    '',
    '12',
    '1:75',
    '00:75:00',
    '1:2:3:4',
    ':30',
    '1:',
    '-1:30',
    '1:30 pm',
    '1h',
    '00:00:00,1000.5',
    '00:00:00.49.5',
    '00:00:00,49.',
    '00:00:00,.5',
    '00:00:00,12.3.4',
  ])('leaves out %j', (text) => {
    expect(parseClock(text)).toBeUndefined();
  });

  it.each<[name: string, make: (size: number) => string, size: number]>([
    ['long decimal-millisecond tail', (size) => `00:00:00,49.${'9'.repeat(size)}`, 2_000],
    ['failing decimal-millisecond tail', (size) => `00:00:00,49.${'9'.repeat(size)}x`, 2_000],
    ['over-long integer ms before dot', (size) => `00:00:00,${'9'.repeat(size)}.5`, 2_000],
    ['repeated colon runs', (size) => '0:'.repeat(size), 1_000],
  ])('grows linearly for %s', (_name, make, size) => {
    expectLinearCost(make, parseClock, size);
  });
});

describe('parseSeconds', () => {
  it.each([
    [90, 90],
    [0, 0],
    [3.0004, 3],
    ['90', 90],
    [' 12.5 ', 12.5],
    ['0', 0],
    ['1:30', 90],
    ['01:02:03', 3_723],
    ['00:00:00,49.999999999997', 0.05],
  ])('reads %j as %f', (value, expected) => {
    expect(parseSeconds(value)).toBe(expected);
  });

  it.each([
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '',
    '-5',
    '1e9',
    '99999999999',
    '45 min',
    'PT45M',
    null,
    undefined,
    true,
    {},
    [90],
  ])('leaves out %j', (value) => {
    expect(parseSeconds(value)).toBeUndefined();
  });
});
