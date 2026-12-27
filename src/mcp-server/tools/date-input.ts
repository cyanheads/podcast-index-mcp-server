/**
 * @fileoverview Date inputs shared by the tools. A day, month or year stands for its first
 * moment as a start and its last as an end, in UTC like every date the catalog holds.
 * @module mcp-server/tools/date-input
 */

/** Year, month, day, hour, minute, second and UTC offset, each part needing the ones before it. */
const DATE_INPUT =
  /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|z|[+-]\d{2}:?\d{2})?)?)?)?$/;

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

interface DateBound {
  /** Decimal digits. Omitted on a calendar end, which includes the entire last second. */
  fraction?: string;
  /** Whole UTC second containing the bound. */
  second: number;
}

/** The first whole-second record at or after the lower bound. */
export function firstSecond({ second, fraction }: DateBound): number {
  return fraction && /[1-9]/.test(fraction) ? second + 1 : second;
}

/** Decimal strings avoid losing a fractional difference smaller than one floating-point step. */
export function isReversed(start: DateBound, end: DateBound): boolean {
  if (start.second !== end.second) return start.second > end.second;
  if (end.fraction === undefined) return false;
  const left = start.fraction ?? '';
  const width = Math.max(left.length, end.fraction.length);
  return left.padEnd(width, '0') > end.fraction.padEnd(width, '0');
}

/**
 * Reads `YYYY-MM-DD`, `YYYY-MM`, `YYYY` or an ISO timestamp. A timestamp
 * without an offset is UTC.
 * @param edge Which moment a day, month or year stands for: its first or its last second.
 * @returns `undefined` for anything else, a date that does not exist included.
 */
export function parseDateInput(value: string, edge: 'start' | 'end'): DateBound | undefined {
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
    return { second: local - offset, fraction: match[7] ?? '' };
  }
  const start = utcSeconds(year, month, day);
  if (start === undefined) return;
  if (edge === 'start') return { second: start, fraction: '' };
  const next =
    match[3] !== undefined
      ? Date.UTC(year, month - 1, day + 1)
      : match[2] !== undefined
        ? Date.UTC(year, month, 1)
        : Date.UTC(year + 1, 0, 1);
  return { second: next / 1000 - 1 };
}

/**
 * A date filter, or `undefined` for one left out or blank.
 * @param invalid Builds the error for text that is not a date, which the calling tool declares.
 */
export function readDateInput(
  field: string,
  input: string | undefined,
  edge: 'start' | 'end',
  invalid: (message: string, data: { field: string; value: string }) => Error,
): DateBound | undefined {
  const value = input?.trim();
  if (!value) return;
  const bound = parseDateInput(value, edge);
  if (!bound) {
    throw invalid(`${field} is not a date this tool can read: "${value}".`, { field, value });
  }
  return bound;
}
