import type { CfoPlace, CfoSnapshot } from '../server/services/cfo-service';
import { formatDollars, formatMonth } from './format';

export interface MissingInputsView {
  places: Array<Pick<CfoPlace, 'name' | 'source' | 'kind' | 'balanceCents' | 'status' | 'missingMonths' | 'unreconciledMonths'>>;
  netWorth: Pick<CfoSnapshot['netWorth'], 'missing' | 'behind' | 'unlisted'>;
  flow: Pick<CfoSnapshot['flow'], 'basis' | 'current' | 'leavesOut' | 'savingsRate' | 'monthlyInCents' | 'unsortedInCents' | 'unsortedShare'>;
}

function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length <= 3) return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
}

function monthRange(months: string[]): string {
  const first = formatMonth(months[0]!);
  const last = formatMonth(months[months.length - 1]!);
  return first === last ? first : `${first} to ${last}`;
}

/** What the app could not see when it worked out the figures, most important for the rates first. */
export function missingInputs(cfo: MissingInputsView): string[] {
  const lines: string[] = [];
  const { flow } = cfo;
  if (flow.basis.length === 0) {
    lines.push('No complete month yet: every cash and card account needs a statement for a month before income and spending can be worked out.');
  }
  for (const place of cfo.places) {
    if (place.source === 'statements' && place.missingMonths.length > 0) {
      lines.push(`Missing statements for ${place.name}: ${monthRange(place.missingMonths)}.`);
    }
    if (place.unreconciledMonths.length > 0) {
      lines.push(`The ${place.name} statement for ${monthRange(place.unreconciledMonths)} does not add up, so no figure uses it.`);
    }
  }
  if (flow.basis.length > 0 && !flow.current) {
    lines.push(`Income and spending stop at ${formatMonth(flow.basis[flow.basis.length - 1]!)}, so there is no savings rate yet.`);
  }
  if (flow.leavesOut.length > 0) {
    lines.push(`Not in income or spending (no statements here): ${listNames(flow.leavesOut)}.`);
  }
  if (flow.basis.length > 0 && flow.monthlyInCents === 0) {
    lines.push('No income is recorded in the latest complete months, so the savings rate cannot be worked out.');
  }
  if (flow.unsortedInCents > 0) {
    lines.push(`${formatDollars(flow.unsortedInCents)} came in with no category and is not counted as income.`);
  }
  if (flow.unsortedShare !== null && flow.unsortedShare >= 0.05) {
    lines.push(`${Math.round(flow.unsortedShare * 100)}% of recent spending has no category yet; it is counted as spending.`);
  }
  if (cfo.netWorth.missing.length > 0) {
    lines.push(`Net worth leaves out ${listNames(cfo.netWorth.missing)} (no balance yet).`);
  }
  if (cfo.netWorth.behind.length > 0) {
    lines.push(`Balances getting old: ${listNames(cfo.netWorth.behind)}.`);
  }
  for (const line of cfo.netWorth.unlisted) {
    lines.push(`Net worth has nothing for ${line}.`);
  }
  return lines;
}

/** Months whose chart bar should carry the one-off mark. */
export function oneOffMonths(flow: Pick<CfoSnapshot['flow'], 'months'>): Set<string> {
  return new Set(flow.months.filter((month) => month.oneOffCents > 0).map((month) => month.month));
}
