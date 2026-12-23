import crypto from 'crypto';
import type Database from 'better-sqlite3';
import { normalizeMerchantKey } from '../categoriser/normalize.js';
import { hh } from '../lib/tenancy.js';

/**
 * The owner's money in one set of facts: what they are worth, what came in and went out, how long the
 * cash lasts, how far financial freedom is, and one next step. Every figure is computed here, from
 * statements and dated balances; none comes from a model. A figure that rests on missing or old
 * accounts says so (`complete: false`, `missing`), so no reader can take it for the whole picture.
 */

export const WEALTH_KINDS = ['cash', 'invested', 'retirement', 'property', 'debt'] as const;
export type WealthKind = (typeof WEALTH_KINDS)[number];

/** Yearly withdrawal the freedom number assumes: 4%, so 25 years of spending. */
export const WITHDRAWAL_RATE = 0.04;
/** Growth after inflation assumed when estimating the years left. */
export const REAL_RETURN = 0.04;
export const TARGET_SAVINGS_RATE = 0.2;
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
const BALANCE_STALE_DAYS = 62;
/** Banks issue a month's statement by about this day of the next month. */
const STATEMENTS_OUT_BY_DAY = 12;
const DAY_MS = 86_400_000;
const SGT_MS = 8 * 3_600_000;
/** Statement dates are day-level and some banks close a month a day or two early. */
const EDGE_MS = 3 * DAY_MS;

export type StageId = 'truth' | 'leaks' | 'buffer' | 'debt' | 'invest' | 'freedom';
export const STAGES: Array<{ id: StageId; label: string }> = [
  { id: 'truth', label: 'Know the truth' },
  { id: 'leaks', label: 'Stop leaks' },
  { id: 'buffer', label: 'Build the buffer' },
  { id: 'debt', label: 'Clear bad debt' },
  { id: 'invest', label: 'Invest on autopilot' },
  { id: 'freedom', label: 'Freedom' },
];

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
}

export interface CfoAction {
  kind: 'enter-balances' | 'add-statements' | 'cut-category' | 'build-buffer' | 'clear-debt' | 'invest-surplus' | 'review-yearly';
  title: string;
  evidence: string;
  placeIds: string[];
}

export interface BalanceSuggestion {
  placeId: string;
  /** Input-ready: positive for a debt (money owed), signed otherwise. */
  amountCents: number;
  asOf: number;
  source: 'statement' | 'email';
  label: 'found, please confirm';
  evidence: string;
}

export interface DocumentReader {
  retrieve(hash: string): Promise<Buffer>;
}

export interface CfoSnapshot {
  asOf: number;
  currency: 'SGD';
  netWorth: {
    cents: number | null;
    complete: boolean;
    /** Oldest balance inside the total. */
    oldestAsOf: number | null;
    countedPlaces: number;
    missing: string[];
    behind: string[];
  };
  flow: {
    /** Complete months only, oldest first, at most 12. */
    months: CfoMonth[];
    /** The averages below use the last complete months, up to three. */
    basis: string[];
    current: boolean;
    monthlyInCents: number | null;
    monthlyOutCents: number | null;
    savingsRate: number | null;
    unsortedShare: number | null;
    /** Money in with no category; never counted as income. */
    unsortedInCents: number;
    /** One-off costs in the basis months. Not in the averages, and always shown beside them. */
    oneOffCents: number;
    /** Cash places without statements here: what moves through them is not in any month. */
    leavesOut: string[];
    /** The biggest category of everyday spending in the basis months, and its share of it. */
    largestCategory: { label: string; share: number } | null;
  };
  runway: { months: number | null; cashCents: number | null; complete: boolean };
  freedom: {
    targetCents: number | null;
    fundsCents: number | null;
    progress: number | null;
    yearsLeft: number | null;
    complete: boolean;
    assumptions: string[];
  };
  stage: { id: StageId; index: number; label: string; of: number };
  action: CfoAction;
  places: CfoPlace[];
}

interface PeriodRow { start_date: number; end_date: number; opening_balance_cents: number; closing_balance_cents: number }
interface Coverage { from: number; to: number; missingMonths: string[]; latest: PeriodRow | null; startsAtZero: boolean }

export function monthOf(ts: number): string {
  return new Date(ts + SGT_MS).toISOString().slice(0, 7);
}

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}

function monthStart(month: string): number {
  return Date.parse(`${month}-01T00:00:00Z`) - SGT_MS;
}

function monthName(month: string): string {
  return new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-SG', { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function monthRange(months: string[]): string {
  const first = months[0]!;
  const last = months[months.length - 1]!;
  return first === last ? monthName(first) : `${monthName(first)} to ${monthName(last)}`;
}

function dayName(ts: number): string {
  return new Date(ts).toLocaleDateString('en-SG', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Singapore' });
}

function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let m = from; m <= to && out.length < 240; m = addMonths(m, 1)) out.push(m);
  return out;
}

function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length <= 3) return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
}

const under = (category: string, root: string) => category === root || category.startsWith(`${root}.`);

/** What a transaction does to the month. Transfers and money moved into assets are neither. */
export function flowKind(category: string | null, amountCents: number, merchant: string, isCard: boolean): 'in' | 'out' | 'unsorted-in' | 'unsorted-out' | 'moved' {
  if (Math.abs(amountCents) >= CAPITAL_MIN_CENTS) return 'moved';
  if (category) {
    if (['transfer', 'xfer', 'assets', 'liabilities'].some((root) => under(category, root))) return 'moved';
    if (under(category, 'income') || under(category, 'inc')) return 'in';
    return 'out'; // a refund is a positive amount in a spending category and lowers it
  }
  if (amountCents < 0) return 'unsorted-out';
  if (/\binterest (credit|earned)/i.test(merchant)) return 'in';
  // Money into a card with no category is its bill being paid, or a refund: never income.
  return isCard ? 'moved' : 'unsorted-in';
}

function normalizedName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function placeMatchesAccount(placeName: string, accountName: string, aliasesJson: string | null): boolean {
  const place = normalizedName(placeName);
  if (!place) return false;
  let aliases: string[] = [];
  try {
    const parsed = JSON.parse(aliasesJson || '[]') as unknown;
    if (Array.isArray(parsed)) aliases = parsed.filter((v): v is string => typeof v === 'string');
  } catch {
    aliases = [];
  }
  return [accountName, ...aliases].some((candidate) => {
    const account = normalizedName(candidate);
    return account.length > 0 && (account === place || account.includes(place) || place.includes(account));
  });
}

const EMAIL_BALANCE_PATTERNS = [
  /(?:total|closing|statement|portfolio|account|net)\s+(?:balance|value|assets|asset value)\b[^.\n]{0,50}?(?:S\$|SGD|USD|HKD|A\$|US\$|\$|€|£)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i,
  /(?:balance|amount due|outstanding|portfolio value|account value|total assets|net asset value)\b[^.\n]{0,50}?(?:S\$|SGD|USD|HKD|A\$|US\$|\$|€|£)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i,
  /(?:S\$|SGD|USD|HKD|A\$|US\$|\$|€|£)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)[^\n]{0,25}?(?:balance|amount due|outstanding|portfolio value|total value|total assets|net asset value)\b/i,
];

export function balanceFromStoredEmail(text: string): number | null {
  for (const pattern of EMAIL_BALANCE_PATTERNS) {
    const match = text.match(pattern);
    if (!match) continue;
    const raw = match[1]!;
    if (!raw.includes('.') && raw.replace(/[^0-9]/g, '').length < 3) continue;
    const value = Number(raw.replace(/,/g, ''));
    if (!Number.isFinite(value) || value <= 0) continue;
    const cents = Math.round(value * 100);
    if (cents > 0 && cents <= 1e14) return cents;
  }
  return null;
}

function emailDate(text: string, fallback: number): number {
  const match = text.match(/^Date:\s*(.+)$/im);
  if (match) {
    const parsed = Date.parse(match[1]!.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export class CfoService {
  constructor(private db: Database.Database, private now: () => number = Date.now, private documents?: DocumentReader) {}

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
    const complete = places.length > 0 && missing.length === 0 && behind.length === 0;

    const flow = this.flow(household, ledger, expected, entered.filter((row) => row.place.kind === 'cash').map((row) => row.place.name));
    const cashPlaces = places.filter((p) => p.kind === 'cash' || p.kind === 'card');
    const cashCents = cashPlaces.some((p) => p.balanceCents !== null) ? total(['cash', 'card']) : null;
    const spend = flow.monthlyOutCents !== null && flow.monthlyOutCents > 0 ? flow.monthlyOutCents : null;
    const runwayMonths = cashCents !== null && spend ? Math.max(0, cashCents / spend) : null;

    const fundsCents = known.length > 0 ? total(['cash', 'card', 'invested', 'debt']) : null;
    const targetCents = spend ? Math.round((spend * 12) / WITHDRAWAL_RATE) : null;
    const progress = targetCents && fundsCents !== null ? Math.max(0, fundsCents / targetCents) : null;
    const saved = flow.monthlyInCents !== null && flow.monthlyOutCents !== null ? flow.monthlyInCents - flow.monthlyOutCents : null;

    const facts = {
      now, expected, places, missing, behind, flow, runwayMonths, cashCents, spend, progress, saved,
      debts: entered.filter((row) => row.place.kind === 'debt' && (row.place.balanceCents ?? 0) < 0),
    };
    const { stage, action } = this.nextStep(facts);
    const index = STAGES.findIndex((s) => s.id === stage);

    return {
      asOf: now,
      currency: 'SGD',
      netWorth: {
        cents: known.length > 0 ? known.reduce((sum, p) => sum + p.balanceCents!, 0) : null,
        complete,
        oldestAsOf: known.length > 0 ? Math.min(...known.map((p) => p.asOf!)) : null,
        countedPlaces: known.length,
        missing: missing.map((p) => p.name),
        behind: behind.map((p) => p.name),
      },
      flow,
      runway: {
        months: runwayMonths,
        cashCents,
        complete: flow.current && cashPlaces.every((p) => p.status === 'current'),
      },
      freedom: {
        targetCents,
        fundsCents,
        progress,
        // An estimate from a partial picture would only mislead, so there is none.
        yearsLeft: complete && flow.current && targetCents && fundsCents !== null && saved !== null
          ? yearsToTarget(fundsCents, saved * 12, targetCents)
          : null,
        complete: complete && flow.current,
        assumptions: [
          'Freedom number = 25 times a year of everyday spending, which is a 4% yearly withdrawal.',
          'It counts cash and investments, less cards and loans. Property, CPF and SRS are left out because they are locked or lived in.',
          'Years left assume 4% growth a year after inflation and the same saving each month.',
        ],
      },
      stage: { id: stage, index, label: STAGES[index]!.label, of: STAGES.length },
      action,
      places,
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

  /** The owner no longer uses this place. Its history stays. */
  closePlace(placeId: string, household = hh()): boolean {
    return this.db.prepare('UPDATE wealth_places SET closed_at = ? WHERE id = ? AND household_id = ? AND closed_at IS NULL')
      .run(this.now(), placeId, household).changes > 0;
  }

  /**
   * A possible balance for each entered place that needs one, found in statements or emails already
   * stored in the app. Never saved: the owner confirms it before it becomes a balance.
   */
  async balanceSuggestions(household = hh()): Promise<BalanceSuggestion[]> {
    const now = this.now();
    const targetRows = this.db.prepare(`
      SELECT p.id, p.name, p.kind, b.balance_cents, b.as_of
      FROM wealth_places p
      LEFT JOIN wealth_balances b ON b.id = (
        SELECT id FROM wealth_balances WHERE place_id = p.id ORDER BY as_of DESC, created_at DESC LIMIT 1
      )
      WHERE p.household_id = ? AND p.closed_at IS NULL ORDER BY p.name
    `).all(household) as Array<{ id: string; name: string; kind: WealthKind; balance_cents: number | null; as_of: number | null }>;
    const targets = targetRows.filter((row) => row.balance_cents === null
      || row.as_of === null
      || now - row.as_of > BALANCE_STALE_DAYS * DAY_MS);
    if (targets.length === 0) return [];
    const found = new Map<string, BalanceSuggestion>();

    const statementRows = this.db.prepare(`
      SELECT a.name, a.aliases, p.closing_balance_cents, p.end_date
      FROM accounts a JOIN statement_periods p ON p.account_id = a.id
      WHERE a.household_id = ? AND p.start_date > 0 AND p.end_date > 0
        AND p.end_date = (
          SELECT MAX(p2.end_date) FROM statement_periods p2
          WHERE p2.account_id = a.id AND p2.start_date > 0 AND p2.end_date > 0
        )
      ORDER BY p.end_date DESC
    `).all(household) as Array<{ name: string; aliases: string | null; closing_balance_cents: number; end_date: number }>;
    for (const place of targets) {
      const match = statementRows.find((row) => placeMatchesAccount(place.name, row.name, row.aliases));
      if (!match) continue;
      const amountCents = place.kind === 'debt' ? Math.abs(match.closing_balance_cents) : match.closing_balance_cents;
      found.set(place.id, {
        placeId: place.id,
        amountCents,
        asOf: match.end_date,
        source: 'statement',
        label: 'found, please confirm',
        evidence: `Found in a stored statement dated ${dayName(match.end_date)}.`,
      });
    }

    if (this.documents) {
      const documents = this.db.prepare(`
        SELECT hash, uploaded_at FROM raw_documents
        WHERE household_id = ?
          AND (filename LIKE 'email_%' OR mime_type LIKE '%rfc822%' OR filename LIKE '%.eml')
          AND COALESCE(size_bytes, 0) BETWEEN 1 AND 1000000
        ORDER BY uploaded_at DESC LIMIT 120
      `).all(household) as Array<{ hash: string; uploaded_at: number }>;
      const remaining = new Map(targets.map((place) => [place.id, place]));
      for (const doc of documents) {
        if (remaining.size === 0) break;
        let text: string;
        try {
          const content = await this.documents.retrieve(doc.hash);
          if (content.includes(0)) continue;
          text = content.toString('utf8');
        } catch {
          continue;
        }
        const lower = text.toLowerCase();
        for (const place of [...remaining.values()]) {
          if (!lower.includes(place.name.toLowerCase())) continue;
          const cents = balanceFromStoredEmail(text);
          if (cents === null) continue;
          const suggestion: BalanceSuggestion = {
            placeId: place.id,
            amountCents: place.kind === 'debt' ? Math.abs(cents) : cents,
            asOf: emailDate(text, doc.uploaded_at),
            source: 'email',
            label: 'found, please confirm',
            evidence: `Found in a stored email dated ${dayName(emailDate(text, doc.uploaded_at))}.`,
          };
          const existing = found.get(place.id);
          if (!existing || suggestion.asOf > existing.asOf) found.set(place.id, suggestion);
          remaining.delete(place.id);
        }
      }
    }
    return targets.map((place) => found.get(place.id)).filter((row): row is BalanceSuggestion => Boolean(row));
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
      const closing = coverage.latest?.closing_balance_cents ?? null;
      return {
        coverage,
        place: {
          id: account.id,
          source: 'statements',
          name: account.name,
          kind: isCard ? 'card' : account.account_group === 'tracking' ? 'retirement' : 'cash',
          balanceCents: closing === null ? null : isCard ? -Math.abs(closing) : closing,
          asOf: coverage.latest?.end_date ?? null,
          status: closing === null ? 'no-data' : coverage.missingMonths.length > 0 ? 'behind' : 'current',
          missingMonths: coverage.missingMonths,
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
    const periods = this.db.prepare(`
      SELECT start_date, end_date, opening_balance_cents, closing_balance_cents FROM statement_periods
      WHERE account_id = ? AND start_date > 0 AND end_date > 0 ORDER BY end_date, start_date
    `).all(accountId) as PeriodRow[];
    const first = periods[0];
    const latest = periods[periods.length - 1];
    if (!first || !latest) return { from: Infinity, to: -Infinity, missingMonths: [], latest: null, startsAtZero: false };
    const missing = new Set<string>();
    for (let i = 1; i < periods.length; i++) {
      const before = periods[i - 1]!;
      const after = periods[i]!;
      const chained = isCard
        ? Math.abs(before.closing_balance_cents) === Math.abs(after.opening_balance_cents)
        : before.closing_balance_cents === after.opening_balance_cents;
      if (chained || after.start_date <= before.end_date + DAY_MS) continue;
      for (const month of monthsBetween(monthOf(before.end_date + EDGE_MS), monthOf(after.start_date - EDGE_MS))) missing.add(month);
    }
    // A card's cycle closes before the month does, so its statement for a month is the one dated in it.
    const lastMonth = isCard ? monthOf(latest.end_date) : addMonths(monthOf(latest.end_date + EDGE_MS), -1);
    for (const month of monthsBetween(addMonths(lastMonth, 1), expected)) missing.add(month);
    return {
      from: monthStart(monthOf(first.start_date)),
      to: latest.end_date,
      missingMonths: [...missing].sort(),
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
        latestTransactionAt: null,
        lastNoticeAt: row.last_notice_at || null,
      },
    }));
  }

  /** Months in which every cash and card account is proved complete, and what moved in them. */
  private flow(household: string, ledger: Array<{ place: CfoPlace; coverage: Coverage }>, expected: string, leavesOut: string[]): CfoSnapshot['flow'] {
    const spending = ledger.filter((row) => row.place.kind === 'cash' || row.place.kind === 'card');
    const covered = spending.filter((row) => row.coverage.latest);
    const months: CfoMonth[] = [];
    let unsortedInCents = 0;
    const spent: Array<{ row: CfoMonth; cents: number; payee: string; category: string | null }> = [];
    if (covered.length > 0 && covered.length === spending.length) {
      // An account that opens on zero began then; any other has history we have not seen.
      const from = monthOf(Math.max(...covered.filter((r) => !r.coverage.startsAtZero).map((r) => r.coverage.from),
        covered.every((r) => r.coverage.startsAtZero) ? Math.min(...covered.map((r) => r.coverage.from)) : -Infinity));
      const cardIds = new Set(spending.filter((r) => r.place.kind === 'card').map((r) => r.place.id));
      for (const month of monthsBetween(from, expected).slice(-36)) {
        const end = monthStart(addMonths(month, 1));
        // A card closes mid-month; bank alerts running past the month end cover the days after that.
        const proved = covered.every(({ place, coverage }) => !place.missingMonths.includes(month)
          && (coverage.to >= end - EDGE_MS
            || (place.kind === 'card' && coverage.to >= monthStart(month) && (place.latestTransactionAt ?? 0) >= end)));
        if (!proved) continue;
        const rows = this.db.prepare(`
          SELECT account_id, amount_cents, category, merchant_text FROM transactions
          WHERE household_id = ? AND timestamp >= ? AND timestamp < ? AND linked_transaction_id IS NULL
            AND account_id IN (${spending.map(() => '?').join(',')})
        `).all(household, monthStart(month), end, ...spending.map((r) => r.place.id)) as Array<{ account_id: string; amount_cents: number; category: string | null; merchant_text: string }>;
        const row: CfoMonth = { month, inCents: 0, outCents: 0, oneOffCents: 0, unsortedOutCents: 0 };
        for (const tx of rows) {
          const kind = flowKind(tx.category, tx.amount_cents, tx.merchant_text, cardIds.has(tx.account_id));
          if (kind === 'in') row.inCents += tx.amount_cents;
          else if (kind === 'out' || kind === 'unsorted-out') {
            spent.push({ row, cents: -tx.amount_cents, payee: normalizeMerchantKey(tx.merchant_text) || tx.merchant_text, category: tx.category });
          } else if (kind === 'unsorted-in') unsortedInCents += tx.amount_cents;
        }
        months.push(row);
      }
    }
    const income = months.reduce((acc, m) => acc + m.inCents, 0) / Math.max(1, months.length);
    const large = income > 0 ? income * ONE_OFF_INCOME_SHARE : Infinity;
    const largeMonths = new Map<string, Set<string>>();
    for (const { row, cents, payee } of spent) {
      if (Math.abs(cents) > large) largeMonths.set(payee, (largeMonths.get(payee) ?? new Set()).add(row.month));
    }
    const everyday: Array<{ month: string; category: string; cents: number }> = [];
    for (const { row, cents, payee, category } of spent) {
      if (Math.abs(cents) > large && largeMonths.get(payee)!.size < REGULAR_MONTHS) {
        row.oneOffCents += cents;
        continue;
      }
      row.outCents += cents;
      if (category) everyday.push({ month: row.month, category, cents });
      else row.unsortedOutCents += cents;
    }
    const basis = months.slice(-FLOW_MONTHS);
    const sum = (pick: (m: CfoMonth) => number) => basis.reduce((acc, m) => acc + pick(m), 0);
    const byCategory = new Map<string, number>();
    for (const e of everyday) if (basis.some((m) => m.month === e.month)) byCategory.set(e.category, (byCategory.get(e.category) ?? 0) + e.cents);
    const top = [...byCategory].sort((x, y) => y[1] - x[1])[0];
    const totalIn = sum((m) => m.inCents);
    const totalOut = sum((m) => m.outCents);
    return {
      months: months.slice(-12),
      basis: basis.map((m) => m.month),
      // One month of slack: a card's next statement is what completes the month before it.
      current: basis.length > 0 && basis[basis.length - 1]!.month >= addMonths(expected, -1),
      monthlyInCents: basis.length ? Math.round(totalIn / basis.length) : null,
      monthlyOutCents: basis.length ? Math.round(totalOut / basis.length) : null,
      savingsRate: basis.length && totalIn > 0 ? (totalIn - totalOut) / totalIn : null,
      unsortedShare: basis.length && totalOut > 0 ? sum((m) => m.unsortedOutCents) / totalOut : null,
      unsortedInCents,
      oneOffCents: sum((m) => m.oneOffCents),
      leavesOut,
      largestCategory: top && top[1] > 0 && totalOut > 0
        ? { label: top[0].split('.').pop()!.replace(/-/g, ' '), share: top[1] / totalOut }
        : null,
    };
  }

  // ---- the one next step ------------------------------------------------------------------------

  private nextStep(f: {
    now: number; expected: string; places: CfoPlace[]; missing: CfoPlace[]; behind: CfoPlace[];
    flow: CfoSnapshot['flow']; runwayMonths: number | null; cashCents: number | null; spend: number | null;
    progress: number | null; saved: number | null; debts: Array<{ place: CfoPlace; rateBps: number | null }>;
  }): { stage: StageId; action: CfoAction } {
    const entered = [...f.missing, ...f.behind].filter((p) => p.source === 'entered');
    if (entered.length > 0) {
      const never = entered.filter((p) => p.balanceCents === null);
      const notices = never.map((p) => p.lastNoticeAt).filter((t): t is number => t !== null);
      return {
        stage: 'truth',
        action: {
          kind: 'enter-balances',
          title: `Enter ${entered.length === 1 ? 'the balance' : `${entered.length} balances`} for ${listNames(entered.map((p) => p.name))}`,
          evidence: never.length > 0
            ? `Net worth leaves out ${never.length} of ${f.places.length} places.${notices.length ? ` ${notices.length} of them said a statement was ready, most recently on ${dayName(Math.max(...notices))}.` : ''}`
            : `These balances are more than ${BALANCE_STALE_DAYS} days old.`,
          placeIds: entered.map((p) => p.id),
        },
      };
    }
    const short = f.places.filter((p) => p.source === 'statements' && p.status !== 'current');
    if (short.length > 0) {
      const months = [...new Set(short.flatMap((p) => p.missingMonths))].sort();
      return {
        stage: 'truth',
        action: {
          kind: 'add-statements',
          title: `Add statements for ${listNames(short.map((p) => p.name))}`,
          evidence: `${months.length ? `Missing ${monthRange(months)}. ` : ''}${f.flow.basis.length
            ? `Income and spending are complete only up to ${monthName(f.flow.basis[f.flow.basis.length - 1]!)}.`
            : 'No month is complete yet, so income and spending cannot be worked out.'}`,
          placeIds: short.map((p) => p.id),
        },
      };
    }
    const pct = (value: number) => `${Math.round(value * 100)}%`;
    if (f.flow.savingsRate === null || f.flow.savingsRate < TARGET_SAVINGS_RATE) {
      const top = f.flow.largestCategory;
      return {
        stage: 'leaks',
        action: {
          kind: 'cut-category',
          title: top ? `Look for cuts in ${top.label}` : 'Sort your spending so the leaks show',
          evidence: `${f.flow.savingsRate === null ? 'No income is recorded' : f.flow.savingsRate < 0 ? `Everyday spending was ${pct(1 - f.flow.savingsRate)} of income` : `You kept ${pct(f.flow.savingsRate)} of income`} over ${monthRange(f.flow.basis)}, before one-off costs; the target is ${pct(TARGET_SAVINGS_RATE)}.${top ? ` ${top.label} was ${pct(top.share)} of spending, the largest part.` : ''}`,
          placeIds: [],
        },
      };
    }
    if (f.runwayMonths !== null && f.runwayMonths < TARGET_RUNWAY_MONTHS) {
      const wait = f.saved && f.saved > 0 ? Math.ceil(((TARGET_RUNWAY_MONTHS - f.runwayMonths) * f.spend!) / f.saved) : null;
      return {
        stage: 'buffer',
        action: {
          kind: 'build-buffer',
          title: `Grow cash to ${TARGET_RUNWAY_MONTHS} months of spending`,
          evidence: `Cash covers ${f.runwayMonths.toFixed(1)} months.${wait ? ` At the current saving rate that takes about ${wait} more month${wait === 1 ? '' : 's'}.` : ''}`,
          placeIds: [],
        },
      };
    }
    const bad = f.debts.filter((d) => (d.rateBps ?? 0) >= BAD_DEBT_BPS).sort((a, b) => b.rateBps! - a.rateBps!)[0];
    if (bad) {
      return {
        stage: 'debt',
        action: {
          kind: 'clear-debt',
          title: `Pay down ${bad.place.name} first`,
          evidence: `It costs ${(bad.rateBps! / 100).toFixed(1)}% a year, the most of any debt here.`,
          placeIds: [bad.place.id],
        },
      };
    }
    if (f.progress === null || f.progress < 1) {
      const spare = f.runwayMonths !== null && f.runwayMonths > TARGET_RUNWAY_MONTHS + 1;
      return {
        stage: 'invest',
        action: {
          kind: 'invest-surplus',
          title: spare ? `Invest the cash above ${TARGET_RUNWAY_MONTHS} months of spending` : 'Invest what you save each month, automatically',
          evidence: `Cash covers ${f.runwayMonths?.toFixed(1) ?? 'an unknown number of'} months and you keep ${pct(f.flow.savingsRate)} of income.`,
          placeIds: [],
        },
      };
    }
    return {
      stage: 'freedom',
      action: {
        kind: 'review-yearly',
        title: 'Check the plan once a year',
        evidence: `Your funds cover ${pct(f.progress)} of the freedom number.`,
        placeIds: [],
      },
    };
  }
}

/** Whole years until `funds`, growing and topped up yearly, reaches `target`; null if it never does. */
export function yearsToTarget(funds: number, yearlySaving: number, target: number): number | null {
  let value = funds;
  for (let year = 0; year <= 80; year++) {
    if (value >= target) return year;
    value = value * (1 + REAL_RETURN) + yearlySaving;
  }
  return null;
}
