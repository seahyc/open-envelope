import type { CfoSnapshot } from '../server/services/cfo-service';
import { formatMonth } from './format';

export function spanOf(months: string[]): string {
  const first = formatMonth(months[0]!);
  const last = formatMonth(months[months.length - 1]!);
  return first === last ? first : `${first} to ${last}`;
}

/** Months whose chart bar should carry the one-off mark. */
export function oneOffMonths(flow: Pick<CfoSnapshot['flow'], 'months'>): Set<string> {
  return new Set(flow.months.filter((month) => month.oneOffCents > 0).map((month) => month.month));
}
