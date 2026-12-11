import { createECDH, createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/server/db/migrations.js';
import { registerLocationIngestRoute } from '../../src/server/routes/location.js';
import { registerPhoneRoutes } from '../../src/server/routes/phone.js';
import { LocationIngestService } from '../../src/server/services/context/location-ingest.js';
import type { ApnsRequest, ApnsResult } from '../../src/server/services/phone/apns.js';
import { PhoneService } from '../../src/server/services/phone/phone-service.js';
import { openOnDevice } from '../../src/server/services/phone/push-crypto.js';

const DEVICE_SECRET = 'device-secret-for-tests-1';
const AGENT_SECRET = 'mamba-secret-for-tests-0123456789';
const MAMBA = { Authorization: `Bearer agent.mamba.${AGENT_SECRET}`, 'Content-Type': 'application/json' };
const PHONE = {
  Authorization: `Basic ${Buffer.from(`yc-iphone:${DEVICE_SECRET}`).toString('base64')}`,
  'Content-Type': 'application/json',
};
// 11 Dec 2026, 10:00 SGT
const START = Date.UTC(2026, 11, 11, 2, 0, 0);
const TOKEN = 'a1'.repeat(32);
const DEVICE_PRIVATE = createHash('sha256').update('phone-routes-device').digest();
const devicePublic = () => {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(DEVICE_PRIVATE);
  return ecdh.getPublicKey().toString('base64');
};

describe('phone app and assistant routes', () => {
  let db: Database.Database;
  let app: Hono<{ Variables: { authUser: string; householdId: string } }>;
  let now: number;
  let pushes: ApnsRequest[];
  let pushReply: ApnsResult;
  let location: LocationIngestService;
  const previous = { phone: process.env.CONTEXT_PHONE, location: process.env.CONTEXT_LOCATION };

  const call = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
    app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const register = () => call('POST', '/api/ingest/phone/register', PHONE, {
    apnsToken: TOKEN, apnsEnv: 'production', bundleId: 'com.seahyingcong.companion', pushPublicKey: devicePublic(), appVersion: '0.1 (1)',
  });
  const ask = (body: Record<string, unknown> = {}) => call('POST', '/api/ingest/phone/agent/prompts', MAMBA, {
    title: 'Flight check',
    body: "You're at Changi T3. On SQ322 at 23:55?",
    options: [{ id: 'yes', label: 'Yes' }, { id: 'other', label: 'Other flight' }, { id: 'dropoff', label: 'Dropping someone off' }],
    allowText: true,
    place: { lat: 1.3554, lng: 103.9864, label: 'Changi T3' },
    ...body,
  });

  beforeEach(() => {
    process.env.CONTEXT_PHONE = '1';
    process.env.CONTEXT_LOCATION = '1';
    now = START;
    pushes = [];
    pushReply = { ok: true, status: 200 };
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    db.prepare("INSERT INTO household_members (id, name, email, created_at) VALUES ('mem-alex', 'Alex', 'alex@example.com', ?)").run(START);
    location = new LocationIngestService(db, { reverse: async () => 'Changi Airport T3' }, () => now);
    location.upsertDevice('yc-iphone', 'mem-alex', DEVICE_SECRET);
    const phone = new PhoneService(db, async (request) => { pushes.push(request); return pushReply; }, () => now, { dailyBudget: 2 });
    phone.bootstrapFromEnv({ PHONE_AGENTS: `mamba:alex:${AGENT_SECRET},chris:alex:${'c'.repeat(30)},bad:alex:short` });
    app = new Hono();
    registerLocationIngestRoute(app, { locationIngest: location, triangulate: { forRecentTransactions: () => 0 } });
    registerPhoneRoutes(app, { phone });
  });

  afterEach(() => {
    for (const [key, value] of [['CONTEXT_PHONE', previous.phone], ['CONTEXT_LOCATION', previous.location]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    db.close();
  });

  it('answers 404 everywhere while CONTEXT_PHONE is off', async () => {
    process.env.CONTEXT_PHONE = '0';
    expect((await register()).status).toBe(404);
    expect((await ask()).status).toBe(404);
  });

  it('refuses wrong phone and assistant credentials', async () => {
    const wrongPhone = { ...PHONE, Authorization: `Basic ${Buffer.from('yc-iphone:nope').toString('base64')}` };
    expect((await call('GET', '/api/ingest/phone/prompts', wrongPhone)).status).toBe(401);
    expect((await call('GET', '/api/ingest/phone/agent/context', { Authorization: 'Bearer agent.mamba.wrong-secret-wrong-secret' })).status).toBe(401);
    expect((await call('GET', '/api/ingest/phone/agent/context', { Authorization: `Bearer agent.bad.short` })).status).toBe(401);
    // The phone's Basic credentials are not an assistant token, and the other way round.
    expect((await call('GET', '/api/ingest/phone/agent/context', PHONE)).status).toBe(401);
    expect((await call('GET', '/api/ingest/phone/prompts', MAMBA)).status).toBe(401);
  });

  it('stops taking the old device secret once it is re-issued', async () => {
    expect((await call('GET', '/api/ingest/phone/prompts', PHONE)).status).toBe(200);
    location.upsertDevice('yc-iphone', 'mem-alex', 'a-brand-new-device-secret');
    expect((await call('GET', '/api/ingest/phone/prompts', PHONE)).status).toBe(401);
    const fresh = { ...PHONE, Authorization: `Basic ${Buffer.from('yc-iphone:a-brand-new-device-secret').toString('base64')}` };
    expect((await call('GET', '/api/ingest/phone/prompts', fresh)).status).toBe(200);
  });

  it('validates the registration', async () => {
    const bad = await call('POST', '/api/ingest/phone/register', PHONE, { apnsToken: 'xyz', apnsEnv: 'production', pushPublicKey: devicePublic() });
    expect(bad.status).toBe(400);
    const noKey = await call('POST', '/api/ingest/phone/register', PHONE, { apnsToken: TOKEN, apnsEnv: 'production' });
    expect(noKey.status).toBe(400);
    expect((await register()).status).toBe(200);
  });

  it('asks before registration fails with no_device', async () => {
    const response = await ask();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'no_device' });
  });

  it('runs a question from ask to answer, with only ciphertext in the push', async () => {
    await register();
    const asked = await ask();
    expect(asked.status).toBe(201);
    const { prompt } = await asked.json() as { prompt: { id: string; status: string; delivery: string } };
    expect(prompt).toMatchObject({ status: 'pending', delivery: 'sent' });

    expect(pushes).toHaveLength(1);
    const push = pushes[0]!;
    expect(push).toMatchObject({ token: TOKEN, env: 'production', topic: 'com.seahyingcong.companion', pushType: 'alert' });
    const wire = JSON.stringify(push.payload);
    expect(wire).not.toContain('SQ322');
    expect(wire).not.toContain('Changi');
    const oe = (push.payload as { oe: { id: string; epk: string; box: string } }).oe;
    expect(oe.id).toBe(prompt.id);
    const opened = JSON.parse(openOnDevice(oe, DEVICE_PRIVATE, prompt.id)) as Record<string, unknown>;
    expect(opened).toMatchObject({ agent: 'mamba', body: "You're at Changi T3. On SQ322 at 23:55?", allowText: true });

    const open = await (await call('GET', '/api/ingest/phone/prompts', PHONE)).json() as { prompts: Array<{ id: string }> };
    expect(open.prompts.map((p) => p.id)).toEqual([prompt.id]);

    now += 60_000;
    const answered = await call('POST', `/api/ingest/phone/prompts/${prompt.id}/answer`, PHONE, { kind: 'option', option: 'dropoff' });
    expect(answered.status).toBe(200);
    // A retry of the same answer is fine; a different one is refused.
    expect((await call('POST', `/api/ingest/phone/prompts/${prompt.id}/answer`, PHONE, { kind: 'option', option: 'dropoff' })).status).toBe(200);
    expect((await call('POST', `/api/ingest/phone/prompts/${prompt.id}/answer`, PHONE, { kind: 'option', option: 'yes' })).status).toBe(409);

    const read = await (await call('GET', `/api/ingest/phone/agent/prompts/${prompt.id}`, MAMBA)).json() as { prompt: Record<string, unknown> };
    expect(read.prompt).toMatchObject({ status: 'answered', answer: { kind: 'option', option: 'dropoff', optionLabel: 'Dropping someone off', at: now } });

    const changed = await (await call('GET', `/api/ingest/phone/agent/prompts?since=${START}`, MAMBA)).json() as { prompts: unknown[] };
    expect(changed.prompts).toHaveLength(1);
    // Another assistant cannot read Mamba's question.
    const chris = { Authorization: `Bearer agent.chris.${'c'.repeat(30)}` };
    expect((await call('GET', `/api/ingest/phone/agent/prompts/${prompt.id}`, chris)).status).toBe(404);
  });

  it('takes a typed answer only when the question allows one', async () => {
    await register();
    const withText = await (await ask()).json() as { prompt: { id: string } };
    const typed = await call('POST', `/api/ingest/phone/prompts/${withText.prompt.id}/answer`, PHONE, { kind: 'text', text: '  SQ638 to Tokyo  ' });
    expect(await typed.json()).toMatchObject({ prompt: { status: 'answered', answer: { kind: 'text', text: 'SQ638 to Tokyo' } } });

    const noText = await (await ask({ allowText: false, dedupeKey: 'b' })).json() as { prompt: { id: string } };
    expect((await call('POST', `/api/ingest/phone/prompts/${noText.prompt.id}/answer`, PHONE, { kind: 'text', text: 'hi' })).status).toBe(400);
    expect((await call('POST', `/api/ingest/phone/prompts/${noText.prompt.id}/answer`, PHONE, { kind: 'option', option: 'nope' })).status).toBe(400);
  });

  it('keeps to the daily budget, counting every question asked', async () => {
    await register();
    pushReply = { ok: false, status: 500, reason: 'InternalServerError' };
    const failed = await (await ask({ dedupeKey: 'f' })).json() as { prompt: { delivery: string } };
    expect(failed.prompt.delivery).toBe('failed:InternalServerError');
    pushReply = { ok: true, status: 200 };
    // The failed one still sits in the app's list, so it counts.
    expect((await ask({ dedupeKey: '1' })).status).toBe(201);
    const over = await ask({ dedupeKey: '2' });
    expect(over.status).toBe(429);
    expect(await over.json()).toMatchObject({ error: 'budget', sentToday: 2 });
    // Midnight in Singapore resets it.
    now = Date.UTC(2026, 11, 11, 16, 0, 1);
    expect((await ask({ dedupeKey: '4' })).status).toBe(201);
  });

  it('keeps to the budget when questions arrive at once', async () => {
    await register();
    const statuses = await Promise.all(['p1', 'p2', 'p3', 'p4', 'p5'].map(async (key) => (await ask({ dedupeKey: key })).status));
    expect(statuses.filter((status) => status === 201)).toHaveLength(2);
    expect(pushes).toHaveLength(2);
  });

  it('returns the existing question for a repeated dedupe key without pushing again', async () => {
    await register();
    const first = await (await ask({ dedupeKey: 'flight-sq322' })).json() as { prompt: { id: string } };
    const again = await ask({ dedupeKey: 'flight-sq322' });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ deduped: true, prompt: { id: first.prompt.id } });
    expect(pushes).toHaveLength(1);
  });

  it('never asks again near a place he marked', async () => {
    await register();
    const first = await (await ask({ dedupeKey: 'x' })).json() as { prompt: { id: string } };
    await call('POST', `/api/ingest/phone/prompts/${first.prompt.id}/answer`, PHONE, { kind: 'never_here' });
    const nearby = await ask({ dedupeKey: 'y', place: { lat: 1.3560, lng: 103.9866 } });
    expect(nearby.status).toBe(409);
    expect(await nearby.json()).toMatchObject({ error: 'quiet_place' });
    // A question with no place of its own uses where the phone is now.
    await call('POST', '/api/ingest/location', PHONE, { _type: 'location', lat: 1.3555, lon: 103.9865, tst: Math.floor(now / 1000) });
    expect((await ask({ dedupeKey: 'z', place: undefined })).status).toBe(409);
    // Naming somewhere else does not get a question through the quiet zone he is in.
    expect((await ask({ dedupeKey: 'far', place: { lat: 1.29, lng: 103.85 } })).status).toBe(409);
    now += 31 * 60_000;
    expect((await ask({ dedupeKey: 'far-later', place: { lat: 1.29, lng: 103.85 } })).status).toBe(201);
  });

  it('signs in before reading a body and caps one sent without a length', async () => {
    let pulled = 0;
    const endless = () => new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(4096).fill(0x20));
        if (pulled > 1000) controller.close();
      },
    });
    const post = (headers: Record<string, string>) => app.request('/api/ingest/phone/agent/prompts', {
      method: 'POST', headers, body: endless(), duplex: 'half',
    } as RequestInit);
    expect((await post({ Authorization: 'Bearer agent.mamba.wrong-secret-wrong-secret' })).status).toBe(401);
    expect(pulled).toBeLessThanOrEqual(1);
    pulled = 0;
    expect((await post(MAMBA)).status).toBe(413);
    expect(pulled).toBeLessThan(10);
  });

  it('records a dismissal and lets the assistant withdraw a question', async () => {
    await register();
    const a = await (await ask({ dedupeKey: 'a' })).json() as { prompt: { id: string } };
    const dismissed = await call('POST', `/api/ingest/phone/prompts/${a.prompt.id}/answer`, PHONE, { kind: 'dismissed' });
    expect(await dismissed.json()).toMatchObject({ prompt: { status: 'dismissed' } });
    const b = await (await ask({ dedupeKey: 'b' })).json() as { prompt: { id: string } };
    const cancelled = await call('DELETE', `/api/ingest/phone/agent/prompts/${b.prompt.id}`, MAMBA);
    expect(await cancelled.json()).toMatchObject({ prompt: { status: 'cancelled' } });
    const open = await (await call('GET', '/api/ingest/phone/prompts', PHONE)).json() as { prompts: unknown[] };
    expect(open.prompts).toEqual([]);
  });

  it('expires questions and still takes a late answer', async () => {
    await register();
    const q = await (await ask({ expiresInMinutes: 5 })).json() as { prompt: { id: string } };
    now += 6 * 60_000;
    const read = await (await call('GET', `/api/ingest/phone/agent/prompts/${q.prompt.id}`, MAMBA)).json() as { prompt: { status: string } };
    expect(read.prompt.status).toBe('expired');
    const late = await call('POST', `/api/ingest/phone/prompts/${q.prompt.id}/answer`, PHONE, { kind: 'option', option: 'yes' });
    expect(await late.json()).toMatchObject({ prompt: { status: 'answered' } });
  });

  it('forgets the push token when Apple says it is gone', async () => {
    await register();
    pushReply = { ok: false, status: 410, reason: 'Unregistered' };
    await ask();
    pushReply = { ok: true, status: 200 };
    expect((await ask({ dedupeKey: 'next' })).status).toBe(409);
  });

  it("gives the assistant the phone's last location, visit and budget", async () => {
    await register();
    const arrived = Math.floor(now / 1000);
    await call('POST', '/api/ingest/location', PHONE, {
      _type: 'location', lat: 1.3554, lon: 103.9864, tst: arrived, acc: 20, batt: 54, bs: 1, conn: 'm', t: 'v', vis: 'arr', motion: 'still',
    });
    now += 50 * 60_000;
    await call('POST', '/api/ingest/location', PHONE, {
      _type: 'location', lat: 1.3555, lon: 103.9865, tst: Math.floor(now / 1000), acc: 20, batt: 50, bs: 1, t: 'v', vis: 'dep', motion: 'walking',
    });
    const context = await (await call('GET', '/api/ingest/phone/agent/context', MAMBA)).json() as Record<string, any>;
    expect(context.location).toMatchObject({ lat: 1.3555, battery: 50, batteryState: 'unplugged', trigger: 'v', visit: 'dep', motion: 'walking', ageSeconds: 0 });
    // An arrival and a departure 50 minutes apart make one visit, with nothing in between.
    expect(context.lastVisit).toMatchObject({ placeName: 'Changi Airport T3', arrivedAt: arrived * 1000, leftAt: now });
    expect(context.phone).toMatchObject({ deviceId: 'yc-iphone', push: true, appVersion: '0.1 (1)' });
    expect(context.questions).toEqual({ sentToday: 0, dailyBudget: 2, remaining: 2 });
  });

  it('keeps a visit whole when the phone reports during the stay', async () => {
    await register();
    const arrived = now;
    const post = (extra: Record<string, unknown>) =>
      call('POST', '/api/ingest/location', PHONE, { _type: 'location', lat: 1.3554, lon: 103.9864, tst: Math.floor(now / 1000), ...extra });
    await post({ vis: 'arr' });
    now += 5 * 60_000;
    await post({ motion: 'still' });
    now += 3 * 60 * 60_000;
    await post({ vis: 'dep' });
    const context = await (await call('GET', '/api/ingest/phone/agent/context', MAMBA)).json() as Record<string, any>;
    expect(context.lastVisit).toMatchObject({ arrivedAt: arrived, leftAt: now });
  });

  it('rejects malformed questions', async () => {
    await register();
    for (const body of [
      { body: '' },
      { body: 'x'.repeat(401) },
      { options: [], allowText: false },
      { options: [{ id: 'A B', label: 'x' }] },
      { options: [1, 2, 3, 4].map((n) => ({ id: `o${n}`, label: 'x' })) },
      { options: [{ id: 'a', label: 'x' }, { id: 'a', label: 'y' }] },
      { place: { lat: 200, lng: 0 } },
      { expiresInMinutes: 1 },
      { priority: 'urgent' },
    ]) {
      expect((await ask(body)).status, JSON.stringify(body)).toBe(400);
    }
  });
});
