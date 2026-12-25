/**
 * @fileoverview Feed dates and times of day. `Date.parse` accepts different
 * strings on different engines, so dates are read here. What cannot be read is
 * `undefined`, never a default.
 * @module services/feeds/dates
 */

const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');

/** Hours east of UTC. RFC 2822 reads any other name as UTC. */
const ZONE_HOURS: ReadonlyMap<string, number> = new Map([
  ['EST', -5],
  ['EDT', -4],
  ['CST', -6],
  ['CDT', -5],
  ['MST', -7],
  ['MDT', -6],
  ['PST', -8],
  ['PDT', -7],
  ['AKST', -9],
  ['AKDT', -8],
  ['HST', -10],
  ['BST', 1],
  ['WEST', 1],
  ['CET', 1],
  ['CEST', 2],
  ['EET', 2],
  ['EEST', 3],
  ['MSK', 3],
  ['JST', 9],
  ['KST', 9],
  ['AWST', 8],
  ['ACST', 9.5],
  ['AEST', 10],
  ['AEDT', 11],
  ['NZST', 12],
  ['NZDT', 13],
]);

/** `Tue, 05 Mar 2024 10:00:00 +0100`; the weekday, seconds, time and zone may be missing. */
const RFC_822 =
  /^(?:\p{L}+\.?(?:,\s*|\s+))?(\d{1,2})[\s-]+(\p{L}{3,})\.?,?[\s-]+(\d{2,4})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(.*))?$/u;

/** `2024-03-05T10:00:00+01:00`; the time and zone may be missing. */
const ISO_8601 =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt\s]\s*(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?\s*(.*))?$/;

const DAY_MS = 86_400_000;

/**
 * Epoch milliseconds of an RFC 822 or ISO 8601 date. A time without a zone is
 * read as UTC. The epoch itself and years before 1900 are how software writes
 * "no date", so they are `undefined`.
 */
export function parseDate(text: string): number | undefined {
  const value = text.trim();
  if (value.length > 80) return;
  const rfc = RFC_822.exec(value);
  const iso = rfc ? null : ISO_8601.exec(value);
  const match = rfc ?? iso;
  if (!match) return;

  const day = Number(rfc ? match[1] : match[3]);
  const month = rfc
    ? MONTHS.indexOf((match[2] ?? '').slice(0, 3).toLowerCase())
    : Number(match[2]) - 1;
  const year = fullYear((rfc ? match[3] : match[1]) ?? '');
  const hour = Number(match[4] ?? 0);
  const minute = Number(match[5] ?? 0);
  const second = Number(match[6] ?? 0);
  if (month < 0 || month > 11 || year < 1900) return;
  if (hour > 23 || minute > 59 || second > 60) return;
  // Day 0 of the next month is the last day of this one.
  if (day < 1 || day > new Date(Date.UTC(year, month + 1, 0)).getUTCDate()) return;

  const ms =
    Date.UTC(year, month, day, hour, minute, second) - zoneHours(match[7] ?? '') * 3_600_000;
  return Math.abs(ms) < DAY_MS ? undefined : ms;
}

/** RFC 2822's reading of short years: 00–49 are 2000s, 50–999 count from 1900. */
function fullYear(digits: string): number {
  const year = Number(digits);
  if (digits.length > 3) return year;
  return year < 50 && digits.length === 2 ? year + 2000 : year + 1900;
}

function zoneHours(zone: string): number {
  const offset = /^(?:GMT|UTC?)?\s*([+-])(\d{1,2}):?(\d{2})?(?!\d)/i.exec(zone);
  if (offset) {
    const hours = Number(offset[2]) + Number(offset[3] ?? 0) / 60;
    return offset[1] === '-' ? -hours : hours;
  }
  return ZONE_HOURS.get(/^[A-Za-z]+/.exec(zone)?.[0].toUpperCase() ?? '') ?? 0;
}

const CLOCK_PATTERN = /^(?:(\d{1,5}):)?(\d{1,5}):(\d{1,2})(?:[.,](\d{1,9})|,(\d{1,3})\.(\d+))?$/;

/**
 * Seconds of a clock time: `MM:SS` or `HH:MM:SS`, with one-digit parts,
 * decimals after `.` or `,`, decimal milliseconds after `,` (`00:00:00,49.9999`),
 * and hours past 24 allowed.
 */
export function parseClock(text: string): number | undefined {
  const match = CLOCK_PATTERN.exec(text.trim());
  if (!match) return;
  const [, hours, minutes, seconds, fraction, msInt, msFrac] = match;
  if (Number(seconds) > 59 || (hours !== undefined && Number(minutes) > 59)) return;
  const subsecond =
    msInt !== undefined && msFrac !== undefined
      ? Number(`${msInt}.${msFrac.slice(0, 12)}`) / 1_000
      : fraction !== undefined
        ? Number(`0.${fraction}`)
        : 0;
  return roundToMs(Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds) + subsecond);
}

/**
 * Seconds of a length or position from a feed or JSON file: a number, a string
 * holding one, or a clock time.
 */
export function parseSeconds(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? roundToMs(value) : undefined;
  }
  if (typeof value !== 'string') return;
  const text = value.trim();
  return /^\d{1,9}(?:\.\d{1,9})?$/.test(text) ? roundToMs(Number(text)) : parseClock(text);
}

/** Rounds to the millisecond, so sums carry no floating-point tail. */
function roundToMs(seconds: number): number {
  return Math.round(seconds * 1000) / 1000;
}
