import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/server/db/migrations.js';
import { registerAgentReadRoutes } from '../../src/server/routes/agent.js';
import { registerLocationIngestRoute } from '../../src/server/routes/location.js';
import { registerPhoneRoutes } from '../../src/server/routes/phone.js';
import { AgentReadService } from '../../src/server/services/agent/agent-read-service.js';
import { FitnessService } from '../../src/server/services/agent/fitness-service.js';
import { LocationIngestService } from '../../src/server/services/context/location-ingest.js';
import { PhoneService } from '../../src/server/services/phone/phone-service.js';

const SECRET = 'device-secret-for-tests-1';
const START = Date.UTC(2026, 11, 11, 2, 0, 0);
const MIN = 60_000;
const basic = (device: string) => ({
  Authorization: `Basic ${Buffer.from(`${device}:${SECRET}`).toString('base64')}`,
  'Content-Type': 'application/json',
});
const token = (name: string) => `oer.${name}.${'s'.repeat(40)}`;
const bearer = (name: string) => ({ Authorization: `Bearer ${token(name)}` });
const entry = (name: string, member: string, scopes = 'presence+location+events+fitness') =>
  `${name}:${member}:${scopes}:${createHash('sha256').update(token(name)).digest('hex')}`;

describe('sharing a person\'s data', () => {
  let db: Database.Database;
  let app: Hono<{ Variables: { authUser: string; householdId: string } }>;
  let now: number;
  const previous = { phone: process.env.CONTEXT_PHONE, location: process.env.CONTEXT_LOCATION };

  const call = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
    app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = async (path: string, headers: Record<string, string>) =>
    (await call('GET', path, headers)).json() as Promise<any>;
  const point = (device: string, at = now) => call('POST', '/api/ingest/location', basic(device),
    { _type: 'location', lat: 1.3, lon: 103.8, tst: Math.floor(at / 1000), acc: 20, vis: 'arr' });
  const set = (device: string, body: unknown) => call('PUT', '/api/ingest/phone/sharing', basic(device), body);

  beforeEach(() => {
    process.env.CONTEXT_PHONE = '1';
    process.env.CONTEXT_LOCATION = '1';
    now = START;
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    const add = db.prepare('INSERT INTO household_members (id, name, role, created_at) VALUES (?, ?, ?, ?)');
    add.run('mem-a', 'Alex', 'owner', START);
    add.run('mem-s', 'Sam', 'partner', START);
    const location = new LocationIngestService(db, { reverse: async () => 'Somewhere' }, () => now);
    location.upsertDevice('a-phone', 'mem-a', SECRET);
    location.upsertDevice('s-phone', 'mem-s', SECRET);
    const agentRead = new AgentReadService(db, () => now, { lat: 1.3, lng: 103.8 });
    agentRead.bootstrapFromEnv({ AGENT_READ_TOKENS: `${entry('house', 'alex')},${entry('coach', 'alex', 'fitness-write')},${entry('house-sam', 'sam')}` });
    const phone = new PhoneService(db, null, () => now);
    phone.readers = (member) => agentRead.consumersFor(member);
    phone.homeFor = (member) => agentRead.homeFor(member);
    phone.money = () => ({ month: '2026-11', spentCents: 100, inCents: 200, currency: 'SGD', runwayMonths: 5, asOf: START });
    app = new Hono();
    registerLocationIngestRoute(app, { locationIngest: location, triangulate: { forRecentTransactions: () => 0 } });
    registerPhoneRoutes(app, { phone });
    registerAgentReadRoutes(app, { agentRead, fitness: new FitnessService(db, () => now) });
  });

  afterEach(() => {
    for (const [key, value] of [['CONTEXT_PHONE', previous.phone], ['CONTEXT_LOCATION', previous.location]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    db.close();
  });

  it('is on for the owner and off for everyone else', async () => {
    await point('a-phone');
    await point('s-phone');
    expect((await call('GET', '/api/agent/location', bearer('house'))).status).toBe(200);
    expect((await call('GET', '/api/agent/location', bearer('house-sam'))).status).toBe(403);
    expect(await json('/api/agent/presence', bearer('house-sam'))).toMatchObject({ state: 'unknown', reason: 'not shared', lastSeenAt: null });
    expect((await json('/api/agent/events', bearer('house-sam'))).events).toEqual([]);
    expect((await call('GET', '/api/agent/fitness/summary', bearer('house-sam'))).status).toBe(403);
    const state = await json('/api/ingest/phone/sharing', basic('s-phone'));
    expect(state).toMatchObject({ member: 'Sam', paused: false, consumers: [{ name: 'house-sam', location: 'off', health: 'off' }, { name: 'household', location: 'off', health: null }] });
  });

  it('gives coarse readers home or away and nothing with coordinates', async () => {
    await set('s-phone', { consumer: 'house-sam', kind: 'location', level: 'coarse' });
    now += MIN;
    await point('s-phone');
    expect(await json('/api/agent/presence', bearer('house-sam'))).toMatchObject({ state: 'home', motion: null });
    expect((await call('GET', '/api/agent/location', bearer('house-sam'))).status).toBe(403);
    expect((await json('/api/agent/events', bearer('house-sam'))).events).toEqual([]);
  });

  it('never serves what was recorded before the grant or during a pause', async () => {
    await point('s-phone', now - MIN);
    await set('s-phone', { consumer: 'house-sam', kind: 'location', level: 'precise' });
    expect((await json('/api/agent/location', bearer('house-sam'))).location).toBeNull();
    now += 20 * MIN;
    await point('s-phone');
    const first = await json('/api/agent/events', bearer('house-sam'));
    expect(first.events).toHaveLength(1);

    now += MIN;
    await set('s-phone', { paused: true });
    now += 20 * MIN;
    await point('s-phone');
    expect(await json('/api/agent/presence', bearer('house-sam'))).toMatchObject({ state: 'unknown', reason: 'paused' });
    expect((await call('GET', '/api/agent/location', bearer('house-sam'))).status).toBe(403);
    now += MIN;
    await call('PUT', '/api/ingest/phone/sharing', basic('s-phone'), { paused: false });
    const after = await json(`/api/agent/events?after=${first.next}`, bearer('house-sam'));
    expect(after.events).toEqual([]);
    expect((await json('/api/agent/events', bearer('house-sam'))).events).toHaveLength(1);
  });

  it('cannot be changed by anyone but the person, and rejects unknown levels', async () => {
    expect((await call('PUT', '/api/ingest/phone/sharing', bearer('house-sam'), { paused: false })).status).toBe(401);
    expect((await set('s-phone', { consumer: 'house-sam', kind: 'health', level: 'precise' })).status).toBe(400);
  });

  it('stores health samples once and projects workouts and weight', async () => {
    const samples = [
      { key: 'w1', kind: 'workout', source: 'healthkit', device: 'Apple Watch', start: now - 30 * MIN, end: now, meta: { activity: 'running', energyKcal: 200 } },
      { key: 'm1', kind: 'body_mass', source: 'healthkit', value: 70.5, unit: 'kg', start: now },
      { key: 'h1', kind: 'heart_rate', source: 'healthkit', value: 61, unit: 'bpm', start: now },
      { key: 'bad', kind: 'Heart Rate', source: 'healthkit', start: now },
    ];
    const post = async () => (await call('POST', '/api/ingest/phone/health', basic('a-phone'), { samples })).json() as Promise<any>;
    expect(await post()).toEqual({ accepted: 3, duplicates: 0, rejected: 1 });
    expect(await post()).toEqual({ accepted: 0, duplicates: 3, rejected: 1 });
    expect((await json('/api/agent/observations?kind=heart_rate', bearer('house'))).observations).toHaveLength(1);
    expect((await json('/api/agent/fitness/workouts', bearer('house'))).workouts).toHaveLength(1);
    expect((await json('/api/agent/fitness/body', bearer('house'))).metrics).toHaveLength(1);
    expect((await call('GET', '/api/agent/observations', bearer('coach'))).status).toBe(200);
  });

  it('says unknown, not home or away, once the point is too old', async () => {
    const arrived = now;
    await point('a-phone', arrived);
    const state = async () => (await json('/api/agent/presence', bearer('house'))).state;
    // Arrived and not left: the position holds through a night, then stops.
    now = arrived + 11 * 60 * MIN;
    expect(await state()).toBe('home');
    now = arrived + 13 * 60 * MIN;
    expect(await json('/api/agent/presence', bearer('house'))).toMatchObject({ state: 'unknown', reason: 'no location for 13 hours', lastSeenAt: arrived });
    expect((await json('/api/agent/location', bearer('house'))).location.fresh).toBe(false);
    // A point that is not a stay goes stale after two hours.
    await call('POST', '/api/ingest/location', basic('a-phone'), { _type: 'location', lat: 1.35, lon: 103.9, tst: Math.floor(now / 1000), acc: 20 });
    now += 119 * MIN;
    expect(await state()).toBe('away');
    now += 2 * MIN;
    expect(await state()).toBe('unknown');
  });

  it('keeps a stay while the app is still heard from, for three days at most', async () => {
    const arrived = now;
    await point('a-phone', arrived);
    const state = async () => (await json('/api/agent/presence', bearer('house'))).state;
    const heard = (at: number) => db.prepare(`
      INSERT INTO phone_devices (device_id, household_id, member_id, registered_at, last_seen_at)
      SELECT 'app', household_id, member_id, ?, ? FROM location_points LIMIT 1
      ON CONFLICT(device_id) DO UPDATE SET last_seen_at = excluded.last_seen_at
    `).run(at, at);
    now = arrived + 30 * 60 * MIN;
    expect(await state()).toBe('unknown');
    heard(now - 11 * 60 * MIN);
    expect(await state()).toBe('home');
    heard(now - 13 * 60 * MIN);
    expect(await state()).toBe('unknown');
    now = arrived + 73 * 60 * MIN;
    heard(now);
    expect(await state()).toBe('unknown');
    // Left: hearing from the app says nothing about where it went.
    await call('POST', '/api/ingest/location', basic('a-phone'), { _type: 'location', lat: 1.3, lon: 103.8, tst: Math.floor(now / 1000), acc: 20, vis: 'dep' });
    now += 3 * 60 * MIN;
    heard(now);
    expect(await state()).toBe('unknown');
  });

  it('shows each person their own day, and each other only as far as shared', async () => {
    await point('a-phone');
    await point('s-phone');
    await call('POST', '/api/ingest/phone/health', basic('a-phone'), { samples: [
      { key: 's1', kind: 'steps', source: 'healthkit', value: 1200, unit: 'count', start: now },
      { key: 'n1', kind: 'sleep_core', source: 'healthkit', start: now - 8 * 60 * MIN, end: now - 60 * MIN },
      { key: 'n2', kind: 'sleep_asleep', source: 'ring', start: now - 8 * 60 * MIN, end: now - 60 * MIN },
    ] });
    const mine = await json('/api/ingest/phone/today', basic('a-phone'));
    expect(mine).toMatchObject({ member: 'Alex', where: { state: 'home' }, body: { steps: 1200, sleepMinutes: 420 }, food: null, money: { spentCents: 100 } });
    expect(mine.home).toEqual([{ name: 'Sam', state: 'not_shared', placeName: null, asOf: null }]);
    const theirs = await json('/api/ingest/phone/today', basic('s-phone'));
    expect(theirs.money).toBeNull();
    expect(theirs.body.steps).toBeNull();
    expect(theirs.home).toMatchObject([{ name: 'Alex', state: 'home' }]);
    now += MIN;
    await set('s-phone', { consumer: 'household', kind: 'location', level: 'coarse' });
    now += MIN;
    await point('s-phone');
    expect((await json('/api/ingest/phone/today', basic('a-phone'))).home).toMatchObject([{ name: 'Sam', state: 'home', placeName: null }]);
  });

  it('offers the phone its own places to watch', async () => {
    const body = await json('/api/ingest/phone/zones', basic('a-phone'));
    expect(body.zones).toEqual([{ id: 'home', lat: 1.3, lng: 103.8, radiusM: 120 }]);
  });
});
