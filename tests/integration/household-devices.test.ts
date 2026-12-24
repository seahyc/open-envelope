import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/server/db/migrations.js';
import { registerAgentReadRoutes } from '../../src/server/routes/agent.js';
import { registerConnectionRoutes } from '../../src/server/routes/connections.js';
import { registerLocationIngestRoute } from '../../src/server/routes/location.js';
import { registerPhoneRoutes } from '../../src/server/routes/phone.js';
import { AgentReadService } from '../../src/server/services/agent/agent-read-service.js';
import { FitnessService } from '../../src/server/services/agent/fitness-service.js';
import { CalendarPollService } from '../../src/server/services/context/calendar-poll.js';
import { ConnectionsService } from '../../src/server/services/context/connections-service.js';
import { LocationIngestService } from '../../src/server/services/context/location-ingest.js';
import { TriangulateService } from '../../src/server/services/context/triangulate.js';
import { HouseholdService } from '../../src/server/services/household-service.js';
import { screens } from '../../src/server/services/personal/screens.js';
import { PhoneService } from '../../src/server/services/phone/phone-service.js';

const START = Date.UTC(2026, 11, 11, 2, 0, 0);
const token = `oer.house-sam.${'s'.repeat(40)}`;
type Creds = { deviceId: string; secret: string };
const basic = (c: Creds) => ({
  Authorization: `Basic ${Buffer.from(`${c.deviceId}:${c.secret}`).toString('base64')}`,
  'Content-Type': 'application/json',
});

describe('a second household member on their own phone', () => {
  let db: Database.Database;
  let app: Hono<{ Variables: { authUser: string; householdId: string } }>;
  let now: number;
  const previous = { phone: process.env.CONTEXT_PHONE, location: process.env.CONTEXT_LOCATION };

  const call = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
    app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const web = (who: string) => ({ 'x-test-user': who, 'Content-Type': 'application/json' });
  const add = async (who: string, label = 'phone') =>
    (await (await call('POST', '/api/connections/devices', web(who), { label })).json()) as Creds;
  const point = (c: Creds) => call('POST', '/api/ingest/location', basic(c),
    { _type: 'location', lat: 1.3, lon: 103.8, tst: Math.floor(now / 1000), acc: 20, vis: 'arr' });
  const sharing = async (c: Creds) => (await (await call('GET', '/api/ingest/phone/sharing', basic(c))).json()) as any;

  beforeEach(() => {
    process.env.CONTEXT_PHONE = '1';
    process.env.CONTEXT_LOCATION = '1';
    now = START;
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    const member = db.prepare('INSERT INTO household_members (id, name, role, created_at) VALUES (?, ?, ?, ?)');
    member.run('mem-a', 'Alex', 'owner', START);
    member.run('mem-s', 'Sam', 'partner', START + 1);
    const location = new LocationIngestService(db, { reverse: async () => 'Somewhere' }, () => now);
    const connections = new ConnectionsService(db, new CalendarPollService(db), location, () => now);
    const agentRead = new AgentReadService(db, () => now, { lat: 1.3, lng: 103.8 });
    agentRead.bootstrapFromEnv({
      AGENT_READ_TOKENS: `house-sam:sam:presence+location+events+fitness:${createHash('sha256').update(token).digest('hex')}`,
    });
    const phone = new PhoneService(db, null, () => now);
    phone.readers = (id) => agentRead.consumersFor(id);
    app = new Hono();
    app.use('*', async (c, next) => {
      c.set('authUser', c.req.header('x-test-user') ?? 'nobody@example.com');
      await next();
    });
    registerConnectionRoutes(app, { db, connections, authMode: 'header' });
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

  it('gives each phone its own credential and revokes one at a time', async () => {
    const first = await add('Sam', 'old phone');
    const second = await add('Sam', 'new phone');
    expect(first.deviceId).not.toBe(second.deviceId);
    expect((await point(first)).status).toBe(200);
    // Sign in once so the phone routes have the old credential cached.
    expect((await sharing(first)).devices).toHaveLength(2);

    expect((await call('POST', `/api/connections/devices/${first.deviceId}/revoke`, web('Sam'))).status).toBe(200);
    expect((await point(first)).status).toBe(401);
    expect((await call('GET', '/api/ingest/phone/sharing', basic(first))).status).toBe(401);
    expect((await point(second)).status).toBe(200);
    expect((await sharing(second)).devices).toEqual([
      { id: second.deviceId, label: 'new phone', createdAt: START, current: true },
    ]);
    // The points the revoked phone sent are still there.
    expect(db.prepare('SELECT COUNT(*) AS n FROM location_points WHERE device_id = ?').get(first.deviceId))
      .toEqual({ n: 1 });
  });

  it('lets the owner revoke but not add for someone else, and a partner touch only their own', async () => {
    const owner = await add('Alex');
    const partner = await add('Sam');
    expect(owner.deviceId.startsWith('alex-')).toBe(true);
    expect((await call('POST', `/api/connections/devices/${owner.deviceId}/revoke`, web('Sam'))).status).toBe(404);
    expect((await call('POST', `/api/connections/devices/${partner.deviceId}/revoke`, web('Alex'))).status).toBe(200);
    expect((await call('POST', '/api/connections/devices', web('nobody@example.com'), {})).status).toBe(404);
  });

  it('shares nothing until the person turns it on, and only their phone can', async () => {
    const owner = await add('Alex');
    const partner = await add('Sam');
    await point(partner);
    const read = () => call('GET', '/api/agent/location', { Authorization: `Bearer ${token}` });
    expect((await read()).status).toBe(403);
    const before = await sharing(partner);
    expect(before.consumers.map((c: any) => [c.name, c.location, c.health])).toEqual([
      ['house-sam', 'off', 'off'], ['household', 'off', null],
    ]);
    // The owner's phone changes only the owner's switches.
    await call('PUT', '/api/ingest/phone/sharing', basic(owner), { consumer: 'house-sam', kind: 'location', level: 'precise' });
    expect((await read()).status).toBe(403);

    now += 60_000;
    await call('PUT', '/api/ingest/phone/sharing', basic(partner), { consumer: 'house-sam', kind: 'location', level: 'precise' });
    await point(partner);
    expect((await read()).status).toBe(200);
    await call('PUT', '/api/ingest/phone/sharing', basic(partner), { paused: true });
    expect((await read()).status).toBe(403);
    await call('PUT', '/api/ingest/phone/sharing', basic(owner), { paused: false });
    expect((await sharing(partner)).paused).toBe(true);
  });

  it('keeps money off the second person\'s screens', async () => {
    const partner = await add('Sam');
    const owner = await add('Alex');
    const get = async (c: Creds) =>
      (await (await call('GET', '/api/ingest/phone/screens?platform=android&version=1.0.0', basic(c))).json()) as any;
    const theirs = await get(partner);
    expect(theirs).toMatchObject({ schema: 1, updateRequired: false, features: { money: false, household: true } });
    expect(theirs.screens[0].cards.map((card: any) => card.id)).toEqual(['training', 'where', 'body', 'food', 'home']);
    expect((await get(owner)).screens[0].cards.map((card: any) => card.id))
      .toEqual(['training', 'where', 'body', 'food', 'money', 'home']);
    expect((await call('GET', '/api/ingest/phone/screens', { Authorization: 'Basic bm86bm8=' })).status).toBe(401);
  });

  it('asks an app older than the minimum to update, per platform', () => {
    const who = { owner: false, household: true, location: true, questions: false };
    const env = { PHONE_MIN_APP_VERSION_ANDROID: '1.2.0' };
    const needs = (platform: string, version?: string) => screens(who, { platform, version }, env).updateRequired;
    expect(needs('android', '1.1.9 (42)')).toBe(true);
    expect(needs('android', '1.2.0')).toBe(false);
    expect(needs('android', '1.10')).toBe(false);
    expect(needs('android')).toBe(false);
    expect(needs('ios', '0.2.0')).toBe(false);
  });

  it('leaves the second person out of the owner\'s export and spending context', async () => {
    const partner = await add('Sam');
    const owner = await add('Alex');
    await point(partner);
    await point(owner);
    db.prepare(`INSERT INTO personal_observations
      (id, household_id, member_id, kind, value, observed_at, received_at, source, original, key)
      VALUES ('o1', 'hh-1', 'mem-s', 'steps', 5, ?, ?, 'healthkit', '{}', 'k1')`).run(START, START);
    db.prepare("UPDATE household_members SET household_id = 'hh-1'").run();
    db.prepare("UPDATE location_points SET household_id = 'hh-1'").run();
    db.prepare("UPDATE location_devices SET household_id = 'hh-1'").run();
    const tables = new HouseholdService(db).exportSnapshot().tables as Record<string, any[]>;
    expect(tables.location_points!.map((row) => row.member_id)).toEqual(['mem-a']);
    expect(tables.location_devices!.map((row) => row.member_id)).toEqual(['mem-a']);
    expect(tables.personal_observations).toEqual([]);

    const visit = db.prepare(`INSERT INTO place_visits
      (id, household_id, member_id, lat, lng, arrived_at, left_at, place_name, created_at)
      VALUES (?, 'hh-1', ?, 1.3, 103.8, ?, ?, ?, 0)`);
    visit.run('v-sam', 'mem-s', START, START + 600_000, 'Bakery');
    // The links point at a card transaction this test does not need.
    db.pragma('foreign_keys = OFF');
    const match = () => (new TriangulateService(db, () => now) as any)
      .matchPlaces({ id: 'tx-1', merchant_text: 'Bakery', timestamp: START });
    expect(match()).toBe(0);
    now += 60_000;
    await call('PUT', '/api/ingest/phone/sharing', basic(partner), { consumer: 'household', kind: 'location', level: 'precise' });
    // Sharing starts now: the earlier visit stays theirs.
    expect(match()).toBe(0);
    visit.run('v-later', 'mem-s', now, now + 600_000, 'Bakery');
    expect(match()).toBe(1);
  });
});
