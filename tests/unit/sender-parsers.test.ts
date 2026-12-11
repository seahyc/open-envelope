import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../src/server/db/migrations.js';
import { mailText, senderKey, type MailText } from '../../src/server/services/sender-parsers/mail-text.js';
import {
  applySpec,
  compareToExpectation,
  parseCapturedDate,
  validateSpec,
  type SampleExpectation,
  type SenderParserSpec,
} from '../../src/server/services/sender-parsers/spec.js';
import { draftSenderParser, type DraftModel } from '../../src/server/services/sender-parsers/drafter.js';
import { SenderParserService } from '../../src/server/services/sender-parsers/service.js';
import { resolveEmailAlert } from '../../src/server/services/email-alert-ingest.js';
import { singaporeWallTimeToUtcMs } from '../../src/server/adapters/singapore/bank-alert-extract.js';

// Synthetic mails only: example.test senders, made-up amounts and card digits.
function receipt(total: string, when: string, last4 = '4321', mailDate = 'Thu, 10 Dec 2026 12:05:00 +0800'): string {
  return [
    'From: Ride Co <no-reply@mail.ride.example>',
    'Subject: Your ride receipt',
    `Date: ${mailDate}`,
    'Content-Type: text/html; charset="utf-8"',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    `<html><body><p>Thanks for riding!</p><table><tr><td>Total</td><td>S$ ${total}</td></tr>`,
    `<tr><td>Paid by</td><td>Mastercard =E2=80=A2=E2=80=A2=E2=80=A2=E2=80=A2 ${last4}</td></tr>`,
    `<tr><td>Picked up</td><td>${when}</td></tr></table></body></html>`,
  ].join('\r\n');
}

function shipped(): string {
  return [
    'From: Ride Co <no-reply@mail.ride.example>',
    'Subject: Your parcel is on its way',
    'Date: Thu, 10 Dec 2026 12:05:00 +0800',
    '',
    'Your parcel has shipped. Track it in the app.',
  ].join('\n');
}

const SPEC: SenderParserSpec = {
  sender: 'ride.example',
  templates: [
    {
      id: 'receipt',
      subject: 'ride receipt',
      transaction: true,
      amount: { pattern: 'Total S\\$ ([\\d,]+\\.\\d{2})' },
      currency: 'SGD',
      merchant: 'Ride Co',
      date: { pattern: 'Picked up (\\d{1,2} \\w{3} \\d{4},? \\d{1,2}:\\d{2})' },
      last4: { pattern: 'Mastercard ([•\\d ]+\\d)' },
      direction: 'debit',
      kind: 'purchase',
    },
    { id: 'shipped', subject: 'on its way', transaction: false },
  ],
};

function expectation(hash: string, cents: number, date: string, last4: string | null = '4321'): SampleExpectation {
  return { documentHash: hash, isTransaction: true, amountCents: cents, currency: 'SGD', date, merchant: 'Ride Co', last4, direction: 'debit' };
}

describe('mail text', () => {
  it('decodes quoted-printable HTML into one line of text', () => {
    const mail = mailText(receipt('18.40', '10 Dec 2026 11:52'));
    expect(mail.subject).toBe('Your ride receipt');
    expect(mail.body).toContain('Total S$ 18.40');
    expect(mail.body).toContain('Mastercard •••• 4321');
    expect(mail.body).not.toContain('<');
    expect(mail.date).toBe(new Date('Thu, 10 Dec 2026 12:05:00 +0800').getTime());
  });

  it('reads the parts of a multipart mail and encoded subjects', () => {
    const raw = [
      'From: Shop <orders@shop.example>',
      'Subject: =?UTF-8?B?UGF5bWVudCByZWNlaXZlZA==?=',
      'Content-Type: multipart/alternative; boundary="b1"',
      '',
      '--b1',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('You paid SGD 12.00 to Shop. '.repeat(10)).toString('base64'),
      '--b1--',
    ].join('\n');
    const mail = mailText(raw);
    expect(mail.subject).toBe('Payment received');
    expect(mail.body).toContain('You paid SGD 12.00 to Shop.');
  });

  it('strips HTML that a sender put in the text/plain part', () => {
    const html = '<html><body><table><tr><td style=\\"color: red\\">Total</td><td><p>S$12.30</p></td></tr></table></body></html> '.repeat(3);
    const mail = mailText(['From: Shop <a@shop.example>', 'Subject: Receipt', 'Content-Type: text/plain', '', html].join('\n'));
    expect(mail.body).toContain('Total S$12.30');
    expect(mail.body).not.toMatch(/<|style/);
  });

  it('keys senders by registrable domain, and personal mail by address', () => {
    expect(senderKey('Ride Co <no-reply@mail.ride.example>')).toBe('ride.example');
    expect(senderKey('Clinic <billing@mail.clinic.com.sg>')).toBe('clinic.com.sg');
    expect(senderKey('A Person <someone@gmail.com>')).toBe('someone@gmail.com');
    expect(senderKey('')).toBe('');
  });
});

describe('sender parser spec', () => {
  it('parses a receipt and keeps only the last four digits of the card', () => {
    const result = applySpec(SPEC, mailText(receipt('1,218.40', '10 Dec 2026 11:52', '5555 6666 4321')));
    expect(result.status).toBe('parsed');
    if (result.status !== 'parsed') return;
    expect(result.observation.amountCents).toBe(-121840);
    expect(result.observation.currency).toBe('SGD');
    expect(result.observation.accountHint).toBe('card-4321');
    expect(result.observation.timestamp).toBe(singaporeWallTimeToUtcMs(2026, 11, 10, 11, 52));
    expect(result.observation.parseMethod).toBe('sender-parser');
    expect(result.observation.adapterName).toBe('sender:ride.example');
  });

  it('marks a mail that moves no money as not a transaction', () => {
    expect(applySpec(SPEC, mailText(shipped()))).toEqual({ status: 'not_transaction', templateId: 'shipped' });
  });

  it('fails a template when a field is missing, and skips mail no template fits', () => {
    const noTotal = receipt('18.40', '10 Dec 2026 11:52').replace('Total', 'Subtotal only');
    const failed = applySpec(SPEC, mailText(noTotal.replace('<td>Subtotal only</td>', '<td>Nothing</td>')));
    expect(failed.status).toBe('failed');
    const other = mailText(receipt('1.00', '10 Dec 2026 11:52').replace('Your ride receipt', 'Newsletter'));
    expect(applySpec(SPEC, other).status).toBe('no_template');
  });

  it('rejects unsafe or incomplete specs', () => {
    expect(validateSpec(SPEC)).toEqual([]);
    const nested = { ...SPEC, templates: [{ ...SPEC.templates[0]!, subject: '(a+)+$' }] };
    expect(validateSpec(nested).join()).toContain('nested quantifier');
    const noAmount = { ...SPEC, templates: [{ ...SPEC.templates[0]!, amount: undefined }] };
    expect(validateSpec(noAmount).join()).toContain('amount');
    const badCurrency = { ...SPEC, templates: [{ ...SPEC.templates[0]!, currency: 'dollars' }] };
    expect(validateSpec(badCurrency).join()).toContain('currency');
  });

  it('flags a card number the independent read did not see', () => {
    const result = applySpec(SPEC, mailText(receipt('18.40', '10 Dec 2026 11:52')));
    expect(compareToExpectation(result, expectation('h', 1840, '2026-12-10'))).toEqual([]);
    expect(compareToExpectation(result, expectation('h', 1840, '2026-12-10', null))).toEqual(['last4']);
    expect(compareToExpectation(result, expectation('h', 1841, '2026-12-12'))).toEqual(['amount', 'date']);
  });
});

describe('marketplace orders', () => {
  const ORDER = [
    'From: Shop Hub <orders@mail.shophub.example>',
    'Subject: Payment confirmed for your order',
    'Date: Thu, 10 Dec 2026 12:05:00 +0800',
    '',
    'Sold by Tiny Gadgets Store. Order total S$ 23.90. Paid on 10 Dec 2026 11:52.',
  ].join('\n');
  const MARKET: SenderParserSpec = {
    sender: 'shophub.example',
    templates: [{
      id: 'paid', subject: 'payment confirmed', transaction: true,
      amount: { pattern: 'Order total S\\$ ([\\d,]+\\.\\d{2})' }, currency: 'SGD', merchant: 'Shop Hub',
      note: { pattern: 'Sold by (.+?)\\.' },
      date: { pattern: 'Paid on (\\d{1,2} \\w{3} \\d{4} \\d{1,2}:\\d{2})' }, direction: 'debit', kind: 'purchase',
    }],
  };

  it('keeps the brand as merchant and the seller as the reference', () => {
    expect(validateSpec(MARKET)).toEqual([]);
    const result = applySpec(MARKET, mailText(ORDER));
    expect(result.status).toBe('parsed');
    if (result.status !== 'parsed') return;
    expect(result.observation.merchantText).toBe('Shop Hub');
    expect(result.observation.reference).toBe('Tiny Gadgets Store');
    const read: SampleExpectation = {
      documentHash: 'h', isTransaction: true, amountCents: 2390, currency: 'SGD', date: '2026-12-10',
      merchant: 'Shop Hub', note: 'Tiny Gadgets Store', last4: null, direction: 'debit',
    };
    expect(compareToExpectation(result, read)).toEqual([]);
    expect(compareToExpectation(result, { ...read, merchant: 'Tiny Gadgets Store' })).toEqual(['merchant']);
    expect(compareToExpectation(result, { ...read, note: null })).toEqual(['note']);
    const noNote = applySpec({ ...MARKET, templates: [{ ...MARKET.templates[0]!, note: undefined }] }, mailText(ORDER));
    expect(compareToExpectation(noNote, read)).toEqual([]);
    expect(compareToExpectation(noNote, { ...read, note: undefined })).toEqual([]);
  });
});

describe('captured dates', () => {
  it('reads day-first dates with ordinals and month-first dates', () => {
    expect(parseCapturedDate('2nd Oct, 2026 12:08 AM')).toBe(singaporeWallTimeToUtcMs(2026, 9, 2, 0, 8));
    expect(parseCapturedDate('10th Oct, 2026 6:12 PM')).toBe(singaporeWallTimeToUtcMs(2026, 9, 10, 18, 12));
    expect(parseCapturedDate('Dec 11, 2026 4:52 PM')).toBe(singaporeWallTimeToUtcMs(2026, 11, 11, 16, 52));
    expect(parseCapturedDate('11 Dec 2026 16:52')).toBe(singaporeWallTimeToUtcMs(2026, 11, 11, 16, 52));
  });
});

describe('drafting', () => {
  const samples = [
    { documentHash: 'd1', mail: mailText(receipt('18.40', '10 Dec 2026 11:52')) },
    { documentHash: 'd2', mail: mailText(receipt('7.10', '09 Dec 2026 08:03', '4321', 'Wed, 09 Dec 2026 08:10:00 +0800')) },
    { documentHash: 'd3', mail: mailText(shipped()) },
  ];
  const reads: Record<string, Omit<SampleExpectation, 'documentHash'>> = {
    'Total S$ 18.40': { ...expectation('', 1840, '2026-12-10') },
    'Total S$ 7.10': { ...expectation('', 710, '2026-12-09') },
  };
  const notTx = { isTransaction: false, amountCents: null, currency: null, date: null, merchant: null, last4: null, direction: null };

  function fakeModel(drafts: unknown[]): DraftModel & { feedback: Array<string | null> } {
    const feedback: Array<string | null> = [];
    return {
      name: 'fake',
      feedback,
      async read(mail: MailText) {
        const key = Object.keys(reads).find((k) => mail.body.includes(k));
        return key ? reads[key]! : notTx;
      },
      async draft(_sender, _mails, fb) {
        feedback.push(fb);
        return drafts.shift();
      },
    };
  }

  it('redrafts with the differences until every sample is reproduced', async () => {
    const wrong = { ...SPEC, templates: [{ ...SPEC.templates[0]!, merchant: 'Somebody Else' }, SPEC.templates[1]!] };
    const model = fakeModel([wrong, SPEC]);
    const result = await draftSenderParser(model, 'ride.example', samples);
    expect(result.failures).toEqual([]);
    expect(result.attempts).toBe(2);
    expect(result.failures).toEqual([]);
    expect(result.spec?.templates).toHaveLength(2);
    expect(model.feedback[0]).toBeNull();
    expect(model.feedback[1]).toContain('merchant');
    expect(result.expectations).toHaveLength(3);
  });

  it('gives up after the attempt limit and reports field names only', async () => {
    const wrong = { ...SPEC, templates: [{ ...SPEC.templates[0]!, merchant: 'Somebody Else' }, SPEC.templates[1]!] };
    const result = await draftSenderParser(fakeModel([wrong, wrong, wrong]), 'ride.example', samples);
    expect(result.attempts).toBe(3);
    expect(result.failures).toEqual(['sample 1: merchant', 'sample 2: merchant']);
    expect(result.failures.join()).not.toMatch(/\d+\.\d{2}/);
  });
});

describe('sender parser service', () => {
  let db: Database.Database;
  const docs = new Map<string, string>();
  let service: SenderParserService;

  function queue(hash: string, raw: string): void {
    docs.set(hash, raw);
    db.prepare(`INSERT INTO raw_documents (hash, filename, mime_type, uploaded_at, size_bytes) VALUES (?, ?, 'message/rfc822', 1, 1)`)
      .run(hash, `email_${hash}`);
    db.prepare(`INSERT INTO review_queue (id, document_hash, reason, detail, created_at) VALUES (?, ?, 'unparsed_alert', '{}', 1)`)
      .run(`r-${hash}`, hash);
  }

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    docs.clear();
    service = new SenderParserService(db, async (hash) => (docs.has(hash) ? Buffer.from(docs.get(hash)!) : null), () => 1000);
    queue('d1', receipt('18.40', '10 Dec 2026 11:52'));
    queue('d2', receipt('7.10', '09 Dec 2026 08:03', '4321', 'Wed, 09 Dec 2026 08:10:00 +0800'));
    queue('d3', shipped());
  });

  const reads = (): SampleExpectation[] => [
    expectation('d1', 1840, '2026-12-10'),
    expectation('d2', 710, '2026-12-09'),
    { documentHash: 'd3', isTransaction: false, amountCents: null, currency: null, date: null, merchant: null, last4: null, direction: null },
  ];

  it('activates a spec only when it reproduces every queued sample', async () => {
    const queued = await service.queuedSamples();
    expect([...queued.keys()]).toEqual(['ride.example']);
    const samples = queued.get('ride.example')!;

    const missingRead = service.verifyAndStore(SPEC, reads().slice(0, 2), samples, 'test');
    expect(missingRead.status).toBe('rejected');
    expect(missingRead.failures).toEqual(['sample 3: no independent read']);
    expect(service.activeSpec('ride.example')).toBeNull();

    const ok = service.verifyAndStore(SPEC, reads(), samples, 'test');
    expect(ok.status).toBe('active');
    expect(ok.samplesPassed).toBe(3);
    expect(service.activeSpec('ride.example')?.templates).toHaveLength(2);

    const again = service.verifyAndStore(SPEC, reads(), samples, 'test');
    expect(again.status).toBe('active');
    expect(service.list().map((p) => p.status)).toEqual(['rejected', 'retired', 'active']);
  });

  it('re-runs the queue: parsed mail becomes observations, non-transactions are resolved', async () => {
    const samples = (await service.queuedSamples()).get('ride.example')!;
    service.verifyAndStore(SPEC, reads(), samples, 'test');
    queue('d4', receipt('3.00', '10 Dec 2026 11:52').replace('no-reply@mail.ride.example', 'hello@other.example'));

    const dry = await service.rerunQueue(null, { dryRun: true });
    expect(dry).toMatchObject({ queued: 4, parsed: 2, notTransaction: 1, untouched: 1 });
    expect((db.prepare('SELECT COUNT(*) AS n FROM observations').get() as { n: number }).n).toBe(0);

    const processed: string[] = [];
    const counts = await service.rerunQueue({ processDocument: async (hash) => { processed.push(hash); } });
    expect(counts).toMatchObject({ parsed: 2, notTransaction: 1, untouched: 1 });
    expect(processed).toEqual(['d1', 'd2']);
    const hints = db.prepare(`SELECT account_hint, parse_method FROM observations ORDER BY document_hash`).all();
    expect(hints).toEqual([
      { account_hint: 'card-4321', parse_method: 'sender-parser' },
      { account_hint: 'card-4321', parse_method: 'sender-parser' },
    ]);
    const open = db.prepare(`SELECT document_hash FROM review_queue WHERE resolved = 0`).all();
    expect(open).toEqual([{ document_hash: 'd4' }]);
    const resolution = db.prepare(`SELECT json_extract(detail, '$.resolution') AS r FROM review_queue WHERE id = 'r-d3'`).get();
    expect(resolution).toEqual({ r: 'sender-parser: not a transaction (shipped)' });

    expect((await service.rerunQueue(null)).queued).toBe(1);
  });

  it('is used at ingest before the review queue', async () => {
    const samples = (await service.queuedSamples()).get('ride.example')!;
    service.verifyAndStore(SPEC, reads(), samples, 'test');
    const raw = receipt('9.99', '10 Dec 2026 11:52');
    const resolved = await resolveEmailAlert(Buffer.from(raw), 'r.eml', 'message/rfc822', raw, null, (t) => service.parse(t));
    expect(resolved.method).toBe('sender-parser');
    expect(resolved.observations[0]?.amountCents).toBe(-999);
    const ship = shipped();
    const quiet = await resolveEmailAlert(Buffer.from(ship), 's.eml', 'message/rfc822', ship, null, (t) => service.parse(t));
    expect(quiet).toMatchObject({ method: 'sender-parser', observations: [], reviewText: null });
  });
});
