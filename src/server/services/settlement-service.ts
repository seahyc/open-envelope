import type Database from 'better-sqlite3';
import { merchantsCompatible } from '../lib/merchant-compat.js';
import { endOfSgDay } from '../lib/sg-time.js';
import { LedgerLog } from './ledger-log.js';

const DAY_MS = 86_400_000;
/** How long after a purchase the bank can still post it. */
const CARD_LAG_MS = 10 * DAY_MS;
const DEPOSIT_LAG_MS = 3 * DAY_MS;

interface TxRow {
  id: string;
  amount_cents: number;
  timestamp: number;
  merchant_text: string;
  observation_ids: string;
  category: string | null;
  normalized_merchant: string | null;
  notes: string | null;
}

export interface SettleResult { merged: number; dropped: number }

/**
 * An alert is news; the statement is the record. Once a statement covers the days an alerted charge
 * could have been billed on, the alert either is one of its lines or was never billed (a released
 * hold, a fare that changed). Either way its own pending line goes, so nothing is counted twice.
 * The alert itself is kept, and every change is logged in ledger_repairs.
 */
export class SettlementService {
  constructor(private db: Database.Database) {}

  settle(accountId: string, log = new LedgerLog(this.db, 'settle')): SettleResult {
    const account = this.db.prepare('SELECT account_group FROM accounts WHERE id = ?').get(accountId) as { account_group: string } | undefined;
    if (!account) return { merged: 0, dropped: 0 };
    const lag = account.account_group === 'credit' ? CARD_LAG_MS : DEPOSIT_LAG_MS;
    const spans = this.provenSpans(accountId);
    if (spans.length === 0) return { merged: 0, dropped: 0 };

    const pending = this.rows(accountId, "state = 'pending'");
    const lines = this.rows(accountId, "state IN ('posted', 'reconciled')").filter((line) => !this.hasAlert(line));
    const taken = new Set<string>();
    const open = new Set(pending);
    const result: SettleResult = { merged: 0, dropped: 0 };
    const settledBy = (alert: TxRow) => spans.some((span) => alert.timestamp >= span.start && alert.timestamp + lag <= span.end);

    return this.db.transaction(() => {
      // Matching names first, so an unnamed match cannot take another alert's line.
      for (const byName of [true, false]) {
        for (const alert of [...open]) {
          if (!byName && !settledBy(alert)) continue;
          const line = lines
            .filter((row) => !taken.has(row.id) && row.amount_cents === alert.amount_cents
              && row.timestamp >= alert.timestamp - DAY_MS && row.timestamp <= alert.timestamp + lag
              && (!byName || merchantsCompatible(row.merchant_text, alert.merchant_text)))
            .sort((a, b) => Math.abs(a.timestamp - alert.timestamp) - Math.abs(b.timestamp - alert.timestamp))[0];
          if (!line) continue;
          taken.add(line.id);
          open.delete(alert);
          this.merge(alert, line, log);
          result.merged += 1;
        }
      }
      for (const alert of open) {
        if (!settledBy(alert)) continue;
        this.drop(alert.id, log, 'alert never billed');
        result.dropped += 1;
      }
      return result;
    })();
  }

  /** Removes a derived line and lets go of what pointed at it. */
  drop(transactionId: string, log: LedgerLog, cause: string): void {
    this.detach(transactionId, null, log, cause);
    log.remove('transactions', transactionId, cause);
  }

  private merge(alert: TxRow, line: TxRow, log: LedgerLog): void {
    const cause = 'alert already on statement';
    const ids = [...new Set([...parseIds(line.observation_ids), ...parseIds(alert.observation_ids)])];
    log.update('transactions', line.id, {
      observation_ids: JSON.stringify(ids),
      category: line.category ?? alert.category,
      normalized_merchant: line.normalized_merchant ?? alert.normalized_merchant,
      notes: line.notes ?? alert.notes,
    }, cause);
    this.detach(alert.id, line.id, log, cause);
    log.remove('transactions', alert.id, cause);
  }

  /** Moves what points at a pending line to the statement line, or lets it go when there is none. */
  private detach(from: string, to: string | null, log: LedgerLog, cause: string): void {
    const keys = (sql: string, ...params: unknown[]) => (this.db.prepare(sql).all(...params) as Array<{ k: string }>).map((row) => row.k);
    for (const id of keys('SELECT id AS k FROM orders WHERE matched_transaction_id = ?', from)) {
      log.update('orders', id, to ? { matched_transaction_id: to } : { matched_transaction_id: null, match_method: null, matched_at: null }, cause);
    }
    for (const id of keys('SELECT id AS k FROM context_links WHERE transaction_id = ?', from)) {
      const clash = to && this.db.prepare(`
        SELECT 1 FROM context_links a JOIN context_links b ON b.kind = a.kind AND b.source_id = a.source_id
        WHERE a.id = ? AND b.transaction_id = ?`).get(id, to);
      if (to && !clash) log.update('context_links', id, { transaction_id: to }, cause);
      else log.remove('context_links', id, cause);
    }
    if (this.db.prepare('SELECT 1 FROM spent_attributions WHERE transaction_id = ?').get(from)) {
      const row = this.db.prepare('SELECT * FROM spent_attributions WHERE transaction_id = ?').get(from) as Record<string, unknown>;
      log.remove('spent_attributions', from, cause);
      if (to && !this.db.prepare('SELECT 1 FROM spent_attributions WHERE transaction_id = ?').get(to)) {
        log.insert('spent_attributions', { ...row, transaction_id: to }, cause);
      }
    }
    for (const id of keys('SELECT id AS k FROM transactions WHERE linked_transaction_id = ?', from)) {
      log.update('transactions', id, { linked_transaction_id: null }, cause);
    }
    for (const id of keys(`
      SELECT id AS k FROM review_queue WHERE resolved = 0 AND (
        id IN ('cat-' || ?, 'possible-transfer:' || ?)
        OR (json_valid(detail) AND json_extract(detail, '$.transactionId') = ?)
      )`, from, from, from)) {
      log.update('review_queue', id, { resolved: 1, resolved_at: Date.now() }, cause);
    }
  }

  /** Runs of days that statements which add up cover without a gap. */
  private provenSpans(accountId: string): Array<{ start: number; end: number }> {
    const periods = this.db.prepare(`
      SELECT start_date, end_date FROM statement_periods
      WHERE account_id = ? AND status = 'balanced' AND start_date > 0 AND end_date > 0 ORDER BY start_date
    `).all(accountId) as Array<{ start_date: number; end_date: number }>;
    const spans: Array<{ start: number; end: number }> = [];
    for (const period of periods) {
      const end = endOfSgDay(period.end_date);
      const last = spans[spans.length - 1];
      if (last && period.start_date <= last.end + DAY_MS) last.end = Math.max(last.end, end);
      else spans.push({ start: period.start_date, end });
    }
    return spans;
  }

  private rows(accountId: string, where: string): TxRow[] {
    return this.db.prepare(`
      SELECT id, amount_cents, timestamp, merchant_text, observation_ids, category, normalized_merchant, notes
      FROM transactions WHERE account_id = ? AND ${where} ORDER BY timestamp, id
    `).all(accountId) as TxRow[];
  }

  private hasAlert(line: TxRow): boolean {
    const ids = parseIds(line.observation_ids);
    if (ids.length === 0) return false;
    return this.db.prepare(`SELECT 1 FROM observations WHERE is_statement = 0 AND adapter_name LIKE '%alert' AND id IN (${ids.map(() => '?').join(',')})`)
      .get(...ids) !== undefined;
  }
}

function parseIds(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
