import crypto from 'crypto';
import type Database from 'better-sqlite3';
import { normalizeMerchantKey } from '../categoriser/normalize.js';
import { HOME_FIT_OUT } from '../categoriser/evidence.js';
import { hh } from '../lib/tenancy.js';
import { buildPlan, LEVELS, PlanSettingsStore, type Plan } from './levels.js';

/**
 * The owner's money in one set of facts: what they are worth, what came in and went out, how long the
 * cash lasts, which of the five levels it pays for, and one next step. Every figure is computed here, from
 * statements and dated balances; none comes from a model. A headline that would rest on
 * missing, old or unreconciled accounts is null, and `missing` says what it waits for.
 */

export const WEALTH_KINDS = ['cash', 'invested', 'retirement', 'property', 'debt'] as const;
export type WealthKind = (typeof WEALTH_KINDS)[number];

export const TARGET_RUNWAY_MONTHS = 6;
/** Debt that costs more than this is cleared before investing. */
export const BAD_DEBT_BPS = 500;
/** One-off movements this large (a home, a car) are not month-to-month spending. */
export const CAPITAL_MIN_CENTS = 10_000_000;
/** A single payment, or refund, above this share of a month's income is a one-off, unless it keeps coming back. */
export const ONE_OFF_INCOME_SHARE = 0.2;
/** Paying the same payee that much in this many months makes it a regular cost, such as rent. */
const REGULAR_MONTHS = 3;
const FLOW_MONTHS = 3;
const UNSORTED_IN_SHARE = 0.05;
const UNSORTED_SPEND_SHARE = 0.05;
const BALANCE_STALE_DAYS = 62;
/** Banks issue a month's statement by about this day of the next month. */
const STATEMENTS_OUT_BY_DAY = 12;
const DAY_MS = 86_400_000;
const SGT_MS = 8 * 3_600_000;
/** Statement dates are day-level and some banks close a month a day or two early. */
const EDGE_MS = 3 * DAY_MS;

/** A cut this large is a fair test of what trimming a category would do. */
const TRIM = 0.1;
/** Fewer months than this say little about a year. */
const YEAR_BASIS_MIN = 6;
const STRIP_MONTHS = 9;

export type PlaceStatus = 'current' | 'behind' | 'no-data';

export interface CfoPlace {
  id: string;
  source: 'statements' | 'entered';
  name: string;
  kind: WealthKind | 'card';
  /** Signed: money owed is negative. */
  balanceCents: number | null;
  asOf: number | null;
  status: PlaceStatus;
  /** Months (YYYY-MM) with no statement, oldest first. Only for accounts fed by statements. */
  missingMonths: string[];
  /** Months whose statement does not add up. They are left out of every figure. */
  unreconciledMonths: string[];
  /** The last months, oldest first, for accounts fed by statements. */
  months: Array<{ month: string; state: 'have' | 'missing' | 'unbalanced' }>;
  /** Newest transaction known, which bank alerts can carry past the last statement. */
  latestTransactionAt: number | null;
  lastNoticeAt: number | null;
}

export interface CfoMonth {
  month: string;
  inCents: number;
  /** Everyday spending, without the one-off costs. */
  outCents: number;
  /** Large payments that do not repeat: a renovation, a wedding, a big trip. */
  oneOffCents: number;
  /** Part of `outCents` from transactions with no category yet. */
  unsortedOutCents: number;
  /** Money in with no category. Not in `inCents`. */
  unsortedInCents: number;
}

export interface CfoAction {
  kind: 'enter-balances' | 'add-statements' | 'add-place' | 'sort-income' | 'cut-category' | 'build-buffer' | 'clear-debt' | 'invest-surplus' | 'name-luxuries';
  title: string;
  evidence: string;
  placeIds: string[];
}

export interface CfoSnapshot {
  asOf: number;
  currency: 'SGD';
  netWorth: {
    /** Null until every place has a recent balance. A total that leaves something out is not net worth. */
    cents: number | null;
    complete: boolean;
    /** Oldest of the known balances. */
    oldestAsOf: number | null;
    countedPlaces: number;
    missing: string[];
    behind: string[];
    /** Large purchases with nothing listed for them, such as a home paid for but not added. */
    unlisted: string[];
  };
  flow: {
    /** Complete months only, oldest first, at most 12. */
    months: CfoMonth[];
    /** The averages below use the last complete months, up to three. */
    basis: string[];
    current: boolean;
    /** True when the months are recent and no spending account is left out. The averages are null otherwise. */
    complete: boolean;
    /** The accounts these months are made of. */
    accounts: string[];
    monthlyInCents: number | null;
    monthlyOutCents: number | null;
    savingsRate: number | null;
    unsortedShare: number | null;
    /** Money in with no category in the basis months; never counted as income. */
    unsortedInCents: number;
    /** One-off costs in the basis months. Not in the averages, and always shown beside them. */
    oneOffCents: number;
    /** Cash places without statements here: what moves through them is not in any month. */
    leavesOut: string[];
    /** The biggest category of everyday spending in the basis months, and its share of it. */
    largestCategory: { label: string; share: number } | null;
  };
  runway: { months: number | null; cashCents: number | null; complete: boolean };
  plan: Plan;
  action: CfoAction;
  places: CfoPlace[];
  folder: {
    checkedAt: number | null;
    /** Files that were not added, and why. */
    held: Array<{ name: string; reason: string }>;
    payslips: CfoPlace['months'];
  };
}

interface YearOfSpending { months: string[]; byCategory: Map<string, number>; unsortedCents: number; totalCents: number }
/** One payment that counts as spending. A refund is negative. */
export interface Cost { month: string; cents: number; payee: string; category: string | null; text: string; at: number }
interface Moved { inCents: number; unsortedInCents: number; costs: Cost[] }
interface PeriodRow { start_date: number; end_date: number; opening_balance_cents: number; closing_balance_cents: number; status: string }
interface Coverage { from: number; to: number; missingMonths: string[]; unreconciledMonths: string[]; latest: PeriodRow | null; startsAtZero: boolean }

export function monthOf(ts: number): string {
  return new Date(ts + SGT_MS).toISOString().slice(0, 7);
}

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}

export function monthStart(month: string): number {
  return Date.parse(`${month}-01T00:00:00Z`) - SGT_MS;
}

export function monthName(month: string): string {
  return new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-SG', { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function monthRange(months: string[]): string {
  const first = months[0]!;
  const last = months[months.length - 1]!;
  return first === last ? monthName(first) : `${monthName(first)} to ${monthName(last)}`;
}

export function dayName(ts: number): string {
  return new Date(ts).toLocaleDateString('en-SG', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Singapore' });
}

export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let m = from; m <= to && out.length < 240; m = addMonths(m, 1)) out.push(m);
  return out;
}

function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length <= 3) return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
}

function monthStrip(coverage: Coverage, expected: string): CfoPlace['months'] {
  const first = coverage.latest ? monthOf(coverage.from) : expected;
  const from = addMonths(expected, 1 - STRIP_MONTHS);
  return monthsBetween(first > from ? first : from, expected).map((month) => ({
    month,
    state: coverage.unreconciledMonths.includes(month) ? 'unbalanced' : !coverage.latest || coverage.missingMonths.includes(month) ? 'missing' : 'have',
  }));
}

const under = (category: string, root: string) => category === root || category.startsWith(`${root}.`);

/** What a transaction does to the month. Transfers and money moved into assets are neither. */
export function flowKind(category: string | null, amountCents: number, merchant: string, isCard: boolean): 'in' | 'out' | 'unsorted-in' | 'unsorted-out' | 'moved' {
  if (Math.abs(amountCents) >= CAPITAL_MIN_CENTS) return 'moved';
  if (category) {
    if (['transfer', 'xfer', 'assets', 'liabilities'].some((root) => under(category, root))) return 'moved';
    // Money into investments is still the owner's. Costs an employer pays back, and the paying back, are not theirs.
    if (/(?:^|\.)(?:investment-transfers|claimable-expenses|claims-reimbursement|repayments)(?:\.|$)/.test(category)) return 'moved';
    if (under(category, 'income') || under(category, 'inc')) return amountCents > 0 ? 'in' : 'unsorted-out';
    return 'out'; // a refund is a positive amount in a spending category and lowers it
  }
  if (amountCents < 0) return 'unsorted-out';
  if (/\binterest (credit|earned)/i.test(merchant)) return 'in';
  // Money into a card with no category is its bill being paid, or a refund: never income.
  return isCard ? 'moved' : 'unsorted-in';
}

export class CfoService {
  constructor(private db: Database.Database, private now: () => number = Date.now) {}

  snapshot(household = hh()): CfoSnapshot {
    const now = this.now();
    const expected = this.latestExpectedMonth(now);
    const ledger = this.ledgerPlaces(household, expected);
    const entered = this.enteredPlaces(household, now);
    const places = [...ledger.map((row) => row.place), ...entered.map((row) => row.place)];

    const known = places.filter((p) => p.balanceCents !== null);
    const missing = places.filter((p) => p.balanceCents === null);
    const behind = places.filter((p) => p.balanceCents !== null && p.status === 'behind');
    const total = (kinds: Array<CfoPlace['kind']>) =>
      known.filter((p) => kinds.includes(p.kind)).reduce((sum, p) => sum + p.balanceCents!, 0);
    const unlisted = places.some((p) => p.kind === 'property') ? [] : this.unlistedPurchases(household);
    const complete = places.length > 0 && missing.length === 0 && behind.length === 0 && unlisted.length === 0;

    const flow = this.flow(household, ledger, expected, entered.filter((row) => row.place.kind === 'cash').map((row) => row.place.name));
    const cashPlaces = places.filter((p) => p.kind === 'cash' || p.kind === 'card');
    const cashCents = cashPlaces.length > 0 && cashPlaces.every((p) => p.status === 'current') ? total(['cash', 'card']) : null;
    const spend = flow.monthlyOutCents !== null && flow.monthlyOutCents > 0 ? flow.monthlyOutCents : null;
    const runwayMonths = cashCents !== null && spend ? Math.max(0, cashCents / spend) : null;

    const { year, costs: _costs, isOneOff: _isOneOff, ...shown } = flow;
    const unsortedShare = year.totalCents > 0 ? year.unsortedCents / year.totalCents : 0;
    const provisional = [
      ...(!flow.complete ? ['Some recent months or accounts are missing.'] : []),
      ...(year.months.length > 0 && year.months.length < YEAR_BASIS_MIN ? [`Only ${year.months.length} full month${year.months.length === 1 ? '' : 's'} to go on.`] : []),
      ...(unsortedShare >= UNSORTED_SPEND_SHARE ? [`${Math.round(unsortedShare * 100)}% of the spending has no category yet. It counts from Independence up.`] : []),
    ];
    const plan = buildPlan({
      byCategory: year.byCategory,
      unsortedCents: year.unsortedCents,
      months: year.months,
      settings: new PlanSettingsStore(this.db).read(household),
      // Loans are not taken off here: their repayments are already in the yearly cost.
      fundsCents: complete ? total(['cash', 'card', 'invested']) : null,
      provisional,
    });
    const saved = flow.monthlyInCents !== null && flow.monthlyOutCents !== null ? flow.monthlyInCents - flow.monthlyOutCents : null;

    const facts = {
      now, expected, places, missing, behind, unlisted, flow: shown, runwayMonths, spend, saved, plan,
      debts: entered.filter((row) => row.place.kind === 'debt' && (row.place.balanceCents ?? 0) < 0),
    };
    const action = this.nextStep(facts);

    return {
      asOf: now,
      currency: 'SGD',
      netWorth: {
        cents: complete ? known.reduce((sum, p) => sum + p.balanceCents!, 0) : null,
        complete,
        oldestAsOf: known.length > 0 ? Math.min(...known.map((p) => p.asOf!)) : null,
        countedPlaces: known.length,
        missing: missing.map((p) => p.name),
        behind: behind.map((p) => p.name),
        unlisted,
      },
      flow: shown,
      runway: {
        months: runwayMonths,
        cashCents,
        complete: runwayMonths !== null,
      },
      plan,
      action,
      places,
      folder: this.folder(household, expected),
    };
  }

  /** What the budget is made from: the complete months' costs, the costs since `from`, and what tells a one-off apart. */
  spending(from: string, household = hh()): { months: CfoMonth[]; past: Cost[]; recent: Cost[]; isOneOff: (cost: Cost) => boolean; accounts: CfoPlace[] } {
    const ledger = this.ledgerPlaces(household, this.latestExpectedMonth(this.now()));
    const { months, costs, isOneOff } = this.flow(household, ledger, this.latestExpectedMonth(this.now()), []);
    const accounts = ledger.map((row) => row.place).filter((place) => place.kind === 'cash' || place.kind === 'card');
    return {
      months, isOneOff, accounts,
      past: costs.filter((cost) => months.some((row) => row.month === cost.month)),
      recent: monthsBetween(from, monthOf(this.now())).flatMap((month) => this.moved(household, accounts, month).costs),
    };
  }

  // ---- places the owner lists -------------------------------------------------------------------

  /** Adds a place, or updates the one with that name. A newer statement notice moves the date on. */
  savePlace(input: { name: string; kind: WealthKind; annualRateBps?: number | null; lastNoticeAt?: number | null }, household = hh()): string {
    const existing = this.db.prepare('SELECT id FROM wealth_places WHERE household_id = ? AND name = ?').get(household, input.name) as { id: string } | undefined;
    const id = existing?.id ?? crypto.randomBytes(8).toString('hex');
    this.db.prepare(`
      INSERT INTO wealth_places (id, household_id, name, kind, annual_rate_bps, last_notice_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (household_id, name) DO UPDATE SET
        kind = excluded.kind,
        annual_rate_bps = COALESCE(excluded.annual_rate_bps, annual_rate_bps),
        last_notice_at = MAX(COALESCE(last_notice_at, 0), COALESCE(excluded.last_notice_at, 0))
    `).run(id, household, input.name, input.kind, input.annualRateBps ?? null, input.lastNoticeAt ?? null, this.now());
    return id;
  }

  /** Records what a place held on a date. Debts are stored as money owed, so always negative. */
  recordBalance(placeId: string, balanceCents: number, asOf: number, household = hh()): boolean {
    const place = this.db.prepare('SELECT kind FROM wealth_places WHERE id = ? AND household_id = ?').get(placeId, household) as { kind: WealthKind } | undefined;
    if (!place) return false;
    this.db.prepare('INSERT INTO wealth_balances (id, household_id, place_id, as_of, balance_cents, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(crypto.randomBytes(8).toString('hex'), household, placeId, asOf, place.kind === 'debt' ? -Math.abs(balanceCents) : balanceCents, this.now());
    return true;
  }

  /** A balance the owner saw for an account that has statements. Signed: owed on a card is negative. */
  recordAccountBalance(accountId: string, balanceCents: number, asOf: number, household = hh()): boolean {
    if (!this.db.prepare('SELECT 1 FROM accounts WHERE id = ? AND household_id = ?').get(accountId, household)) return false;
    this.db.prepare('INSERT OR REPLACE INTO account_balances (account_id, household_id, as_of, balance_cents, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(accountId, household, asOf, balanceCents, this.now());
    return true;
  }

  /** When the statement folder was last read, what it held back, and which months have a payslip. */
  private folder(household: string, expected: string): CfoSnapshot['folder'] {
    const row = this.db.prepare('SELECT checked_at, held FROM folder_checks WHERE household_id = ?').get(household) as { checked_at: number; held: string } | undefined;
    const have = new Set((this.db.prepare('SELECT DISTINCT month FROM payslips WHERE household_id = ?').all(household) as Array<{ month: string }>).map((slip) => slip.month));
    const first = [...have].sort()[0];
    const from = addMonths(expected, 1 - STRIP_MONTHS);
    return {
      checkedAt: row?.checked_at ?? null,
      held: row ? JSON.parse(row.held) as Array<{ name: string; reason: string }> : [],
      payslips: first ? monthsBetween(first > from ? first : from, expected).map((month) => ({ month, state: have.has(month) ? 'have' as const : 'missing' as const })) : [],
    };
  }

  /** The owner no longer uses this place. Its history stays. */
  closePlace(placeId: string, household = hh()): boolean {
    return this.db.prepare('UPDATE wealth_places SET closed_at = ? WHERE id = ? AND household_id = ? AND closed_at IS NULL')
      .run(this.now(), placeId, household).changes > 0;
  }

  // ---- facts ------------------------------------------------------------------------------------

  private latestExpectedMonth(now: number): string {
    const day = new Date(now + SGT_MS).getUTCDate();
    return addMonths(monthOf(now), day >= STATEMENTS_OUT_BY_DAY ? -1 : -2);
  }

  private ledgerPlaces(household: string, expected: string): Array<{ place: CfoPlace; coverage: Coverage }> {
    const accounts = this.db.prepare(
      'SELECT id, name, account_group FROM accounts WHERE household_id = ? AND closed_at IS NULL ORDER BY name',
    ).all(household) as Array<{ id: string; name: string; account_group: string }>;
    return accounts.map((account) => {
      const isCard = account.account_group === 'credit';
      const coverage = this.coverage(account.id, isCard, expected);
      const newest = this.db.prepare('SELECT MAX(timestamp) AS t FROM transactions WHERE account_id = ?').get(account.id) as { t: number | null };
      // A balance seen since the newest statement is nearer the truth. It proves no month.
      const seen = this.db.prepare('SELECT as_of, balance_cents FROM account_balances WHERE account_id = ? AND as_of > ? ORDER BY as_of DESC LIMIT 1')
        .get(account.id, coverage.latest?.end_date ?? 0) as { as_of: number; balance_cents: number } | undefined;
      const closing = seen?.balance_cents ?? coverage.latest?.closing_balance_cents ?? null;
      return {
        coverage,
        place: {
          id: account.id,
          source: 'statements',
          name: account.name,
          kind: isCard ? 'card' : account.account_group === 'tracking' ? 'retirement' : 'cash',
          // Card statements are stored signed: owed is negative, and a card in credit is money the owner has.
          balanceCents: closing,
          asOf: seen?.as_of ?? coverage.latest?.end_date ?? null,
          status: closing === null ? 'no-data' : coverage.missingMonths.length + coverage.unreconciledMonths.length > 0 ? 'behind' : 'current',
          missingMonths: coverage.missingMonths,
          unreconciledMonths: coverage.unreconciledMonths,
          months: monthStrip(coverage, expected),
          latestTransactionAt: newest.t,
          lastNoticeAt: null,
        },
      };
    });
  }

  /**
   * Which months an account's statements prove. When one statement opens on the balance the previous
   * one closed on, nothing is missing between them, whatever their printed dates say. When it does
   * not, the months from that closing to that opening are missing.
   */
  private coverage(accountId: string, isCard: boolean, expected: string): Coverage {
    const all = this.db.prepare(`
      SELECT start_date, end_date, opening_balance_cents, closing_balance_cents, status FROM statement_periods
      WHERE account_id = ? AND start_date > 0 AND end_date > 0 ORDER BY end_date, start_date
    `).all(accountId) as PeriodRow[];
    const periods = all.filter((period) => period.status === 'balanced');
    const unreconciled = [...new Set(all.filter((period) => period.status !== 'balanced')
      .map((period) => monthOf(isCard ? period.end_date : period.end_date - EDGE_MS)))].sort();
    const first = periods[0];
    const latest = periods[periods.length - 1];
    if (!first || !latest) return { from: Infinity, to: -Infinity, missingMonths: [], unreconciledMonths: unreconciled, latest: null, startsAtZero: false };
    const missing = new Set<string>();
    for (let i = 1; i < periods.length; i++) {
      const before = periods[i - 1]!;
      const after = periods[i]!;
      const chained = before.closing_balance_cents === after.opening_balance_cents;
      if (chained || after.start_date <= before.end_date + DAY_MS) continue;
      for (const month of monthsBetween(monthOf(before.end_date + EDGE_MS), monthOf(after.start_date - EDGE_MS))) missing.add(month);
    }
    // A card's cycle closes before the month does, so its statement for a month is the one dated in it.
    const lastMonth = isCard ? monthOf(latest.end_date) : addMonths(monthOf(latest.end_date + EDGE_MS), -1);
    for (const month of monthsBetween(addMonths(lastMonth, 1), expected)) missing.add(month);
    return {
      // A first statement that starts mid-month says nothing about the days before it.
      from: monthStart(addMonths(monthOf(first.start_date - EDGE_MS), 1)),
      to: latest.end_date,
      missingMonths: [...missing].filter((month) => !unreconciled.includes(month)).sort(),
      unreconciledMonths: unreconciled,
      latest,
      startsAtZero: first.opening_balance_cents === 0,
    };
  }

  private enteredPlaces(household: string, now: number): Array<{ place: CfoPlace; rateBps: number | null }> {
    const rows = this.db.prepare(`
      SELECT p.id, p.name, p.kind, p.annual_rate_bps, p.last_notice_at, b.balance_cents, b.as_of
      FROM wealth_places p
      LEFT JOIN wealth_balances b ON b.id = (
        SELECT id FROM wealth_balances WHERE place_id = p.id ORDER BY as_of DESC, created_at DESC LIMIT 1
      )
      WHERE p.household_id = ? AND p.closed_at IS NULL ORDER BY p.name
    `).all(household) as Array<{ id: string; name: string; kind: WealthKind; annual_rate_bps: number | null; last_notice_at: number | null; balance_cents: number | null; as_of: number | null }>;
    return rows.map((row) => ({
      rateBps: row.annual_rate_bps,
      place: {
        id: row.id,
        source: 'entered',
        name: row.name,
        kind: row.kind,
        balanceCents: row.balance_cents,
        asOf: row.as_of,
        status: row.balance_cents === null ? 'no-data' : now - row.as_of! > BALANCE_STALE_DAYS * DAY_MS ? 'behind' : 'current',
        missingMonths: [],
        unreconciledMonths: [],
        months: [],
        latestTransactionAt: null,
        lastNoticeAt: row.last_notice_at || null,
      },
    }));
  }

  /** Money paid out in one piece that is too large to be spending, with no matching deposit in another account. */
  private unlistedPurchases(household: string): string[] {
    const rows = this.db.prepare(`
      SELECT t.timestamp FROM transactions t
      WHERE t.household_id = ? AND t.amount_cents <= ? AND t.linked_transaction_id IS NULL AND t.state != 'pending'
        AND NOT EXISTS (
          SELECT 1 FROM transactions o WHERE o.household_id = t.household_id AND o.account_id != t.account_id
            AND o.amount_cents = -t.amount_cents AND ABS(o.timestamp - t.timestamp) <= ?
        )
      ORDER BY t.timestamp
    `).all(household, -CAPITAL_MIN_CENTS, 5 * DAY_MS) as Array<{ timestamp: number }>;
    return rows.map((row) => `what you bought with the large payment on ${dayName(row.timestamp)}`);
  }

  /** Income and costs in one month, whether or not the month is complete. Own transfers are neither. */
  private moved(household: string, accounts: CfoPlace[], month: string): Moved {
    const cardIds = new Set(accounts.filter((place) => place.kind === 'card').map((place) => place.id));
    const rows = this.db.prepare(`
      SELECT account_id, amount_cents, category, merchant_text, timestamp,
        (SELECT MAX(p.reimbursed_cents) FROM payslips p WHERE p.transaction_id = transactions.id) AS reimbursed_cents
      FROM transactions
      WHERE household_id = ? AND timestamp >= ? AND timestamp < ? AND linked_transaction_id IS NULL
        AND account_id IN (${accounts.map(() => '?').join(',')})
    `).all(household, monthStart(month), monthStart(addMonths(month, 1)), ...accounts.map((place) => place.id)) as Array<{ account_id: string; amount_cents: number; category: string | null; merchant_text: string; timestamp: number; reimbursed_cents: number | null }>;
    const out: Moved = { inCents: 0, unsortedInCents: 0, costs: [] };
    for (const tx of rows) {
      const kind = flowKind(tx.category, tx.amount_cents, tx.merchant_text, cardIds.has(tx.account_id));
      // Costs the employer paid back with the salary are not income.
      if (kind === 'in') out.inCents += tx.amount_cents - (tx.reimbursed_cents ?? 0);
      else if (kind === 'out' || kind === 'unsorted-out') {
        out.costs.push({ month, cents: -tx.amount_cents, payee: normalizeMerchantKey(tx.merchant_text) || tx.merchant_text, category: tx.category, text: tx.merchant_text, at: tx.timestamp });
      } else if (kind === 'unsorted-in') out.unsortedInCents += tx.amount_cents;
    }
    return out;
  }

  /** Months in which every cash and card account is proved complete, and what moved in them. */
  private flow(household: string, ledger: Array<{ place: CfoPlace; coverage: Coverage }>, expected: string, leavesOut: string[]): CfoSnapshot['flow'] & { year: YearOfSpending; costs: Cost[]; isOneOff: (cost: Cost) => boolean } {
    const spending = ledger.filter((row) => row.place.kind === 'cash' || row.place.kind === 'card');
    const covered = spending.filter((row) => row.coverage.latest);
    const months: CfoMonth[] = [];
    const spent: Cost[] = [];
    if (covered.length > 0 && covered.length === spending.length) {
      // An account that opens on zero began then; any other has history we have not seen.
      const from = monthOf(Math.max(...covered.filter((r) => !r.coverage.startsAtZero).map((r) => r.coverage.from),
        covered.every((r) => r.coverage.startsAtZero) ? Math.min(...covered.map((r) => r.coverage.from)) : -Infinity));
      for (const month of monthsBetween(from, expected).slice(-36)) {
        const end = monthStart(addMonths(month, 1));
        // A card closes mid-month, so its next statement is what completes the month. Alerts are not proof.
        const proved = covered.every(({ place, coverage }) => !place.missingMonths.includes(month)
          && !place.unreconciledMonths.includes(month) && coverage.to >= end - EDGE_MS);
        if (!proved) continue;
        const { costs, ...money } = this.moved(household, spending.map((r) => r.place), month);
        spent.push(...costs);
        months.push({ month, ...money, outCents: 0, oneOffCents: 0, unsortedOutCents: 0 });
      }
    }
    const income = months.reduce((acc, m) => acc + m.inCents, 0) / Math.max(1, months.length);
    const large = income > 0 ? income * ONE_OFF_INCOME_SHARE : Infinity;
    const largeMonths = new Map<string, Set<string>>();
    for (const { month, cents, payee } of spent) {
      if (Math.abs(cents) > large) largeMonths.set(payee, (largeMonths.get(payee) ?? new Set()).add(month));
    }
    const isOneOff = ({ cents, payee, text }: Cost) => (Math.abs(cents) > large && (largeMonths.get(payee)?.size ?? 0) < REGULAR_MONTHS)
      || HOME_FIT_OUT.test(normalizeMerchantKey(text));
    const everyday: Array<{ month: string; category: string; cents: number }> = [];
    for (const cost of spent) {
      const { month, cents, category } = cost;
      const row = months.find((m) => m.month === month)!;
      if (isOneOff(cost)) {
        row.oneOffCents += cents;
        continue;
      }
      row.outCents += cents;
      if (category) everyday.push({ month, category, cents });
      else row.unsortedOutCents += cents;
    }
    const basis = months.slice(-FLOW_MONTHS);
    const yearMonths = months.slice(-12);
    const year: YearOfSpending = {
      months: yearMonths.map((m) => m.month),
      byCategory: new Map(),
      unsortedCents: yearMonths.reduce((acc, m) => acc + m.unsortedOutCents, 0),
      totalCents: yearMonths.reduce((acc, m) => acc + m.outCents, 0),
    };
    for (const e of everyday) if (year.months.includes(e.month)) year.byCategory.set(e.category, (year.byCategory.get(e.category) ?? 0) + e.cents);
    const sum = (pick: (m: CfoMonth) => number) => basis.reduce((acc, m) => acc + pick(m), 0);
    const byCategory = new Map<string, number>();
    for (const e of everyday) if (basis.some((m) => m.month === e.month)) byCategory.set(e.category, (byCategory.get(e.category) ?? 0) + e.cents);
    const top = [...byCategory].sort((x, y) => y[1] - x[1])[0];
    const totalIn = sum((m) => m.inCents);
    const totalOut = sum((m) => m.outCents);
    const unsortedInCents = sum((m) => m.unsortedInCents);
    // One month of slack: a card's next statement is what completes the month before it.
    const current = basis.length > 0 && basis[basis.length - 1]!.month >= addMonths(expected, -1);
    // Income that is not sorted could be anything from pay to a loan, so more than a little of it blocks the averages.
    const complete = current && leavesOut.length === 0 && unsortedInCents <= totalIn * UNSORTED_IN_SHARE;
    return {
      year, costs: spent, isOneOff,
      months: yearMonths,
      basis: basis.map((m) => m.month),
      current,
      complete,
      accounts: covered.map((row) => row.place.name),
      monthlyInCents: complete ? Math.round(totalIn / basis.length) : null,
      monthlyOutCents: complete ? Math.round(totalOut / basis.length) : null,
      savingsRate: complete && totalIn > 0 ? (totalIn - totalOut) / totalIn : null,
      unsortedShare: basis.length && totalOut > 0 ? sum((m) => m.unsortedOutCents) / totalOut : null,
      unsortedInCents,
      oneOffCents: sum((m) => m.oneOffCents),
      leavesOut,
      largestCategory: complete && top && top[1] > 0 && totalOut > 0
        ? { label: top[0].split('.').pop()!.replace(/-/g, ' '), share: top[1] / totalOut }
        : null,
    };
  }

  // ---- the one next step ------------------------------------------------------------------------

  private nextStep(f: {
    now: number; expected: string; places: CfoPlace[]; missing: CfoPlace[]; behind: CfoPlace[]; unlisted: string[];
    flow: CfoSnapshot['flow']; runwayMonths: number | null; spend: number | null; saved: number | null; plan: Plan;
    debts: Array<{ place: CfoPlace; rateBps: number | null }>;
  }): CfoAction {
    const entered = [...f.missing, ...f.behind].filter((p) => p.source === 'entered');
    if (entered.length > 0) {
      const never = entered.filter((p) => p.balanceCents === null);
      return {
        kind: 'enter-balances',
        title: `Enter ${entered.length === 1 ? 'the balance' : `${entered.length} balances`} for ${listNames(entered.map((p) => p.name))}`,
        evidence: never.length > 0
          ? `Your level can’t be worked out while ${never.length} of ${f.places.length} places ${never.length === 1 ? 'has' : 'have'} no balance.`
          : `These balances are more than ${BALANCE_STALE_DAYS} days old.`,
        placeIds: entered.map((p) => p.id),
      };
    }
    const short = f.places.filter((p) => p.source === 'statements' && p.status !== 'current');
    if (short.length > 0) {
      const months = [...new Set(short.flatMap((p) => [...p.missingMonths, ...p.unreconciledMonths]))].sort();
      return {
        kind: 'add-statements',
        title: `Add statements for ${listNames(short.map((p) => p.name))}`,
        evidence: `${months.length ? `Missing ${monthRange(months)}. ` : ''}${f.flow.basis.length
          ? `Income and spending are complete only up to ${monthName(f.flow.basis[f.flow.basis.length - 1]!)}.`
          : 'No month is complete yet, so income and spending cannot be worked out.'}`,
        placeIds: short.map((p) => p.id),
      };
    }
    if (f.unlisted.length > 0) {
      return {
        kind: 'add-place',
        title: `Add ${f.unlisted[0]}`,
        evidence: 'If it is a home, add it as property and add any loan as debt. Net worth stays hidden until it is listed.',
        placeIds: [],
      };
    }
    if (!f.flow.complete) {
      return {
        kind: 'sort-income',
        title: f.flow.leavesOut.length > 0 ? `Add statements for ${listNames(f.flow.leavesOut)}` : 'Say what your unsorted deposits are',
        evidence: 'Your level waits for this, because a figure from part of the picture would be wrong.',
        placeIds: [],
      };
    }
    const pct = (value: number) => `${Math.round(value * 100)}%`;
    const top = f.flow.largestCategory;
    if (f.saved === null || f.saved <= 0 || f.flow.savingsRate === null) {
      return {
        kind: 'cut-category',
        title: top ? `Look for cuts in ${top.label}` : 'Sort your spending so the leaks show',
        evidence: `${f.flow.savingsRate === null ? 'No income is recorded' : `Everyday spending was ${pct(1 - f.flow.savingsRate)} of income`} over ${monthRange(f.flow.basis)}, before one-off costs, so nothing moves toward a level.${top ? ` ${top.label} was ${pct(top.share)} of spending, the largest part.` : ''}`,
        placeIds: [],
      };
    }
    if (f.runwayMonths !== null && f.runwayMonths < TARGET_RUNWAY_MONTHS) {
      const wait = Math.ceil(((TARGET_RUNWAY_MONTHS - f.runwayMonths) * f.spend!) / f.saved);
      return {
        kind: 'build-buffer',
        title: `Grow cash to ${TARGET_RUNWAY_MONTHS} months of spending`,
        evidence: `Cash covers ${f.runwayMonths.toFixed(1)} months. At the current saving rate that takes about ${wait} more month${wait === 1 ? '' : 's'}.`,
        placeIds: [],
      };
    }
    const bad = f.debts.filter((d) => (d.rateBps ?? 0) >= BAD_DEBT_BPS).sort((a, b) => b.rateBps! - a.rateBps!)[0];
    if (bad) {
      return {
        kind: 'clear-debt',
        title: `Pay down ${bad.place.name} first`,
        evidence: `It costs ${(bad.rateBps! / 100).toFixed(1)}% a year, the most of any debt here.`,
        placeIds: [bad.place.id],
      };
    }
    const next = LEVELS.find((level) => level.id === f.plan.next);
    if (!next || f.plan.levels.find((level) => level.id === next.id)!.yearlyCents === null) {
      return {
        kind: 'name-luxuries',
        title: next ? `Name what ${next.name} means to you` : 'Check the plan once a year',
        evidence: next ? 'Every level with a price is paid for. The next one needs a list from you.' : 'Your money covers all five levels.',
        placeIds: [],
      };
    }
    // Which moves the next level closer in a year: investing what is saved, or trimming the largest cost?
    const dollars = (cents: number) => `S$${Math.round(cents / 100).toLocaleString('en-SG')}`;
    const saving = f.saved * 12;
    const cost = top ? top.share * f.spend! * 12 * TRIM : 0;
    const trimmed = cost + cost / f.plan.settings.withdrawalRate;
    if (top && trimmed > saving) {
      return {
        kind: 'cut-category',
        title: `Trim ${top.label} by ${pct(TRIM)}`,
        evidence: `It saves ${dollars(cost)} a year and lowers what your lifestyle needs by ${dollars(cost / f.plan.settings.withdrawalRate)}. A year of saving adds ${dollars(saving)}.`,
        placeIds: [],
      };
    }
    return {
      kind: 'invest-surplus',
      title: 'Invest what you save each month, automatically',
      evidence: `You keep ${pct(f.flow.savingsRate)} of income: ${dollars(saving)} a year toward ${next.name}.`,
      placeIds: [],
    };
  }
}
