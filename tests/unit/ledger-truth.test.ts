import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { extractBankAlert, extractionToObservation, singaporeWallTimeToUtcMs } from '../../src/server/adapters/singapore/bank-alert-extract.js';
import { extractStatementPeriod } from '../../src/server/adapters/singapore/statement-dates.js';
import { collectContinuation } from '../../src/server/adapters/singapore/statement-layout.js';
import { MerchantMemory } from '../../src/server/categoriser/memory.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { resolveAccountId } from '../../src/server/lib/account-resolve.js';
import { resolveEmailAlert } from '../../src/server/services/email-alert-ingest.js';
import { LedgerLog, undoLedgerRun } from '../../src/server/services/ledger-log.js';
import { isTransitHold, PipelineService } from '../../src/server/services/pipeline-service.js';
import { ReconciliationService } from '../../src/server/services/reconciliation-service.js';
import { SettlementService } from '../../src/server/services/settlement-service.js';
import { guardCategoryDirection } from '../../src/server/services/ssic-guess.js';
import { isRedacted, supersedeAlert } from '../../src/server/services/superseded-alert.js';

const at = (day: string) => Date.parse(`${day}T12:00:00+08:00`);
const midnight = (day: string) => Date.parse(`${day}T00:00:00+08:00`);

const mail = (subject: string, body: string, headers = '') =>
  `From: Example Bank <noreply@notify.ocbc.com>\nSubject: ${subject}\nDate: Thu, 10 Sep 2026 22:40:00 +0800\n${headers}\n${body}`;

describe('reading bank alerts', () => {
  it('decodes an encoded HTML table: payee, amount across a soft break, own account', () => {
    const alert = extractBankAlert(mail('PayNow transfer made',
      '<html><body><p>The following PayNow transfer has been made to EXAMPLE SHOP PTE. LTD. using their Unique Entity Number (UEN) 200000000A.</p>'
      + '<table><tr><td>Date</td><td>: 10 Sep 2026</td></tr><tr><td>Time</td><td>: 22:31 PM SGT</td></tr><tr><td>Amount</td><td>: SGD 24.8=\n5</td></tr>'
      + '<tr><td>From your account</td><td>: =\n360 Account (-111222)</td></tr></table></body></html>',
      'Content-Type: text/html; charset=utf-8\nContent-Transfer-Encoding: quoted-printable\n'));
    expect(alert).toMatchObject({ merchantText: 'EXAMPLE SHOP PTE. LTD', amountCents: -2485, accountHint: 'acct-111222', kind: 'transfer' });
    expect(alert.timestamp).toBe(singaporeWallTimeToUtcMs(2026, 8, 10, 22, 31));
  });

  it('keeps the whole card merchant and never takes the bank for it', () => {
    const alert = extractBankAlert(mail('Card Transaction Alert',
      'We wish to inform you that SGD5.00 was charged at 12:56 on 10-Sep-26 to your card (-1234) at ABC_CAFE* (TOWN) SI. Did not make this transaction?'));
    expect(alert).toMatchObject({ merchantText: 'ABC_CAFE* (TOWN) SI', accountHint: 'card-1234', amountCents: -500 });
  });

  it('reads a deposit as money in, with or without a reference', () => {
    const body = (reference: string) => `A deposit was made in your account. Here are the details: Time of deposit : 8:46 AM Amount : SGD 5.18 `
      + `Account that money was deposited in : (-111222) Reference : ${reference}For assistance at any time, please call us.`;
    expect(extractBankAlert(mail('Deposit in your account', body('from A FRIEND ')))).toMatchObject({ amountCents: 518, kind: 'deposit', merchantText: 'A FRIEND', accountHint: 'acct-111222' });
    expect(extractBankAlert(mail('Deposit in your account', body('')))).toMatchObject({ amountCents: 518, merchantText: 'DEPOSIT, NO REFERENCE GIVEN' });
  });

  it('reads the owner\'s own transfer request as money out, with a dotted time', () => {
    const alert = extractBankAlert(mail('We have processed your funds transfer request',
      'We have received your request to make the following transfer: Date of Transfer : 10 Sep 2026 Time of Transfer : 07.05 AM SGT Amount : SGD 100.00 '
      + 'From your account : 360 Account (-111222) To account : Example Builder (-333444) at OTHER BANK Reference number : 1'));
    expect(alert).toMatchObject({ amountCents: -10000, merchantText: 'Example Builder', accountHint: 'acct-111222' });
    expect(alert.timestamp).toBe(singaporeWallTimeToUtcMs(2026, 8, 10, 7, 5));
  });

  it('uses the email date when the date in the text is years off', () => {
    const alert = extractBankAlert(mail('Transaction Alert', 'Ref 01/02/2000. SGD 3.00 was paid to EXAMPLE STALL'));
    expect(alert.timestamp).toBe(Date.parse('2026-09-10T22:40:00+08:00'));
  });

  it("files a shop's payment email as a receipt, and drops a bank notice without money", async () => {
    const receipt = 'From: billing@shop.example\nSubject: Payment received\nDate: Thu, 10 Sep 2026 22:40:00 +0800\n\nPayment received: USD 20.00 was charged to card ending 4242 at EXAMPLE HOSTING.';
    const filed = await resolveEmailAlert(Buffer.from(receipt), 'a.eml', 'message/rfc822', receipt, null);
    expect(filed.observations[0]?.adapterName).toBe('sender:shop.example');
    const notice = mail('Transaction Alerts', 'For your account security, your card linkage with a partner expired.');
    expect((await resolveEmailAlert(Buffer.from(notice), 'b.eml', 'message/rfc822', notice, null)).reviewText).toBeNull();
  });
});

describe('reading statements', () => {
  it('stops a row at the page footer, but not before its amount', () => {
    const next = () => false;
    expect(collectContinuation(['01 AUG SHOP 5.00', 'TOWN', 'Deposit Insurance Scheme', 'A HOLDER'], 1, next).text).toBe('TOWN');
    expect(collectContinuation(['01 AUG SHOP', 'OCBC Bank', 'TOWN 5.00'], 1, next).text).toBe('TOWN 5.00');
  });

  it('does not call one statement date a calendar month', () => {
    expect(extractStatementPeriod('Statement Date: 25 AUG 2026')).toBeNull();
  });
});

describe('rules', () => {
  const accounts = [
    { id: 'a', name: 'A', aliases: '["501-000111222"]' },
    { id: 'b', name: 'B', aliases: '["501-000333222"]' },
  ];
  it('finds an account by its last digits only when one fits', () => {
    expect(resolveAccountId({ hint: 'acct-111222', accounts })).toBe('a');
    expect(resolveAccountId({ hint: 'acct-3222', accounts })).toBe('b');
    expect(resolveAccountId({ hint: 'acct-222', accounts })).toBeNull();
    expect(resolveAccountId({ hint: 'card-1222', accounts })).toBeNull();
    expect(resolveAccountId({ hint: 'acct-1222', accounts: [...accounts, { id: 'c', name: 'C', aliases: '["999991222"]' }] })).toBeNull();
  });

  it('calls a payment to someone else spending, not a transfer', () => {
    const schema = { categories: [] };
    const blocked = (category: string, merchant: string) => guardCategoryDirection(schema as never, category, -100, merchant).blocked;
    expect(blocked('transfer', 'FAST PAYMENT via PayNow-Mobile to A PERSON')).toBe(true);
    expect(blocked('transfer', 'GIRO COLL CR CARD RECEIVABLE')).toBe(false);
    expect(blocked('transfer', 'FUND TRANSFER from own account')).toBe(false);
    expect(blocked('x.income-tax', 'FAST PAYMENT via PayNow-Mobile to A PERSON')).toBe(true);
    expect(blocked('x.income-tax', 'GIRO TAX OFFICE')).toBe(false);
  });

  it('knows a transit card check from a fare', () => {
    expect(isTransitHold('BUS/MRT SINGAPORE SGP', -10)).toBe(true);
    expect(isTransitHold('BUS/MRT SINGAPORE SGP', -119)).toBe(false);
    expect(isTransitHold('SHOP', -10)).toBe(false);
  });
});

describe('the ledger', () => {
  let db: Database.Database;
  let n = 0;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    db.prepare("INSERT INTO accounts (id, name, aliases, account_group, created_at) VALUES ('card', 'Card', '[\"card-1234\"]', 'credit', 0)").run();
  });
  afterEach(() => db.close());

  const observe = (day: string, cents: number, merchant: string, adapter: string, hint = 'card-1234') => {
    const id = `o${n++}`;
    db.prepare("INSERT INTO raw_documents (hash, filename, mime_type, uploaded_at, size_bytes) VALUES (?, ?, 'message/rfc822', 0, 1)").run(`d-${id}`, id);
    db.prepare("INSERT INTO observations (id, document_hash, account_hint, amount_cents, currency, timestamp, merchant_text, kind, adapter_name, created_at, is_statement) VALUES (?, ?, ?, ?, 'SGD', ?, ?, 'purchase', ?, 0, ?)")
      .run(id, `d-${id}`, hint, cents, at(day), merchant, adapter, adapter.endsWith('alert') || adapter.startsWith('sender:') ? 0 : 1);
    return id;
  };
  const line = (state: string, day: string, cents: number, merchant: string, adapter = state === 'pending' ? 'ocbc-alert' : 'ocbc-card') => {
    const obs = observe(day, cents, merchant, adapter);
    db.prepare("INSERT INTO transactions (id, account_id, amount_cents, currency, timestamp, merchant_text, state, observation_ids, created_at, updated_at) VALUES (?, 'card', ?, 'SGD', ?, ?, ?, ?, 0, 0)")
      .run(`t-${obs}`, cents, at(day), merchant, state, JSON.stringify([obs]));
    return `t-${obs}`;
  };
  const statement = (start: string, end: string, opening: number, closing: number, status = 'balanced') => {
    const id = `p${n++}`;
    db.prepare("INSERT INTO statement_periods (id, account_id, start_date, end_date, opening_balance_cents, closing_balance_cents, status, created_at) VALUES (?, 'card', ?, ?, ?, ?, ?, 0)")
      .run(id, midnight(start), midnight(end), opening, closing, status);
    return id;
  };
  const rows = () => db.prepare('SELECT id, state, observation_ids FROM transactions ORDER BY id').all() as Array<{ id: string; state: string; observation_ids: string }>;

  it('settles alerts a statement covers, keeps recent ones, and can undo it all', () => {
    statement('2026-08-01', '2026-08-31', 0, -1500);
    const billed = line('posted', '2026-08-06', -500, '-1234 COFFEE HOUSE');
    const renamed = line('posted', '2026-08-08', -1000, 'WALLET*9');
    const alert = line('pending', '2026-08-05', -500, 'COFFEE HOUSE TOWN');
    line('pending', '2026-08-07', -1000, 'RIDE APP');
    const released = line('pending', '2026-08-07', -1100, 'RIDE APP');
    const recent = line('pending', '2026-08-28', -700, 'BAKERY');
    db.prepare("INSERT INTO context_links (id, transaction_id, kind, source_id, snippet, created_at) VALUES ('c1', ?, 'order', 's', '', 0)").run(alert);
    db.prepare("INSERT INTO review_queue (id, reason, created_at) VALUES (?, 'low_confidence_category', 0)").run(`cat-${released}`);
    const before = JSON.stringify(rows());

    const log = new LedgerLog(db, 'run');
    expect(new SettlementService(db).settle('card', log)).toEqual({ merged: 2, dropped: 1 });
    expect(rows().map((row) => row.id).sort()).toEqual([billed, renamed, recent].sort());
    expect(JSON.parse(rows().find((row) => row.id === billed)!.observation_ids)).toHaveLength(2);
    expect(db.prepare('SELECT transaction_id AS t FROM context_links').get()).toEqual({ t: billed });
    expect(db.prepare('SELECT resolved FROM review_queue').get()).toEqual({ resolved: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM observations').get()).toEqual({ n: 6 });
    expect(new SettlementService(db).settle('card', log)).toEqual({ merged: 0, dropped: 0 });

    undoLedgerRun(db, 'run');
    expect(JSON.stringify(rows())).toBe(before);
    expect(db.prepare('SELECT transaction_id AS t FROM context_links').get()).toEqual({ t: alert });
    expect(undoLedgerRun(db, 'run')).toBe(0);
  });

  it('drops nothing on the word of a statement that does not add up', () => {
    statement('2026-08-01', '2026-08-31', 0, -1500, 'unbalanced');
    line('pending', '2026-08-05', -500, 'COFFEE HOUSE');
    expect(new SettlementService(db).settle('card')).toEqual({ merged: 0, dropped: 0 });
  });

  it('marks a statement that opens elsewhere than the last one closed', () => {
    statement('2026-07-01', '2026-07-31', 0, 0);
    const bad = statement('2026-08-01', '2026-08-31', -900, -900);
    const service = new ReconciliationService(db);
    expect(service.reconcilePeriod(bad, 'adapter')).toMatchObject({ success: false, discrepancyCents: 0 });
    db.prepare('UPDATE statement_periods SET opening_balance_cents = 4, closing_balance_cents = 4 WHERE id = ?').run(bad);
    expect(service.reconcilePeriod(bad, 'adapter').success).toBe(true); // a quiet month's cents of interest
  });

  it('retires a masked copy without losing the evidence', () => {
    const tx = line('pending', '2026-09-05', -500, 'COFFEE HOUSE');
    supersedeAlert(db, `d-${tx.slice(2)}`);
    expect(rows()).toEqual([]);
    expect(db.prepare('SELECT adapter_name AS a FROM observations').get()).toEqual({ a: 'superseded:ocbc-alert' });
    expect(isRedacted('card (-[redacted code])')).toBe(true);
    expect(isRedacted('card (-1234)')).toBe(false);
  });

  it('never turns a transit check into spending, or a receipt into a question', async () => {
    const pipeline = new PipelineService(db, null, []);
    await pipeline.processDocument(`d-${observe('2026-09-05', -10, 'BUS/MRT SINGAPORE SGP', 'ocbc-alert')}`, { skipLlmFallback: true });
    await pipeline.processDocument(`d-${observe('2026-09-05', -500, 'SHOP', 'sender:shop.example', 'unknown')}`, { skipLlmFallback: true });
    expect(rows()).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM review_queue').get()).toEqual({ n: 0 });
    const unknown = `d-${observe('2026-09-05', -500, 'SHOP', 'ocbc-alert', 'unknown')}`;
    await pipeline.processDocument(unknown, { skipLlmFallback: true });
    await pipeline.processDocument(unknown, { skipLlmFallback: true });
    expect(db.prepare('SELECT COUNT(*) AS n FROM review_queue').get()).toEqual({ n: 1 });
  });

  it('takes the billed amount when the alert was a cent off', async () => {
    line('pending', '2026-09-05', -500, 'COFFEE HOUSE');
    await new PipelineService(db, null, []).processDocument(`d-${observe('2026-09-06', -501, 'COFFEE HOUSE', 'ocbc-card')}`, { skipLlmFallback: true });
    expect(db.prepare('SELECT state, amount_cents AS cents FROM transactions').all()).toEqual([{ state: 'posted', cents: -501 }]);
  });

  it('does not learn a category from a three-letter word', () => {
    const memory = new MerchantMemory(db);
    memory.add('AIR', 'travel', 5);
    memory.add('BAKERY', 'food', 5);
    const hit = memory.lookup('COOL AIR SERVICES');
    expect(hit === null || !memory.canAutoApply(hit)).toBe(true);
    expect(memory.canAutoApply(memory.lookup('TOWN BAKERY')!)).toBe(true);
  });
});

it('leaves an ordinary extraction alone', () => {
  expect(extractionToObservation(extractBankAlert('Subject: hello\n\nhow are you'), 'x')).toBeNull();
});
