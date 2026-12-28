import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../src/server/db/migrations.js';
import { registerAgentReadRoutes } from '../../src/server/routes/agent.js';
import { AgentReadService } from '../../src/server/services/agent/agent-read-service.js';
import { FitnessService } from '../../src/server/services/agent/fitness-service.js';

const PD = `oer.pd-t3.${'p'.repeat(43)}`;
const OLD = `oer.old.${'o'.repeat(43)}`;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
// 11 Dec 2026, 23:30 UTC: already the 12th in Singapore.
const START = Date.UTC(2026, 11, 11, 23, 30, 0);
/** Planted in every field a narrow reader must not see. */
const MARK = 'zzsecretzz';

describe('narrow readers from a tokens file', () => {
  let db: Database.Database;
  let app: Hono<{ Variables: { authUser: string; householdId: string } }>;
  let dir: string;
  let file: string;
  let logged: string[];

  const get = (route: string, token = PD, method = 'GET') =>
    app.request(route, { method, headers: { Authorization: `Bearer ${token}` }, ...(method === 'GET' ? {} : { body: '{}' }) });
  /** As the operator's script does it: a new file renamed over the old one. */
  const replace = (content: string) => {
    fs.writeFileSync(`${file}.new`, content);
    fs.renameSync(`${file}.new`, file);
  };
  const entry = (scopes: string) => `# readers\npd-t3:alex:${scopes}:${sha(PD)}\n`;

  beforeEach(() => {
    logged = [];
    for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((line) => { logged.push(String(line)); });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readers-'));
    file = path.join(dir, 'readers');
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    db.prepare("INSERT OR IGNORE INTO households (id, name, created_at) VALUES ('hh-1', 'Home', ?)").run(START);
    db.prepare("INSERT INTO household_members (id, name, email, created_at, household_id) VALUES ('alex', 'Alex', 'a@example.com', ?, 'hh-1')").run(START);
    const service = new AgentReadService(db, () => START, { lat: 1.3, lng: 103.8 });
    replace(entry('training+budget+presence'));
    service.bootstrapFromEnv({ AGENT_READ_TOKENS: `old:alex:finance+fitness-write+location:${sha(OLD)}`, AGENT_READ_TOKENS_FILE: file });
    app = new Hono();
    registerAgentReadRoutes(app, { agentRead: service, fitness: new FitnessService(db, () => START) });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(dir, { recursive: true });
  });

  it('reads training by day, without gym, clock time, notes or source', async () => {
    const write = (route: string, body: unknown) => app.request(route, { method: 'POST', headers: { Authorization: `Bearer ${OLD}` }, body: JSON.stringify(body) });
    expect((await write('/api/agent/fitness/sets', { sets: [{ exercise: 'squat', weightKg: 100, reps: 5, performedOn: '2026-12-12', performedAt: START - 60_000, gym: MARK, notes: MARK, sourceRef: MARK }] })).status).toBe(200);
    expect((await write('/api/agent/fitness/workouts', { workouts: [{ activity: 'gym', startedAt: START - 3_600_000, endedAt: START, gym: MARK, sourceRef: MARK }] })).status).toBe(200);
    expect((await write('/api/agent/fitness/body', { metrics: [{ metric: 'bodyweight_kg', value: 80, unit: 'kg', measuredAt: START, sourceRef: MARK }] })).status).toBe(200);
    const read = async (route: string) => (await get(route)).json();
    const [sets, workouts, body] = [await read('/api/agent/fitness/sets'), await read('/api/agent/fitness/workouts'), await read('/api/agent/fitness/body')];
    expect(sets.sets).toEqual([{ performedOn: '2026-12-12', exercise: 'squat', weightKg: 100, reps: 5, rir: null, durationS: null, kind: 'working' }]);
    expect(workouts.workouts).toEqual([{ on: '2026-12-12', activity: 'gym', minutes: 60, energyKcal: null, distanceM: null, avgHr: null }]);
    expect(body.metrics).toEqual([{ metric: 'bodyweight_kg', value: 80, unit: 'kg', on: '2026-12-12' }]);
    // The planted value is really there for a reader with the full scope.
    expect(JSON.stringify(await (await get('/api/agent/fitness/sets', OLD)).json())).toContain(MARK);
  });

  it('reads the budget lines and totals only, and cannot propose', async () => {
    db.prepare(`INSERT INTO envelopes (id, name, owner, monthly_target_cents, budget, created_at)
      VALUES ('food', 'Food', 'alex', 60000, '{"kind":"everyday","categories":[],"since":"2026-12","position":0}', 0)`).run();
    const body = await (await get('/api/agent/budget')).json();
    expect(Object.keys(body).sort()).toEqual(['lines', 'month', 'safe', 'started', 'totals']);
    expect(body.lines).toMatchObject([{ name: 'Food', plannedCents: 60000 }]);
    expect((await get('/api/agent/budget/proposals', PD, 'POST')).status).toBe(403);
  });

  it('says home or away without motion', async () => {
    db.prepare("INSERT INTO location_devices (id, member_id, secret_salt, secret_hash, created_at) VALUES ('phone', 'alex', 's', 'h', 0)").run();
    db.prepare(`INSERT INTO location_points (id, household_id, member_id, device_id, lat, lng, accuracy_m, recorded_at, received_at, raw_json)
      VALUES ('p1', 'hh-1', 'alex', 'phone', 1.3, 103.8, 10, ?, ?, '{"motion":"driving"}')`).run(START, START);
    expect(await (await get('/api/agent/presence')).json()).toMatchObject({ state: 'home', motion: null });
    expect(await (await get('/api/agent/presence', OLD)).json()).toMatchObject({ state: 'home', motion: 'driving' });
  });

  it('refuses everything outside its scopes', async () => {
    for (const route of ['location', 'transactions', 'envelopes', 'cfo', 'events', 'observations', 'fitness/summary', 'fitness/coach', 'fitness/programs', 'fitness/exercises']) {
      expect((await get(`/api/agent/${route}`)).status, route).toBe(403);
    }
    for (const route of ['sets', 'workouts', 'body', 'plan/accept', 'session', 'programs/propose', 'programs/accept']) {
      expect((await get(`/api/agent/fitness/${route}`, PD, 'POST')).status, route).toBe(403);
    }
    replace(entry('training'));
    expect((await get('/api/agent/budget')).status).toBe(403);
    expect((await get('/api/agent/presence')).status).toBe(403);
    expect((await get('/api/agent/fitness/sets')).status).toBe(200);
  });

  it('refuses a removed key at its next request, and leaves other readers alone', async () => {
    expect((await get('/api/agent/whoami')).status).toBe(200);
    replace('# nobody\n');
    expect((await get('/api/agent/whoami')).status).toBe(401);
    expect((await get('/api/agent/whoami', OLD)).status).toBe(200);
    replace(entry('training'));
    expect((await get('/api/agent/whoami')).status).toBe(200);
    fs.rmSync(file);
    expect((await get('/api/agent/whoami')).status).toBe(401);
  });

  it('never lets the file change a reader set in the environment', async () => {
    replace(`old:alex:presence:${sha(PD.replace('pd-t3', 'old'))}\n`);
    expect((await get('/api/agent/whoami', PD.replace('pd-t3', 'old'))).status).toBe(401);
    expect((await get('/api/agent/transactions', OLD)).status).toBe(200);
  });

  it('logs who read what kind and how much, never the key, the query or the content', async () => {
    await app.request('/api/agent/fitness/sets', { method: 'POST', headers: { Authorization: `Bearer ${OLD}` }, body: JSON.stringify({ sets: [{ exercise: MARK, weightKg: 1, reps: 1, performedOn: '2026-12-11' }] }) });
    expect((await (await get(`/api/agent/fitness/sets?exercise=${MARK}`)).json()).sets).toHaveLength(1);
    await get(`/api/agent/location?hours=${MARK}`);
    await get('/api/agent/whoami', `${PD}x`);
    const all = logged.join('\n');
    expect(logged.map((line) => JSON.parse(line))).toContainEqual(expect.objectContaining({
      message: 'Reader', reader: 'pd-t3', method: 'GET', route: '/api/agent/fitness/sets', status: 200, rows: 1,
    }));
    expect(all).toContain('"route":"/api/agent/location","status":403');
    for (const secret of [MARK, 'p'.repeat(43), 'o'.repeat(43), sha(PD)]) expect(all).not.toContain(secret);
  });
});
