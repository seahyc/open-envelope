import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../src/server/db/migrations.js';
import { PipelineService } from '../../src/server/services/pipeline-service.js';
import {
  alertTimestamp,
  SMS_BODY_MAX_CHARS,
  SMS_MAX_BYTES,
  SmsIngestService,
} from '../../src/server/services/context/sms-ingest.js';
import { purgeOldSmsMessages, SMS_MESSAGE_TTL_MS } from '../../src/server/services/context/retention.js';

const FEED = 'alex-iphone';
const SECRET = 'test-only-sms-feed-secret';
const TOKEN = `sms.${FEED}.${SECRET}`;
const NOW = Date.UTC(2026, 11, 11, 8, 52, 30); // 11 Dec 2026 16:52:30 SGT
const AUTH = { authorization: `Bearer ${TOKEN}` };

const CARD_ALERT = 'Card ending 2345 was charged SGD 125.50 at GROCERY STORE ORCHARD on 11/12/26 16:52. Never share your OTP.';

function body(payload: Record<string, unknown>): Buffer {
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

describe('SMS ingest', () => {
  let db: Database.Database;
  let pipeline: PipelineService;
  let service: SmsIngestService;
  let clock: number;
  const previousFlag = process.env.CONTEXT_SMS;

  const post = (payload: Record<string, unknown>, headers: { authorization?: string | null } = AUTH) =>
    service.ingest(headers, body(payload));
  const count = (table: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const feedRow = () => db.prepare(
    'SELECT received_count, duplicate_count, otp_dropped_count, last_received_at FROM sms_feeds WHERE id = ?',
  ).get(FEED) as { received_count: number; duplicate_count: number; otp_dropped_count: number; last_received_at: number | null };

  beforeEach(() => {
    process.env.CONTEXT_SMS = '1';
    clock = NOW;
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    db.prepare(
      "INSERT INTO household_members (id, name, email, created_at) VALUES ('mem-alex', 'Alex', 'alex@example.com', ?)",
    ).run(NOW);
    db.prepare(
      `INSERT INTO accounts (id, name, aliases, account_group, created_at) VALUES ('card', 'Card', '["card-2345"]', 'credit', ?)`,
    ).run(NOW);
    pipeline = new PipelineService(db, null, []);
    service = new SmsIngestService(db, (hash) => pipeline.processDocument(hash, { skipLlmFallback: true }), () => clock);
    service.upsertFeed(FEED, 'mem-alex', SECRET);
  });

  afterEach(() => {
    if (previousFlag === undefined) delete process.env.CONTEXT_SMS;
    else process.env.CONTEXT_SMS = previousFlag;
    db.close();
  });

  describe('auth and limits', () => {
    it('returns 404 while the flag is off', async () => {
      process.env.CONTEXT_SMS = '0';
      expect(await post({ sender: 'Alex', body: 'hello' })).toEqual({ status: 404, body: null });
    });

    it('rejects a missing, malformed, unknown or wrong token with an empty 401', async () => {
      const payload = { sender: 'Alex', body: 'hello' };
      for (const authorization of [
        undefined,
        null,
        `Basic ${Buffer.from(`${FEED}:${SECRET}`).toString('base64')}`,
        `Bearer ${SECRET}`,
        `Bearer sms.nobody.${SECRET}`,
        `Bearer sms.${FEED}.not-the-secret-not-the-secret`,
        `Bearer ext.${FEED}.${SECRET}`,
      ]) {
        expect(await post(payload, { authorization })).toEqual({ status: 401, body: null });
      }
      expect(count('sms_messages')).toBe(0);
      expect(feedRow().received_count).toBe(0);
    });

    it('keeps the real token working while wrong secrets are being tried', async () => {
      expect((await post({ sender: 'Alex', body: 'first' })).status).toBe(200);
      for (let i = 0; i < 25; i += 1) {
        const guess = { authorization: `Bearer sms.${FEED}.wrong-secret-number-${String(i).padStart(4, '0')}` };
        expect((await post({ sender: 'Alex', body: 'guess' }, guess)).status).toBe(401);
      }
      expect((await post({ sender: 'Alex', body: 'second' })).status).toBe(200);
    });

    it('accepts the real token straight after a restart even when wrong secrets came first', async () => {
      for (let i = 0; i < 25; i += 1) {
        const guess = { authorization: `Bearer sms.${FEED}.wrong-secret-number-${String(i).padStart(4, '0')}` };
        expect((await post({ sender: 'Alex', body: 'guess' }, guess)).status).toBe(401);
      }
      expect((await post({ sender: 'Alex', body: 'first' })).status).toBe(200);
    });

    it('stops accepting the old secret once the feed secret changes', async () => {
      expect((await post({ sender: 'Alex', body: 'before' })).status).toBe(200);
      service.upsertFeed(FEED, 'mem-alex', 'test-only-rotated-feed-secret');
      expect((await post({ sender: 'Alex', body: 'after' })).status).toBe(401);
    });

    it('rejects an oversize request or message with 413', async () => {
      const huge = Buffer.alloc(SMS_MAX_BYTES + 1, 0x20);
      expect(await service.ingest(AUTH, huge)).toEqual({ status: 413, body: null });
      const long = await post({ sender: 'Alex', body: 'x'.repeat(SMS_BODY_MAX_CHARS + 1) });
      expect(long.status).toBe(413);
      expect(count('sms_messages')).toBe(0);
    });

    it('rejects a body that is not JSON or lacks sender or text with 400', async () => {
      expect((await service.ingest(AUTH, Buffer.from('sender=Alex&body=hi'))).status).toBe(400);
      expect((await service.ingest(AUTH, Buffer.from('[]'))).status).toBe(400);
      expect((await post({ sender: 'Alex' })).status).toBe(400);
      expect((await post({ sender: 'Alex', body: '   ' })).status).toBe(400);
    });

    it('rate-limits a feed with 429', async () => {
      service.rateLimitMax = 2;
      expect((await post({ sender: 'Alex', body: 'one' })).status).toBe(200);
      expect((await post({ sender: 'Alex', body: 'two' })).status).toBe(200);
      expect((await post({ sender: 'Alex', body: 'three' })).status).toBe(429);
      clock += 61_000;
      expect((await post({ sender: 'Alex', body: 'three' })).status).toBe(200);
    });
  });

  describe('storing', () => {
    it('stores the raw text of a message that is not a bank alert', async () => {
      const result = await post({ sender: ' Alex\n', body: 'Dinner at 7?\r\nSee you there. ' });
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ stored: true, kind: 'raw' });
      const row = db.prepare('SELECT * FROM sms_messages').get() as Record<string, unknown>;
      expect(row).toMatchObject({
        feed_id: FEED,
        member_id: 'mem-alex',
        household_id: 'hh-1',
        sender: 'Alex',
        body: 'Dinner at 7?\nSee you there.',
        received_at: NOW,
        ingested_at: NOW,
        status: 'raw',
        document_hash: null,
        observation_id: null,
      });
      expect(count('observations')).toBe(0);
      expect(feedRow()).toMatchObject({ received_count: 1, last_received_at: NOW });
    });

    it('accepts the field names a Shortcut is likely to use', async () => {
      expect((await post({ from: 'Alex', text: 'one' })).body).toMatchObject({ stored: true });
      expect((await post({ sender: 'Alex', message: 'two' })).body).toMatchObject({ stored: true });
      expect((await post({ sender: 'Alex', content: 'three' })).body).toMatchObject({ stored: true });
    });

    it('stores the same sender and text once per minute', async () => {
      const payload = { sender: 'Alex', body: 'Running late' };
      const first = await post(payload);
      clock += 20_000;
      const second = await post(payload);
      expect(second.body).toEqual({ stored: false, duplicate: true, id: (first.body as { id: string }).id });
      clock += 39_000;
      expect((await post({ sender: 'ALEX', body: 'Running late' })).body).toMatchObject({ duplicate: true });
      expect(count('sms_messages')).toBe(1);
      expect(feedRow().duplicate_count).toBe(2);

      // Past the window it is a new message; so is a different sender or text.
      clock += 62_000;
      expect((await post(payload)).body).toMatchObject({ stored: true });
      expect((await post({ sender: 'Sam', body: 'Running late' })).body).toMatchObject({ stored: true });
      expect((await post({ sender: 'Alex', body: 'Running late!' })).body).toMatchObject({ stored: true });
      expect(count('sms_messages')).toBe(4);
    });

    it('dedupes a retry that carries the same phone timestamp', async () => {
      const payload = { sender: 'Alex', body: 'Running late', received_at: '2026-12-11T16:50:00+08:00' };
      expect((await post(payload)).body).toMatchObject({ stored: true });
      clock += 90_000;
      expect((await post(payload)).body).toMatchObject({ duplicate: true });
      const row = db.prepare('SELECT received_at FROM sms_messages').get() as { received_at: number };
      expect(row.received_at).toBe(Date.UTC(2026, 11, 11, 8, 50, 0));
    });

    it('trusts only ISO 8601 or epoch receive times near now', async () => {
      const at = async (received_at: unknown, text: string) => {
        await post({ sender: 'Alex', body: text, received_at });
        return (db.prepare('SELECT received_at FROM sms_messages WHERE body = ?').get(text) as { received_at: number }).received_at;
      };
      expect(await at(Math.floor(NOW / 1000) - 60, 'epoch seconds')).toBe(NOW - 60_000 - (NOW % 1000));
      expect(await at(NOW - 5_000, 'epoch ms')).toBe(NOW - 5_000);
      expect(await at('11/12/2026, 4:52 PM', 'locale date')).toBe(NOW);
      expect(await at('11 Dec 2026 at 4:52 PM', 'shortcuts default date')).toBe(NOW);
      expect(await at('2027-01-01T00:00:00Z', 'future')).toBe(NOW);
      expect(await at(NOW - 29 * 86_400_000, 'delivered late')).toBe(NOW - 29 * 86_400_000);
      expect(await at('2026-11-01T00:00:00Z', 'too old')).toBe(NOW);
      expect(await at({ nested: true }, 'not a date')).toBe(NOW);
    });
  });

  describe('one-time codes', () => {
    it('drops a one-time code, keeps only a counter and stores no text anywhere', async () => {
      const otp = 'OTP 482913 for SGD 120.00 transaction at ONLINE SHOP with card ending 2345. Do not share.';
      const result = await post({ sender: 'OCBC', body: otp });
      expect(result).toEqual({ status: 200, body: { stored: false, dropped: 'otp' } });
      expect(count('sms_messages')).toBe(0);
      expect(count('observations')).toBe(0);
      expect(count('raw_documents')).toBe(0);
      expect(count('transactions')).toBe(0);
      expect(feedRow()).toMatchObject({ otp_dropped_count: 1, received_count: 1 });

      // Nothing in any table holds the code.
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
      for (const { name } of tables) {
        for (const row of db.prepare(`SELECT * FROM ${name}`).all()) {
          expect(JSON.stringify(row), name).not.toContain('482913');
        }
      }

      await post({ sender: 'Example', body: 'Your verification code is 771204' });
      expect(feedRow().otp_dropped_count).toBe(2);
      expect(service.status('hh-1').feeds[0]).toMatchObject({ otpDropped: 2, stored: 0, received: 2 });
    });
  });

  describe('bank alerts', () => {
    it('turns a bank card alert into a pending transaction through the alert pipeline', async () => {
      const result = await post({ sender: 'OCBC', body: CARD_ALERT });
      expect(result.body).toMatchObject({ stored: true, kind: 'alert' });

      const obs = db.prepare('SELECT * FROM observations').get() as Record<string, unknown>;
      expect(obs).toMatchObject({
        household_id: 'hh-1',
        account_hint: 'card-2345',
        amount_cents: -12550,
        currency: 'SGD',
        merchant_text: 'GROCERY STORE ORCHARD',
        kind: 'purchase',
        adapter_name: 'sms-alert',
        is_statement: 0,
        parse_method: 'patterns+hint',
        timestamp: Date.UTC(2026, 11, 11, 8, 52, 0),
      });
      const tx = db.prepare('SELECT account_id, amount_cents, state, merchant_text, observation_ids FROM transactions').get();
      expect(tx).toEqual({
        account_id: 'card',
        amount_cents: -12550,
        state: 'pending',
        merchant_text: 'GROCERY STORE ORCHARD',
        observation_ids: JSON.stringify([obs.id]),
      });
      const sms = db.prepare('SELECT status, observation_id, document_hash, body FROM sms_messages').get() as Record<string, unknown>;
      expect(sms).toMatchObject({ status: 'alert', observation_id: obs.id, document_hash: obs.document_hash, body: CARD_ALERT });
      expect(service.status('hh-1').feeds[0]).toMatchObject({ stored: 1, alerts: 1 });
    });

    it('uses the receive time when the text has no year or no clock time', async () => {
      await post({ sender: 'DBS', body: 'Your DBS/POSB card ending 2345 was used for SGD 45.67 at COFFEE SHOP on 11 Dec 16:52 (SGT).' });
      clock += 120_000;
      await post({ sender: 'UOB', body: 'A transaction of SGD 12.00 was made with your UOB Card ending 2345 on 11/12/26 at BOOK STORE.' });
      const rows = db.prepare('SELECT merchant_text, timestamp FROM observations ORDER BY created_at').all();
      expect(rows).toEqual([
        { merchant_text: 'COFFEE SHOP', timestamp: NOW },
        { merchant_text: 'BOOK STORE', timestamp: NOW + 120_000 },
      ]);
    });

    it('drops the card wording that SMS puts after the merchant', async () => {
      await post({ sender: 'TrustBank', body: 'You spent SGD 8.50 at FOOD COURT with your Trust card ending 2345.' });
      expect(db.prepare('SELECT merchant_text FROM observations').get()).toEqual({ merchant_text: 'FOOD COURT' });
    });

    it('stores a message that arrives with no sender', async () => {
      // A phone automation cannot always read a bank's sender name.
      expect((await post({ body: 'Dinner at 7?' })).body).toMatchObject({ stored: true, kind: 'raw' });
      expect((await post({ sender: '   ', body: 'See you there' })).body).toMatchObject({ stored: true, kind: 'raw' });
      expect(db.prepare('SELECT sender, body FROM sms_messages ORDER BY ingested_at, body').all()).toEqual([
        { sender: '', body: 'Dinner at 7?' },
        { sender: '', body: 'See you there' },
      ]);
    });

    it('reads the bank from the text only when there is no sender at all', async () => {
      const text = 'Your DBS/POSB card ending 2345 was used for SGD 45.67 at COFFEE SHOP on 11 Dec 16:52 (SGT).';
      // A phone number that quotes a bank's wording is not that bank.
      expect((await post({ sender: '+6591234567', body: text })).body).toMatchObject({ stored: true, kind: 'raw' });
      expect(count('observations')).toBe(0);

      clock += 5 * 60_000;
      expect((await post({ sender: '', body: text })).body).toMatchObject({ stored: true, kind: 'alert' });
      expect(db.prepare('SELECT account_hint, amount_cents, merchant_text, adapter_name FROM observations').all()).toEqual([
        { account_hint: 'card-2345', amount_cents: -4567, merchant_text: 'COFFEE SHOP', adapter_name: 'sms-alert' },
      ]);

      // No sender and no bank named: stays raw.
      clock += 5 * 60_000;
      expect((await post({ body: 'Card ending 2345 was charged SGD 9.90 at BOOK STORE on 11 Dec 16:52 (SGT).' })).body)
        .toMatchObject({ stored: true, kind: 'raw' });
      expect(count('observations')).toBe(1);
    });

    it('keeps texts that do not match the alert format as raw rows', async () => {
      const raws: Array<[string, string]> = [
        // Not a recognised bank sender.
        ['+6591234567', 'Your card ending 2345 was charged SGD 45.67 at COFFEE SHOP'],
        ['Example Shop', 'Your card ending 2345 was charged SGD 45.67 at COFFEE SHOP'],
        // A bank promotion: no card or account named.
        ['DBS', 'Enjoy 10% cashback when you spend SGD 50.00 at GROCERY STORE this weekend. T&Cs apply.'],
        // Marked as advertising.
        ['DBS', '<ADV> Your card ending 2345: spend SGD 50.00 at GROCERY STORE and get a gift.'],
        // No merchant the parser can read.
        ['GXS', 'You received SGD 100.00 in your GXS account ending 7788 on 11 Dec 2026 4:52PM.'],
        // No amount.
        ['OCBC', 'Your OCBC card ending 2345 has been activated.'],
      ];
      for (const [sender, text] of raws) {
        expect((await post({ sender, body: text })).body, text).toMatchObject({ stored: true, kind: 'raw' });
      }
      expect(count('sms_messages')).toBe(raws.length);
      expect(count('observations')).toBe(0);
      expect(count('transactions')).toBe(0);
    });

    it('sends an alert for an unknown card to review instead of creating a transaction', async () => {
      const result = await post({ sender: 'OCBC', body: 'Card ending 9999 was charged SGD 20.00 at COFFEE SHOP on 11/12/26 16:52.' });
      expect(result.body).toMatchObject({ stored: true, kind: 'alert' });
      expect(count('transactions')).toBe(0);
      expect(db.prepare('SELECT reason, detail FROM review_queue').get()).toEqual({ reason: 'unmatched_account', detail: 'card-9999' });
    });

    it('still stores the message when the pipeline throws', async () => {
      const failing = new SmsIngestService(db, async () => { throw new Error('pipeline down'); }, () => clock);
      failing.upsertFeed(FEED, 'mem-alex', SECRET);
      const result = await failing.ingest(AUTH, body({ sender: 'OCBC', body: CARD_ALERT }));
      expect(result.body).toMatchObject({ stored: true, kind: 'alert' });
      expect(count('sms_messages')).toBe(1);
    });

    function insertEmailAlert(id: string, at: number, merchant: string, amountCents = -12550): Promise<unknown> {
      db.prepare('INSERT INTO raw_documents (hash, filename, mime_type, uploaded_at, size_bytes) VALUES (?, ?, ?, ?, ?)')
        .run(`hash-${id}`, `email_${id}`, 'message/rfc822', at, 100);
      db.prepare(`
        INSERT INTO observations (id, document_hash, account_hint, amount_cents, currency, timestamp, merchant_text, kind, adapter_name, created_at)
        VALUES (?, ?, 'card-2345', ?, 'SGD', ?, ?, 'purchase', 'ocbc-alert', ?)
      `).run(`obs-${id}`, `hash-${id}`, amountCents, at, merchant, at);
      return pipeline.processDocument(`hash-${id}`, { skipLlmFallback: true });
    }

    it('merges an SMS alert into the transaction an email alert already made', async () => {
      await insertEmailAlert('email-1', Date.UTC(2026, 11, 11, 8, 51, 0), 'FAIRPRICE FINEST');
      expect(count('transactions')).toBe(1);
      await post({ sender: 'OCBC', body: CARD_ALERT });
      expect(count('transactions')).toBe(1);
      const tx = db.prepare('SELECT state, merchant_text, observation_ids FROM transactions').get() as { state: string; merchant_text: string; observation_ids: string };
      expect(tx.state).toBe('pending');
      expect(tx.merchant_text).toBe('FAIRPRICE FINEST');
      expect(JSON.parse(tx.observation_ids)).toHaveLength(2);
    });

    it('merges an email alert into the transaction an SMS alert already made', async () => {
      await post({ sender: 'OCBC', body: CARD_ALERT });
      await insertEmailAlert('email-2', Date.UTC(2026, 11, 11, 8, 58, 0), 'FAIRPRICE FINEST');
      expect(count('transactions')).toBe(1);
      const tx = db.prepare('SELECT observation_ids FROM transactions').get() as { observation_ids: string };
      expect(JSON.parse(tx.observation_ids)).toHaveLength(2);
    });

    it('keeps an email alert and an SMS alert apart when they are not minutes apart or differ in amount', async () => {
      await insertEmailAlert('email-3', Date.UTC(2026, 11, 11, 7, 0, 0), 'GROCERY STORE ORCHARD');
      await insertEmailAlert('email-4', Date.UTC(2026, 11, 11, 8, 52, 0), 'GROCERY STORE ORCHARD', -9900);
      await post({ sender: 'OCBC', body: CARD_ALERT });
      expect(count('transactions')).toBe(3);
    });

    it('treats two SMS alerts minutes apart as two charges', async () => {
      await post({ sender: 'OCBC', body: CARD_ALERT });
      clock += 5 * 60_000;
      await post({ sender: 'OCBC', body: CARD_ALERT.replace('16:52', '16:57') });
      expect(count('transactions')).toBe(2);
    });
  });

  describe('alertTimestamp', () => {
    const received = Date.UTC(2026, 11, 11, 8, 52, 30);
    it('prefers a parsed time near the receive time', () => {
      const parsed = Date.UTC(2026, 11, 11, 8, 50, 0);
      expect(alertTimestamp(parsed, received)).toBe(parsed);
    });
    it('falls back when nothing parsed or the parsed date is far off', () => {
      expect(alertTimestamp(null, received)).toBe(received);
      expect(alertTimestamp(Date.UTC(2016, 11, 11, 8, 52, 0), received)).toBe(received);
    });
    it('uses the receive time for a date with no clock time', () => {
      const midnightSgt = Date.UTC(2026, 11, 10, 16, 0, 0);
      expect(alertTimestamp(midnightSgt, received)).toBe(received);
      // Two days after that date the text is describing an older charge: keep the date.
      expect(alertTimestamp(midnightSgt, received + 2 * 24 * 60 * 60_000)).toBe(midnightSgt);
    });
  });

  describe('feeds from the environment', () => {
    it('provisions feeds from SMS_FEEDS and skips weak or malformed entries', async () => {
      const fresh = new SmsIngestService(db, async () => undefined, () => clock);
      fresh.bootstrapFromEnv({
        SMS_FEEDS: [
          'sam-phone:Alex:test-only-second-feed-secret',
          'short:Alex:too-short',
          'Bad Id:Alex:test-only-second-feed-secret',
          'ghost:Nobody:test-only-second-feed-secret',
          'dotted:Alex:test-only.second.feed.secret',
          'incomplete:Alex',
        ].join(','),
      });
      const ids = (db.prepare('SELECT id FROM sms_feeds ORDER BY id').all() as Array<{ id: string }>).map((row) => row.id);
      expect(ids).toEqual([FEED, 'sam-phone']);
      const ok = await fresh.ingest(
        { authorization: 'Bearer sms.sam-phone.test-only-second-feed-secret' },
        body({ sender: 'Alex', body: 'hello' }),
      );
      expect(ok.status).toBe(200);
      const stored = db.prepare('SELECT secret_hash, secret_salt FROM sms_feeds WHERE id = ?').get('sam-phone') as { secret_hash: string; secret_salt: string };
      expect(stored.secret_hash).not.toContain('test-only');
    });

    it('refuses a feed that is no longer listed after a restart', async () => {
      const restarted = new SmsIngestService(db, async () => undefined, () => clock);
      restarted.bootstrapFromEnv({ SMS_FEEDS: '' });
      expect((await restarted.ingest(AUTH, body({ sender: 'Alex', body: 'hello' }))).status).toBe(401);
    });
  });

  describe('retention and scope', () => {
    it('purges raw texts older than 90 days and keeps the alert observation', async () => {
      await post({ sender: 'OCBC', body: CARD_ALERT });
      await post({ sender: 'Alex', body: 'hello' });
      expect(purgeOldSmsMessages(db, NOW + SMS_MESSAGE_TTL_MS - 1000)).toBe(0);
      expect(purgeOldSmsMessages(db, NOW + SMS_MESSAGE_TTL_MS + 60_000)).toBe(2);
      expect(count('sms_messages')).toBe(0);
      expect(count('observations')).toBe(1);
      expect(count('transactions')).toBe(1);
    });

    it('reports status per household without message text', async () => {
      await post({ sender: 'Alex', body: 'a private note' });
      const status = service.status('hh-1');
      expect(status).toEqual({
        enabled: true,
        feeds: [{ id: FEED, memberId: 'mem-alex', lastReceivedAt: NOW, received: 1, duplicates: 0, otpDropped: 0, stored: 1, alerts: 0 }],
      });
      expect(JSON.stringify(status)).not.toContain('private');
      expect(service.status('hh-2').feeds).toEqual([]);
    });
  });
});
