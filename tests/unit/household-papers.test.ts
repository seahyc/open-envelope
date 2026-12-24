import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../src/server/db/migrations.js';
import type { CategorySchema } from '../../src/server/categoriser/schema.js';
import { CfoService } from '../../src/server/services/cfo-service.js';
import { keepPaper, readPaper, settlePayslips, type Paper } from '../../src/server/services/household-papers.js';

const PDF = Buffer.from('%PDF-1.4');
const day = (date: string) => Date.parse(`${date}T12:00:00+08:00`);
const slip = (net: string) => `
                     Acme Pte Ltd
Employee Name   Test Person            Payment Date      2026-06-29
Period          2026-06-01 to 2026-06-30
                         Current         YTD                          Current      YTD
Income                  5,000.00   30,000.00   Employer Contribution   850.00  5,100.00
Basic Salary            5,000.00   30,000.00   CPF - Employer          850.00  5,100.00
Deduction               1,000.00    6,000.00
Reimbursement             250.00      250.00
                                                NETT PAY    $ ${net}
`;
const history = (closing: string) => `
TEST PERSON
(CPF Account Number: S0000000A)
Transaction history
(From 01 May 2026 to 30 Jun 2026)
  Date          Code   For Mth     Ref   Ordinary      Special     MediSave
  01 May 2026   BAL                      1,000.00     2,000.00     3,000.00
  14 May 2026   CON    APR 2026    A       500.00       100.00       200.00
  02 Jun 2026   HSE                       -400.00         0.00         0.00
  30 Jun 2026   BAL                     ${closing}     2,100.00     3,200.00
REF A : ACME PTE. LTD.
`;
const schema = { categories: [
  { id: 'income.active-income.work-salary', kind: 'income', path: ['Salary'] },
  { id: 'income.active-income.work-salary.take-home-pay', kind: 'income', path: ['Take-home pay'] },
] } as unknown as CategorySchema;

describe('papers that prove something', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    db.prepare("INSERT INTO accounts (id, name, aliases, account_group, created_at) VALUES ('bank', 'Bank', '[]', 'budget', 0)").run();
  });
  afterEach(() => db.close());
  const deposit = (id: string, date: string, cents: number, category: string | null = null) =>
    db.prepare("INSERT INTO transactions (id, account_id, timestamp, amount_cents, currency, merchant_text, state, category, observation_ids, created_at, updated_at) VALUES (?, 'bank', ?, ?, 'SGD', 'GIRO', 'posted', ?, '[]', 0, 0)").run(id, day(date), cents, category);
  const category = (id: string) => (db.prepare('SELECT category FROM transactions WHERE id = ?').get(id) as { category: string | null }).category;

  it('reads a payslip, and says when its figures do not add up', () => {
    expect(readPaper(PDF, slip('4,250.00'))).toEqual({ kind: 'payslip', month: '2026-06', paidOn: day('2026-06-29'), netCents: 425000, reimbursedCents: 25000, addsUp: true });
    expect(readPaper(PDF, slip('4,000.00'))).toMatchObject({ addsUp: false });
    expect(readPaper(PDF, 'Some other letter')).toBeNull();
  });

  it('reads a CPF history only when each account comes out right', () => {
    expect(readPaper(PDF, history('1,100.00'))).toEqual({ kind: 'cpf-history', month: '2026-06', asOf: day('2026-06-30'), balanceCents: 640000, addsUp: true });
    expect(readPaper(PDF, history('1,100.01'))).toMatchObject({ addsUp: false });
  });

  it('keeps each paper once', () => {
    const paper = readPaper(PDF, history('1,100.00')) as Paper;
    expect(keepPaper(db, paper)).toBe(true);
    expect(keepPaper(db, paper)).toBe(false);
    expect(new CfoService(db, () => day('2026-07-20')).snapshot().places.find((place) => place.name === 'CPF')).toMatchObject({ balanceCents: 640000, status: 'current' });
    const pay = readPaper(PDF, slip('4,250.00')) as Paper;
    expect([keepPaper(db, pay), keepPaper(db, pay)]).toEqual([true, false]);
  });

  it('sorts the one deposit a payslip matches, whichever came first', () => {
    keepPaper(db, readPaper(PDF, slip('4,250.00')) as Paper);
    deposit('near', '2026-06-26', 425001);
    expect(settlePayslips(db, schema)).toBe(0);
    deposit('pay', '2026-06-26', 425000);
    expect(settlePayslips(db, schema)).toBe(1);
    expect(category('pay')).toBe('income.active-income.work-salary.take-home-pay');
    expect(category('near')).toBeNull();
    expect(settlePayslips(db, schema)).toBe(0);
  });

  it('leaves two equal deposits, and the owner’s own answer, alone', () => {
    keepPaper(db, readPaper(PDF, slip('4,250.00')) as Paper);
    deposit('a', '2026-06-26', 425000);
    deposit('b', '2026-06-27', 425000);
    expect(settlePayslips(db, schema)).toBe(0);
    db.prepare("DELETE FROM transactions WHERE id = 'b'").run();
    db.prepare("UPDATE transactions SET category = 'transfer' WHERE id = 'a'").run();
    expect(settlePayslips(db, schema)).toBe(0);
    expect(category('a')).toBe('transfer');
  });

  it('does not count paid-back costs as income', () => {
    db.prepare("INSERT INTO statement_periods (id, account_id, start_date, end_date, opening_balance_cents, closing_balance_cents, status, created_at) VALUES ('p', 'bank', ?, ?, 0, 425000, 'balanced', 0)")
      .run(Date.parse('2026-06-01T00:00:00+08:00'), Date.parse('2026-06-30T00:00:00+08:00'));
    deposit('pay', '2026-06-26', 425000);
    keepPaper(db, readPaper(PDF, slip('4,250.00')) as Paper);
    settlePayslips(db, schema);
    expect(new CfoService(db, () => day('2026-07-20')).snapshot().flow.months.at(-1)).toMatchObject({ month: '2026-06', inCents: 400000 });
  });

  it('shows a balance seen since the last statement, without proving a month', () => {
    db.prepare("INSERT INTO statement_periods (id, account_id, start_date, end_date, opening_balance_cents, closing_balance_cents, status, created_at) VALUES ('p', 'bank', ?, ?, 0, 100, 'balanced', 0)")
      .run(Date.parse('2026-05-01T00:00:00+08:00'), Date.parse('2026-05-31T00:00:00+08:00'));
    const cfo = new CfoService(db, () => day('2026-07-20'));
    cfo.recordAccountBalance('bank', 70, day('2026-05-10'));
    expect(cfo.snapshot().places[0]).toMatchObject({ balanceCents: 100, missingMonths: ['2026-06'] });
    cfo.recordAccountBalance('bank', 90, day('2026-07-19'));
    expect(cfo.snapshot().places[0]).toMatchObject({ balanceCents: 90, asOf: day('2026-07-19'), missingMonths: ['2026-06'], status: 'behind' });
    expect(cfo.recordAccountBalance('other', 1, 1)).toBe(false);
  });
});
