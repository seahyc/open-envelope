import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../src/server/db/migrations.js';
import { addMonths, balanceFromStoredEmail, CfoService, flowKind, yearsToTarget } from '../../src/server/services/cfo-service.js';
import { extractAsAtMonth, extractStatementDateUnderHeading } from '../../src/server/adapters/singapore/statement-dates.js';
import { sgDate } from '../../src/server/lib/sg-time.js';

const at = (day: string) => Date.parse(`${day}T12:00:00+08:00`);
const midnight = (day: string) => Date.parse(`${day}T00:00:00+08:00`);
const NOW = at('2026-07-20');

describe('CfoService', () => {
  let db: Database.Database;
  let cfo: CfoService;
  let n = 0;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    cfo = new CfoService(db, () => NOW);
  });
  afterEach(() => db.close());

  const account = (id: string, group: string) =>
    db.prepare("INSERT INTO accounts (id, name, aliases, account_group, created_at) VALUES (?, ?, '[]', ?, 0)").run(id, id, group);
  const statement = (acc: string, start: string, end: string, opening: number, closing: number) =>
    db.prepare("INSERT INTO statement_periods (id, account_id, start_date, end_date, opening_balance_cents, closing_balance_cents, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'balanced', 0)")
      .run(`p${n++}`, acc, midnight(start), midnight(end), opening, closing);
  const tx = (acc: string, day: string, cents: number, category: string | null, merchant = 'SHOP') =>
    db.prepare("INSERT INTO transactions (id, account_id, timestamp, amount_cents, currency, merchant_text, state, category, observation_ids, created_at, updated_at) VALUES (?, ?, ?, ?, 'SGD', ?, 'posted', ?, '[]', 0, 0)")
      .run(`t${n++}`, acc, at(day), cents, merchant, category);

  /** Three complete months, April to June: 5,000 in and 3,000 out each month. */
  function healthy(closing = 6_000_00) {
    account('bank', 'budget');
    statement('bank', '2026-04-01', '2026-04-30', 0, 100);
    statement('bank', '2026-05-01', '2026-05-30', 100, 200);
    statement('bank', '2026-06-02', '2026-06-30', 200, closing);
    for (const month of ['04', '05', '06']) {
      tx('bank', `2026-${month}-25`, 5_000_00, 'income.active-income.work-salary');
      tx('bank', `2026-${month}-10`, -3_000_00, 'expenses.personal-expenses.food');
    }
  }

  it('starts honest with nothing in it', () => {
    const s = cfo.snapshot();
    expect(s.netWorth).toMatchObject({ cents: null, complete: false });
    expect(s.flow.savingsRate).toBeNull();
    expect(s.runway.months).toBeNull();
    expect(s.freedom.progress).toBeNull();
  });

  it('works out the rates from complete months', () => {
    healthy();
    const s = cfo.snapshot();
    expect(s.flow.basis).toEqual(['2026-04', '2026-05', '2026-06']);
    expect(s.flow.savingsRate).toBeCloseTo(0.4);
    expect(s.runway.months).toBeCloseTo(2);
    expect(s.freedom.targetCents).toBe(3_000_00 * 12 * 25);
    expect(s.netWorth).toMatchObject({ cents: 6_000_00, complete: true });
    expect(s.stage.id).toBe('buffer');
    expect(s.action.evidence).toContain('2.0 months');
  });

  it('does not count transfers or money invested as spending', () => {
    healthy();
    tx('bank', '2026-06-12', -2_000_00, 'transfer');
    tx('bank', '2026-06-12', -2_000_00, 'assets.current-assets.supplementary-retirement-scheme');
    expect(cfo.snapshot().flow.monthlyOutCents).toBe(3_000_00);
  });

  it('never calls uncategorised money income, but does count it as spending', () => {
    healthy();
    tx('bank', '2026-06-12', 900_00, null);
    tx('bank', '2026-06-13', -300_00, null);
    const s = cfo.snapshot();
    expect(s.flow.monthlyInCents).toBe(5_000_00);
    expect(s.flow.unsortedInCents).toBe(900_00);
    expect(s.flow.monthlyOutCents).toBe(3_100_00);
    expect(s.flow.unsortedShare).toBeCloseTo(300 / 9300);
  });

  it('keeps a one-off cost out of the averages and shows it beside them', () => {
    healthy();
    tx('bank', '2026-06-12', -20_000_00, 'expenses.personal-expenses.housing', 'RENOVATION CO');
    const s = cfo.snapshot();
    expect(s.flow).toMatchObject({ monthlyOutCents: 3_000_00, oneOffCents: 20_000_00, largestCategory: { label: 'food', share: 1 } });
    expect(s.flow.months.at(-1)).toMatchObject({ outCents: 3_000_00, oneOffCents: 20_000_00 });
  });

  it('does not let one large repayment make everyday spending look small', () => {
    healthy();
    tx('bank', '2026-06-12', 2_500_00, 'expenses.personal-expenses.housing', 'FRIEND PAID BACK');
    expect(cfo.snapshot().flow).toMatchObject({ monthlyOutCents: 3_000_00, oneOffCents: -2_500_00 });
  });

  it('counts rent as everyday spending because it comes back each month', () => {
    healthy();
    for (const month of ['04', '05', '06']) tx('bank', `2026-${month}-01`, -1_500_00, 'expenses.personal-expenses.housing', 'LANDLORD');
    expect(cfo.snapshot().flow).toMatchObject({ monthlyOutCents: 4_500_00, oneOffCents: 0 });
  });

  it('names cash places whose spending no month includes', () => {
    healthy();
    cfo.savePlace({ name: 'Wallet', kind: 'cash' });
    expect(cfo.snapshot().flow.leavesOut).toEqual(['Wallet']);
  });

  it('drops a month when one statement does not open where the last one closed', () => {
    account('bank', 'budget');
    statement('bank', '2026-04-01', '2026-04-30', 0, 100);
    statement('bank', '2026-06-01', '2026-06-30', 999, 200);
    tx('bank', '2026-05-10', -10_00, null);
    const s = cfo.snapshot();
    expect(s.places[0]!.missingMonths).toEqual(['2026-05']);
    expect(s.flow.months.map((m) => m.month)).toEqual(['2026-04', '2026-06']);
    expect(s.netWorth.complete).toBe(false);
  });

  it('trusts the balances over the printed dates when statements chain', () => {
    account('bank', 'budget');
    statement('bank', '2026-04-20', '2026-04-25', 0, 100);
    statement('bank', '2026-06-20', '2026-06-30', 100, 200);
    expect(cfo.snapshot().places[0]!.missingMonths).toEqual([]);
  });

  it('does not start counting before an account whose history is missing', () => {
    healthy();
    account('older', 'budget');
    statement('older', '2026-05-01', '2026-05-31', 777, 777);
    statement('older', '2026-06-01', '2026-06-30', 777, 777);
    expect(cfo.snapshot().flow.months.map((m) => m.month)).toEqual(['2026-05', '2026-06']);
  });

  it('names stale statements and stops at the last complete month', () => {
    cfo = new CfoService(db, () => at('2026-10-20'));
    healthy();
    const s = cfo.snapshot();
    expect(s.places[0]).toMatchObject({ status: 'behind', missingMonths: ['2026-07', '2026-08', '2026-09'] });
    expect(s.flow.current).toBe(false);
    expect(s.runway.complete).toBe(false);
    expect(s.stage.id).toBe('truth');
    expect(s.action).toMatchObject({ kind: 'add-statements', placeIds: ['bank'] });
    expect(s.action.evidence).toContain('Jul 2026 to Sept 2026'.replace('Sept', new Date(Date.UTC(2026, 8, 1)).toLocaleDateString('en-SG', { month: 'short' })));
  });

  it('counts a card as owed and finishes its last month from alerts', () => {
    healthy();
    account('card', 'credit');
    statement('card', '2026-05-26', '2026-06-25', 0, 500_00);
    expect(cfo.snapshot().flow.months.map((m) => m.month)).not.toContain('2026-06');
    tx('card', '2026-07-02', -10_00, null);
    const s = cfo.snapshot();
    expect(s.flow.months.map((m) => m.month)).toContain('2026-06');
    expect(s.netWorth.cents).toBe(5_500_00);
  });

  it('a listed place with no balance keeps the total partial until one is entered', () => {
    healthy();
    const id = cfo.savePlace({ name: 'Broker', kind: 'invested', lastNoticeAt: at('2026-07-03') });
    let s = cfo.snapshot();
    expect(s.netWorth).toMatchObject({ complete: false, missing: ['Broker'], cents: 6_000_00 });
    expect(s.freedom.yearsLeft).toBeNull();
    expect(s.action).toMatchObject({ kind: 'enter-balances', placeIds: [id] });
    expect(s.action.evidence).toContain('3 Jul 2026');

    expect(cfo.recordBalance(id, 90_000_00, NOW)).toBe(true);
    s = cfo.snapshot();
    expect(s.netWorth).toMatchObject({ complete: true, cents: 96_000_00 });
    expect(s.freedom.yearsLeft).toBeGreaterThan(0);
    expect(cfo.recordBalance('nope', 1, NOW)).toBe(false);
  });

  it('keeps retirement money in net worth but out of the freedom funds', () => {
    healthy();
    cfo.recordBalance(cfo.savePlace({ name: 'CPF', kind: 'retirement' }), 50_000_00, NOW);
    const s = cfo.snapshot();
    expect(s.netWorth.cents).toBe(56_000_00);
    expect(s.freedom.fundsCents).toBe(6_000_00);
  });

  it('listing a place again keeps its balance and its newest notice', () => {
    const id = cfo.savePlace({ name: 'Broker', kind: 'invested', lastNoticeAt: 200 });
    cfo.recordBalance(id, 1_00, NOW);
    expect(cfo.savePlace({ name: 'Broker', kind: 'invested', lastNoticeAt: 100 })).toBe(id);
    expect(cfo.snapshot().places).toMatchObject([{ balanceCents: 1_00, lastNoticeAt: 200 }]);
    expect(cfo.closePlace(id)).toBe(true);
    expect(cfo.snapshot().places).toEqual([]);
  });

  it('reads a balance from a stored statement or email only as a suggestion to confirm', async () => {
    account('bank', 'budget');
    statement('bank', '2026-06-01', '2026-06-30', 0, 123400);
    const bankPlace = cfo.savePlace({ name: 'Bank', kind: 'cash' });
    const brokerPlace = cfo.savePlace({ name: 'Synthetic Broker', kind: 'invested' });
    const loanPlace = cfo.savePlace({ name: 'Loan Co', kind: 'debt' });
    const docs = new Map<string, Buffer>([
      ['doc-broker', Buffer.from('From: statements@broker.example\nDate: Tue, 14 Jul 2026 09:00:00 +0800\nSubject: Synthetic Broker statement\n\nPortfolio value: S$ 9,876.54\n')],
      ['doc-loan', Buffer.from('From: loans@example.test\nDate: Mon, 13 Jul 2026 09:00:00 +0800\nSubject: Loan Co\n\nOutstanding balance S$5,000.00\n')],
      ['doc-alert', Buffer.from('From: alerts@bank.example\nDate: Tue, 14 Jul 2026 09:00:00 +0800\nSubject: Bank alert\n\nYour account was debited SGD 12.34 at SYNTHETIC SHOP.\n')],
    ]);
    const addDoc = db.prepare("INSERT INTO raw_documents (hash, household_id, filename, mime_type, uploaded_at, size_bytes) VALUES (?, 'hh-1', ?, 'message/rfc822', ?, ?)");
    addDoc.run('doc-broker', 'email_broker.eml', NOW, docs.get('doc-broker')!.length);
    addDoc.run('doc-loan', 'email_loan.eml', NOW, docs.get('doc-loan')!.length);
    addDoc.run('doc-alert', 'email_alert.eml', NOW, docs.get('doc-alert')!.length);
    const service = new CfoService(db, () => NOW, {
      retrieve: async (hash) => {
        const content = docs.get(hash);
        if (!content) throw new Error('missing');
        return content;
      },
    });
    const suggestions = await service.balanceSuggestions();
    const byPlace = new Map(suggestions.map((row) => [row.placeId, row]));
    expect(byPlace.get(bankPlace)).toMatchObject({ amountCents: 123400, source: 'statement', label: 'found, please confirm' });
    expect(byPlace.get(brokerPlace)).toMatchObject({ amountCents: 987654, source: 'email', label: 'found, please confirm' });
    expect(byPlace.get(loanPlace)).toMatchObject({ amountCents: 500000, source: 'email', label: 'found, please confirm' });
    for (const row of suggestions) expect(row.label).toBe('found, please confirm');
    // Nothing was saved: the places still have no balance until the owner confirms.
    expect(cfo.snapshot().places.filter((p) => [bankPlace, brokerPlace, loanPlace].includes(p.id)).map((p) => p.balanceCents))
      .toEqual([null, null, null]);
    expect(cfo.recordBalance(brokerPlace, 987654, byPlace.get(brokerPlace)!.asOf)).toBe(true);
    expect(cfo.snapshot().places.find((p) => p.id === brokerPlace)?.balanceCents).toBe(987654);
  });

  it('prefers the newest stored source and never treats a transaction alert as a balance', async () => {
    account('bank', 'budget');
    statement('bank', '2026-06-01', '2026-06-30', 0, 123400);
    const place = cfo.savePlace({ name: 'Bank', kind: 'cash' });
    const docs = new Map<string, Buffer>([
      ['later', Buffer.from('Date: Wed, 15 Jul 2026 09:00:00 +0800\nSubject: Bank\n\nTotal balance S$2,000.00\n')],
      ['alert', Buffer.from('Date: Thu, 16 Jul 2026 09:00:00 +0800\nSubject: Bank alert\n\nYou spent SGD 12.34 at SHOP.\n')],
    ]);
    const add = db.prepare("INSERT INTO raw_documents (hash, household_id, filename, mime_type, uploaded_at, size_bytes) VALUES (?, 'hh-1', ?, 'message/rfc822', ?, ?)");
    add.run('later', 'email_later.eml', NOW - 2000, docs.get('later')!.length);
    add.run('alert', 'email_alert.eml', NOW - 1000, docs.get('alert')!.length);
    const other = cfo.savePlace({ name: 'No Source', kind: 'invested' });
    const service = new CfoService(db, () => NOW, { retrieve: async (hash) => docs.get(hash)! });
    const suggestions = await service.balanceSuggestions();
    expect(suggestions.find((s) => s.placeId === place)).toMatchObject({ amountCents: 200000, source: 'email' });
    expect(suggestions.find((s) => s.placeId === other)).toBeUndefined();
    expect(balanceFromStoredEmail('You spent SGD 12.34 at SHOP')).toBeNull();
    expect(balanceFromStoredEmail('Total balance S$1,234.56')).toBe(123456);
    expect(balanceFromStoredEmail('No money words here 123.45')).toBeNull();
  });

  it('puts costly debt before investing once the buffer is there', () => {
    healthy(40_000_00);
    expect(cfo.snapshot().stage.id).toBe('invest');
    cfo.recordBalance(cfo.savePlace({ name: 'Loan', kind: 'debt', annualRateBps: 800 }), 5_000_00, NOW);
    const s = cfo.snapshot();
    expect(s.stage.id).toBe('debt');
    expect(s.netWorth.cents).toBe(35_000_00);
  });
});

describe('small rules', () => {
  it('sorts movements', () => {
    expect(flowKind('expenses.personal-expenses.food', 5, '', false)).toBe('out');
    expect(flowKind(null, 5, 'INTEREST CREDIT', false)).toBe('in');
    expect(flowKind(null, 5, 'PAYMENT RECEIVED', true)).toBe('moved');
    expect(flowKind(null, -20_000_000, 'HOUSE', false)).toBe('moved');
  });
  it('counts months and years', () => {
    expect(addMonths('2026-01', -1)).toBe('2025-12');
    expect(yearsToTarget(100, 0, 100)).toBe(0);
    expect(yearsToTarget(0, 0, 100)).toBeNull();
  });
  it('dates DBS statements that have no transactions', () => {
    const month = extractAsAtMonth('Account Summary as at 31 Jul 2026\nTransaction Details as at 31 Jul 2026');
    expect(month).toEqual({ start: sgDate(2026, 6, 1), end: sgDate(2026, 6, 31) });
    expect(extractStatementDateUnderHeading('  STATEMENT DATE      CREDIT LIMIT     MINIMUM PAYMENT\n   23 Aug 2026     $1,000.00    N.A.\n')).toEqual(sgDate(2026, 7, 23));
    expect(extractAsAtMonth('nothing here')).toBeNull();
  });
});
