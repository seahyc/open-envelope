import crypto from 'crypto';
import type Database from 'better-sqlite3';
import type { CategorySchema } from '../categoriser/schema.js';
import { isPdfBuffer } from '../lib/pdf-text-extractor.js';
import { hh } from '../lib/tenancy.js';
import { CfoService } from './cfo-service.js';
import { LedgerLog } from './ledger-log.js';

/**
 * Papers that are not bank statements but prove something: a payslip says what a salary deposit was,
 * and a CPF (Central Provident Fund) transaction history says what the CPF balance is. Both carry
 * identity numbers, so only the few figures needed are kept, never the file or its text.
 */
export type Paper =
  | { kind: 'payslip'; month: string; paidOn: number; netCents: number; reimbursedCents: number; addsUp: boolean }
  | { kind: 'cpf-history'; month: string; asOf: number; balanceCents: number; addsUp: boolean };

const DAY_MS = 86_400_000;
/** Pay often lands a few days before the date printed on the payslip. */
const PAY_WINDOW_DAYS = 10;
const CPF_PLACE = 'CPF';
const MONEY = /-?[\d,]+\.\d\d/g;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const cents = (text: string) => Math.round(Number(text.replace(/,/g, '')) * 100);
const singaporeNoon = (day: string) => Date.parse(`${day}T12:00:00+08:00`);

export function readPaper(content: Buffer, text: string): Paper | null {
  if (!isPdfBuffer(content)) return null;
  return readPayslip(text) ?? readCpfHistory(text);
}

function readPayslip(text: string): Paper | null {
  const net = /NETT? PAY\s+\$?\s*([\d,]+\.\d\d)/i.exec(text);
  const period = /Period\s+(\d{4}-\d\d)-\d\d to (\d{4}-\d\d)-\d\d/.exec(text);
  const paid = /Payment Date\s+(\d{4}-\d\d-\d\d)/.exec(text);
  if (!net || !period || !paid) return null;
  // The first figure on each line is this month's; the next is the year so far.
  const income = /^\s*Income\s+([\d,]+\.\d\d)/m.exec(text);
  const deduction = /^\s*Deductions?\s+([\d,]+\.\d\d)/m.exec(text);
  const reimbursed = /^\s*Reimbursements?\s+([\d,]+\.\d\d)/m.exec(text);
  const reimbursedCents = reimbursed ? cents(reimbursed[1]!) : 0;
  const netCents = cents(net[1]!);
  return {
    kind: 'payslip', month: period[2]!, paidOn: singaporeNoon(paid[1]!), netCents, reimbursedCents,
    addsUp: income !== null && cents(income[1]!) - (deduction ? cents(deduction[1]!) : 0) + reimbursedCents === netCents,
  };
}

function readCpfHistory(text: string): Paper | null {
  if (!/CPF Account Number/i.test(text) || !/Transaction history/i.test(text)) return null;
  const rows: Array<{ asOf: string; code: string; amounts: number[] }> = [];
  for (const line of text.split('\n')) {
    const head = /^\s*(\d{1,2}) ([A-Z][a-z]{2}) (\d{4})\s+([A-Z]{3})\s/.exec(line);
    const amounts = (line.match(MONEY) ?? []).map(cents);
    const month = head ? MONTHS.indexOf(head[2]!.toLowerCase()) + 1 : 0;
    if (!head || month === 0 || amounts.length === 0) continue;
    rows.push({ asOf: `${head[3]}-${String(month).padStart(2, '0')}-${head[1]!.padStart(2, '0')}`, code: head[4]!, amounts });
  }
  const first = rows[0];
  const last = rows[rows.length - 1];
  if (!first || !last || first === last || first.code !== 'BAL' || last.code !== 'BAL') return null;
  const width = first.amounts.length;
  const moves = rows.slice(1, -1);
  // Each of the accounts must come out right on its own, not only the total.
  const addsUp = [...moves, last].every((row) => row.amounts.length === width) && moves.every((row) => row.code !== 'BAL')
    && first.amounts.every((opening, i) => opening + moves.reduce((sum, row) => sum + row.amounts[i]!, 0) === last.amounts[i]);
  return {
    kind: 'cpf-history', month: last.asOf.slice(0, 7), asOf: singaporeNoon(last.asOf),
    balanceCents: last.amounts.reduce((sum, amount) => sum + amount, 0), addsUp,
  };
}

/** Keeps what the paper proves. False when it was already known. The caller has checked `addsUp`. */
export function keepPaper(db: Database.Database, paper: Paper): boolean {
  if (paper.kind === 'payslip') {
    return db.prepare('INSERT OR IGNORE INTO payslips (id, household_id, month, paid_on, net_cents, reimbursed_cents, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(crypto.randomBytes(8).toString('hex'), hh(), paper.month, paper.paidOn, paper.netCents, paper.reimbursedCents, Date.now()).changes > 0;
  }
  const cfo = new CfoService(db);
  const placeId = cfo.savePlace({ name: CPF_PLACE, kind: 'retirement' });
  const known = db.prepare('SELECT 1 FROM wealth_balances WHERE household_id = ? AND place_id = ? AND as_of = ?').get(hh(), placeId, paper.asOf);
  return known ? false : cfo.recordBalance(placeId, paper.balanceCents, paper.asOf);
}

/**
 * Ties each payslip to the one deposit of exactly that pay, and sorts it as salary. Anything less
 * certain, two deposits of the same amount included, is left for the owner. A deposit the owner
 * sorted as something else keeps that.
 */
export function settlePayslips(db: Database.Database, schema: CategorySchema): number {
  const salary = [/^inc.*take-home/, /^inc.*salary/].map((pattern) => schema.categories.find((node) => pattern.test(node.id))).find(Boolean);
  if (!salary) return 0;
  const log = new LedgerLog(db, 'payslip');
  let settled = 0;
  const slips = db.prepare(`
    SELECT id, paid_on, net_cents FROM payslips p WHERE household_id = ?
      AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.id = p.transaction_id)
  `).all(hh()) as Array<{ id: string; paid_on: number; net_cents: number }>;
  db.transaction(() => {
    for (const slip of slips) {
      const deposits = db.prepare(`
        SELECT id, category FROM transactions
        WHERE household_id = ? AND amount_cents = ? AND timestamp BETWEEN ? AND ? AND linked_transaction_id IS NULL
      `).all(hh(), slip.net_cents, slip.paid_on - PAY_WINDOW_DAYS * DAY_MS, slip.paid_on + PAY_WINDOW_DAYS * DAY_MS) as Array<{ id: string; category: string | null }>;
      const deposit = deposits.length === 1 ? deposits[0]! : null;
      if (!deposit || (deposit.category !== null && deposit.category !== salary.id)) continue;
      db.prepare('UPDATE payslips SET transaction_id = ? WHERE id = ?').run(deposit.id, slip.id);
      if (deposit.category === null && log.update('transactions', deposit.id, { category: salary.id, updated_at: Date.now() }, 'your payslip')) settled += 1;
      log.update('review_queue', `cat-${deposit.id}`, { resolved: 1, resolved_at: Date.now() }, 'your payslip');
    }
  })();
  return settled;
}
