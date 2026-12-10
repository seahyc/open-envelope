import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { runMigrations } from '../../src/server/db/migrations.js';
import { registerSmsRoutes } from '../../src/server/routes/sms.js';
import { SMS_MAX_BYTES, SmsIngestService } from '../../src/server/services/context/sms-ingest.js';

const TOKEN = 'sms.alex-iphone.test-only-sms-feed-secret';

describe('POST /api/ingest/sms', () => {
  let db: Database.Database;
  let app: Hono<{ Variables: { authUser: string; householdId: string } }>;
  const previousFlag = process.env.CONTEXT_SMS;

  const post = (payload: unknown, headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` }) =>
    app.request('/api/ingest/sms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    });

  beforeEach(() => {
    process.env.CONTEXT_SMS = '1';
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    db.prepare(
      "INSERT INTO household_members (id, name, email, created_at) VALUES ('mem-alex', 'Alex', 'alex@example.com', ?)",
    ).run(Date.now());
    const sms = new SmsIngestService(db);
    sms.upsertFeed('alex-iphone', 'mem-alex', 'test-only-sms-feed-secret');
    app = new Hono();
    registerSmsRoutes(app, { sms });
  });

  afterEach(() => {
    if (previousFlag === undefined) delete process.env.CONTEXT_SMS;
    else process.env.CONTEXT_SMS = previousFlag;
    db.close();
  });

  it('stores a message and answers with JSON', async () => {
    const response = await post({ sender: 'Alex', body: 'Dinner at 7?' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ stored: true, kind: 'raw' });
    expect(db.prepare('SELECT sender, body FROM sms_messages').get()).toEqual({ sender: 'Alex', body: 'Dinner at 7?' });
  });

  it('answers a duplicate and a dropped one-time code with 200 so a Shortcut never errors', async () => {
    await post({ sender: 'Alex', body: 'Dinner at 7?' });
    const again = await post({ sender: 'Alex', body: 'Dinner at 7?' });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ stored: false, duplicate: true });
    const otp = await post({ sender: 'Example', body: 'Your OTP is 482913' });
    expect(otp.status).toBe(200);
    expect(await otp.json()).toEqual({ stored: false, dropped: 'otp' });
  });

  it('returns an empty 401 for a missing or wrong token', async () => {
    for (const headers of [{}, { Authorization: 'Bearer sms.alex-iphone.wrong-secret-wrong-secret' }] as Array<Record<string, string>>) {
      const response = await post({ sender: 'Alex', body: 'hello' }, headers);
      expect(response.status).toBe(401);
      expect(await response.text()).toBe('');
    }
    expect((db.prepare('SELECT COUNT(*) AS n FROM sms_messages').get() as { n: number }).n).toBe(0);
  });

  it('returns an empty 404 while the flag is off', async () => {
    process.env.CONTEXT_SMS = '0';
    const response = await post({ sender: 'Alex', body: 'hello' });
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('');
  });

  it('refuses an oversize request with 413 and bad JSON with 400', async () => {
    const big = await post({ sender: 'Alex', body: 'x'.repeat(SMS_MAX_BYTES) });
    expect(big.status).toBe(413);
    const declared = await post('{}', { Authorization: `Bearer ${TOKEN}`, 'Content-Length': String(SMS_MAX_BYTES + 1) });
    expect(declared.status).toBe(413);
    expect((await post('{not json')).status).toBe(400);
  });

  it('shows feed counts on GET /api/connections/sms', async () => {
    await post({ sender: 'Alex', body: 'Dinner at 7?' });
    await post({ sender: 'Example', body: 'Your OTP is 482913' });
    const response = await app.request('/api/connections/sms');
    expect(response.status).toBe(200);
    const status = await response.json() as { enabled: boolean; feeds: Array<Record<string, unknown>> };
    expect(status.enabled).toBe(true);
    expect(status.feeds).toMatchObject([{ id: 'alex-iphone', received: 2, stored: 1, otpDropped: 1, alerts: 0 }]);
  });
});
