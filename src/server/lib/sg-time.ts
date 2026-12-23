/**
 * Statement dates are Singapore calendar days. These build and read them as such whatever timezone the
 * machine runs in, so the same file gives the same timestamps on a laptop, in a container and in tests.
 * `month` is 0 to 11, as in Date.
 */
const OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;

export function sgDate(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): Date {
  return new Date(Date.UTC(year, month, day, hour, minute, second) - OFFSET_MS);
}

const shifted = (date: Date) => new Date(date.getTime() + OFFSET_MS);
export const sgYear = (date: Date): number => shifted(date).getUTCFullYear();
export const sgMonth = (date: Date): number => shifted(date).getUTCMonth();
export const sgDay = (date: Date): number => shifted(date).getUTCDate();

export function endOfSgDay(timestamp: number): number {
  return Math.floor((timestamp + OFFSET_MS) / DAY_MS) * DAY_MS + DAY_MS - OFFSET_MS - 1;
}

/** Reads a date string. One that names its own timezone keeps it; any other is Singapore time. */
export function parseSgDate(text: string): number {
  const value = text.trim();
  if (/(?:\bGMT|\bUTC|\d:\d{2}(?::\d{2}(?:\.\d+)?)?\s*Z|[+-]\d{2}:?\d{2})\s*(?:\([^)]*\))?$/i.test(value) && /\d:\d{2}/.test(value)) {
    return Date.parse(value);
  }
  const asUtc = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? Date.parse(value)
    : Date.parse(/^\d{4}-\d{2}-\d{2}T/.test(value) ? `${value}Z` : `${value} UTC`);
  return asUtc - OFFSET_MS;
}
