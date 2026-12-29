import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../src/server/db/migrations.js';
import { registerAgentReadRoutes } from '../../src/server/routes/agent.js';
import { AgentReadService } from '../../src/server/services/agent/agent-read-service.js';
import { FitnessService } from '../../src/server/services/agent/fitness-service.js';

const SCALE = `oer.scale.${'s'.repeat(43)}`;
const COACH = `oer.coach.${'c'.repeat(43)}`;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 30, 0, 0, 0);

describe('weighing in on the home scale', () => {
  let db: Database.Database;
  let app: Hono<{ Variables: { authUser: string; householdId: string } }>;
  let now: number;

  const call = (body: unknown, token = SCALE) =>
    app.request('/api/agent/fitness/weigh-in', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const answer = async (body: unknown) => (await call(body)).json();
  const kept = () => db.prepare("SELECT value FROM fitness_body_metrics WHERE member_id = 'alex' AND metric = 'weight' ORDER BY measured_at").pluck().all();

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    now = NOW;
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    db.prepare("INSERT OR IGNORE INTO households (id, name, created_at) VALUES ('hh-1', 'Home', ?)").run(NOW);
    db.prepare("INSERT INTO household_members (id, name, email, created_at, household_id) VALUES ('alex', 'Alex', 'a@example.com', ?, 'hh-1')").run(NOW);
    const service = new AgentReadService(db, () => now);
    service.bootstrapFromEnv({ AGENT_READ_TOKENS: `scale:alex:weigh-in:${sha(SCALE)},coach:alex:fitness-write:${sha(COACH)}` });
    app = new Hono();
    registerAgentReadRoutes(app, { agentRead: service, fitness: new FitnessService(db, () => now) });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  it('asks whose the first weight is, then knows the next ones', async () => {
    expect(await answer({ kg: 80, at: now })).toEqual({ saved: false, reason: 'whose' });
    expect(kept()).toEqual([]);
    expect(await answer({ kg: 80, at: now, mine: true })).toEqual({ saved: true });
    now += DAY;
    expect(await answer({ kg: 79.4, at: now })).toEqual({ saved: true });
    expect(kept()).toEqual([80, 79.4]);
  });

  it('does not keep a weight that may be someone else’s', async () => {
    await call({ kg: 80, at: now, mine: true });
    now += DAY;
    expect(await answer({ kg: 76.9, at: now })).toEqual({ saved: false, reason: 'whose' });
    now += 70 * DAY;
    expect(await answer({ kg: 80, at: now })).toEqual({ saved: false, reason: 'whose' });
    expect(kept()).toEqual([80]);
    expect(db.prepare('SELECT count(*) FROM personal_observations').pluck().get()).toBe(1);
  });

  it('keeps a repeated reading once', async () => {
    await call({ kg: 80, at: now, mine: true });
    expect(await answer({ kg: 80, at: now, mine: true })).toEqual({ saved: true });
    expect(kept()).toEqual([80]);
  });

  it('refuses nonsense and old or future times', async () => {
    for (const body of [{}, { kg: 5, at: now }, { kg: '80', at: now }, { kg: 80, at: now - 2 * DAY }, { kg: 80, at: now + DAY }]) {
      expect((await call(body)).status).toBe(400);
    }
  });

  it('gives the scale nothing else, and nobody else the scale', async () => {
    const auth = { headers: { Authorization: `Bearer ${SCALE}` } };
    for (const route of ['fitness/body', 'fitness/summary', 'fitness/sets', 'fitness/workouts', 'fitness/coach', 'location', 'presence']) {
      expect((await app.request(`/api/agent/${route}`, auth)).status, route).toBe(403);
    }
    const metrics = JSON.stringify({ metrics: [{ metric: 'weight', value: 80, unit: 'kg', measuredAt: now }] });
    expect((await app.request('/api/agent/fitness/body', { method: 'POST', body: metrics, ...auth })).status).toBe(403);
    expect((await call({ kg: 80, at: now, mine: true }, COACH)).status).toBe(403);
  });
});
