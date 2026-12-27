/**
 * @fileoverview Date inputs shared by the tools. A day, month or year stands for its first
 * moment as a start and its last as an end, in UTC like every date the catalog holds.
 * @module mcp-server/tools/date-input
 */

/** Year, month, day, hour, minute, second, optional fraction and UTC offset, each part needing the ones before it. */
const DATE_INPUT =
  /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|z|[+-]\d{2}:?\d{2})?)?)?)?$/;

/** Parsed date instant keeping fractional precision for range validation alongside its whole-second bound. */
export interface DateInstant {
  /** Whole-second bound for comparing whole-second records (ceiling for `start`, floor for `end`). */
  readonly bound: number;
  /** True for date-only `end` bounds (day, month or year), covering the entire last second. */
  readonly endOfSecond: boolean;
  /** Fractional digits with trailing zeros stripped; empty for whole seconds. */
  readonly fraction: string;
  /** Whole Unix seconds (floor of the instant). */
  readonly seconds: number;
}

/** Compares two parsed date instants at full fractional precision (`< 0`, `0`, or `> 0`). */
export function compareDateInstants(a: DateInstant, b: DateInstant): number {
  if (a.seconds !== b.seconds) return a.seconds < b.seconds ? -1 : 1;
  if (a.endOfSecond !== b.endOfSecond) return a.endOfSecond ? 1 : -1;
  if (a.fraction === b.fraction) return 0;
  return a.fraction < b.fraction ? -1 : 1;
}

/** Unix seconds, or `undefined` for a day or time that does not exist: `Date.UTC` would roll it over. */
function utcSeconds(year: number, month: number, day: number, h = 0, m = 0, s = 0) {
  const date = new Date(Date.UTC(year, month - 1, day, h, m, s));
  const exists =
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === h &&
    date.getUTCMinutes() === m &&
    date.getUTCSeconds() === s;
  return exists ? date.getTime() / 1000 : undefined;
}

/** `undefined` for an offset no clock can have. */
function offsetSeconds(offset: string | undefined): number | undefined {
  if (!offset || /^z$/i.test(offset)) return 0;
  const [hours, minutes] = [Number(offset.slice(1, 3)), Number(offset.slice(-2))];
  if (hours > 23 || minutes > 59) return;
  return (offset.startsWith('-') ? -1 : 1) * (hours * 3600 + minutes * 60);
}

/**
 * Reads `YYYY-MM-DD`, `YYYY-MM`, `YYYY` or an ISO timestamp as a {@link DateInstant}. A timestamp
 * without an offset is UTC. Fractional seconds are preserved for range comparison and rounded to
 * whole-second bounds (ceiling for `start`, floor for `end`) when comparing whole-second records.
 * @param edge Which moment a day, month or year stands for: its first or its last second.
 * @returns `undefined` for anything else, a date that does not exist included.
 */
export function parseDateInstant(value: string, edge: 'start' | 'end'): DateInstant | undefined {
  const match = DATE_INPUT.exec(value.trim());
  if (!match) return;
  const [year, month, day] = [Number(match[1]), Number(match[2] ?? 1), Number(match[3] ?? 1)];
  if (match[4] !== undefined) {
    const local = utcSeconds(
      year,
      month,
      day,
      Number(match[4]),
      Number(match[5]),
      Number(match[6] ?? 0),
    );
    const offset = offsetSeconds(match[8]);
    if (local === undefined || offset === undefined) return;
    const seconds = local - offset;
    const fraction = (match[7] ?? '').replace(/0+$/, '');
    const bound = edge === 'start' && fraction.length > 0 ? seconds + 1 : seconds;
    return { bound, seconds, fraction, endOfSecond: false };
  }
  const start = utcSeconds(year, month, day);
  if (start === undefined) return;
  if (edge === 'start') {
    return { bound: start, seconds: start, fraction: '', endOfSecond: false };
  }
  const next =
    match[3] !== undefined
      ? Date.UTC(year, month - 1, day + 1)
      : match[2] !== undefined
        ? Date.UTC(year, month, 1)
        : Date.UTC(year + 1, 0, 1);
  const end = next / 1000 - 1;
  return { bound: end, seconds: end, fraction: '', endOfSecond: true };
}

/**
 * Reads `YYYY-MM-DD`, `YYYY-MM`, `YYYY` or an ISO timestamp as whole Unix seconds for comparing
 * against whole-second records (ceiling for `start`, floor for `end`). A timestamp without an
 * offset is UTC.
 * @param edge Which moment a day, month or year stands for: its first or its last second.
 * @returns `undefined` for anything else, a date that does not exist included.
 */
export function parseDateInput(value: string, edge: 'start' | 'end'): number | undefined {
  return parseDateInstant(value, edge)?.bound;
}

/**
 * A date filter as a {@link DateInstant}, or `undefined` for one left out or blank.
 * @param invalid Builds the error for text that is not a date, which the calling tool declares.
 */
export function readDateInstant(
  field: string,
  input: string | undefined,
  edge: 'start' | 'end',
  invalid: (message: string, data: { field: string; value: string }) => Error,
): DateInstant | undefined {
  const value = input?.trim();
  if (!value) return;
  const instant = parseDateInstant(value, edge);
  if (instant === undefined) {
    throw invalid(`${field} is not a date this tool can read: "${value}".`, { field, value });
  }
  return instant;
}

/**
 * A date filter as whole Unix seconds, or `undefined` for one left out or blank.
 * @param invalid Builds the error for text that is not a date, which the calling tool declares.
 */
export function readDateInput(
  field: string,
  input: string | undefined,
  edge: 'start' | 'end',
  invalid: (message: string, data: { field: string; value: string }) => Error,
): number | undefined {
  return readDateInstant(field, input, edge, invalid)?.bound;
}
