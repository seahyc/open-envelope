import type Database from 'better-sqlite3';
import type { StatementPeriod } from '../adapters/adapter.js';
import { hh } from '../lib/tenancy.js';

const DAY_MS = 86_400_000;
const SGT_MS = 8 * 3_600_000;
/** Banks print a closing date a day or two either side of the month's end. */
const EDGE_DAYS = 3;
/** Neighbouring statements may share a few days at the seam. More than this is the same time told twice. */
const SEAM_DAYS = 5;

export interface StatementLine { accountHint: string; timestamp: number; amountCents: number }
export type StatementVerdict = 'new' | 'same' | 'different';

interface StoredPeriod { start_date: number; end_date: number; opening_balance_cents: number; closing_balance_cents: number; document_hash: string | null }

const dayOf = (timestamp: number) => Math.floor((timestamp + SGT_MS) / DAY_MS);

/**
 * The same statement can arrive as a different file: downloaded twice, saved again without its
 * password, or exported in another format. The file's hash says nothing then, so this compares what
 * the statement says: its account, dates, balances and every line.
 */
export class StatementGuard {
  constructor(private db: Database.Database, private accountOf: (hint: string, documentHash: string) => string | null) {}

  /** `lines` are the new file's lines for this account and period. */
  check(accountId: string, documentHash: string, period: StatementPeriod, lines: StatementLine[]): StatementVerdict {
    const others = this.db.prepare(`
      SELECT p.start_date, p.end_date, p.opening_balance_cents, p.closing_balance_cents, p.document_hash
      FROM statement_periods p JOIN accounts a ON a.id = p.account_id
      WHERE p.account_id = ? AND a.household_id = ? AND p.start_date > 0 AND p.end_date > 0 AND IFNULL(p.document_hash, '') != ?
    `).all(accountId, hh(), documentHash) as StoredPeriod[];
    const clashing = others.filter((other) => {
      const shared = Math.min(other.end_date, period.endDate) - Math.max(other.start_date, period.startDate);
      return Math.abs(other.end_date - period.endDate) <= EDGE_DAYS * DAY_MS || shared > SEAM_DAYS * DAY_MS;
    });
    if (clashing.length === 0) return 'new';
    const same = clashing.some((other) =>
      Math.abs(other.end_date - period.endDate) <= EDGE_DAYS * DAY_MS
      && other.opening_balance_cents === period.openingBalanceCents
      && other.closing_balance_cents === period.closingBalanceCents
      && other.document_hash !== null
      && sameLines(this.storedLines(accountId, other.document_hash), lines));
    return same ? 'same' : 'different';
  }

  /** For exports that carry no balances: true when every line is already in a statement of this account. */
  allKnown(accountId: string, documentHash: string, lines: StatementLine[]): boolean {
    if (lines.length === 0) return false;
    const documents = this.db.prepare(`
      SELECT DISTINCT p.document_hash AS hash FROM statement_periods p JOIN accounts a ON a.id = p.account_id
      WHERE p.account_id = ? AND a.household_id = ? AND p.document_hash IS NOT NULL AND p.document_hash != ?
    `).all(accountId, hh(), documentHash) as Array<{ hash: string }>;
    const known = tally(documents.flatMap((row) => this.storedLines(accountId, row.hash)));
    return [...tally(lines)].every(([line, count]) => (known.get(line) ?? 0) >= count);
  }

  private storedLines(accountId: string, documentHash: string): StatementLine[] {
    const rows = this.db.prepare(`
      SELECT account_hint AS accountHint, timestamp, amount_cents AS amountCents FROM observations
      WHERE document_hash = ? AND is_statement = 1 AND household_id = ?
    `).all(documentHash, hh()) as StatementLine[];
    // Older readers did not always find the account number, but a file for one account needs no telling apart.
    const owners = this.db.prepare('SELECT DISTINCT account_id FROM statement_periods WHERE document_hash = ?').all(documentHash) as Array<{ account_id: string }>;
    if (owners.length === 1) return owners[0]!.account_id === accountId ? rows : [];
    const accounts = new Map<string, string | null>();
    return rows.filter((row) => {
      if (!accounts.has(row.accountHint)) accounts.set(row.accountHint, this.accountOf(row.accountHint, documentHash));
      return accounts.get(row.accountHint) === accountId;
    });
  }
}

function tally(lines: StatementLine[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) {
    const key = `${dayOf(line.timestamp)}:${line.amountCents}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function sameLines(a: StatementLine[], b: StatementLine[]): boolean {
  if (a.length !== b.length) return false;
  const left = tally(a);
  return [...tally(b)].every(([line, count]) => left.get(line) === count);
}
