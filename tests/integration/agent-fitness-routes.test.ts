import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/server/db/migrations.js';
import { registerAgentReadRoutes } from '../../src/server/routes/agent.js';
import { AgentReadService } from '../../src/server/services/agent/agent-read-service.js';
import { FitnessService } from '../../src/server/services/agent/fitness-service.js';

const WRITER = `oer.mamba.${'m'.repeat(43)}`;
const READER = `oer.coach.${'r'.repeat(43)}`;
const NONE = `oer.chris.${'c'.repeat(43)}`;
const FEED = `oer.switchboard.${'s'.repeat(43)}`;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
// 11 Dec 2026, 10:00 SGT
const START = Date.UTC(2026, 11, 11, 2, 0, 0);

describe('assistant fitness routes', () => {
  let db: Database.Database;
  let app: Hono<{ Variables: { authUser: string; householdId: string } }>;
  let now: number;

  const call = (method: string, path: string, token: string, body?: unknown) => app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });

  beforeEach(() => {
    now = START;
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    db.prepare("INSERT OR IGNORE INTO households (id, name, created_at) VALUES ('hh-1', 'Home', ?)").run(START);
    db.prepare("INSERT INTO household_members (id, name, email, created_at, household_id) VALUES ('alex', 'Ying Cong', 'a@example.com', ?, 'hh-1')").run(START);
    const service = new AgentReadService(db, () => now, null);
    service.bootstrapFromEnv({
      AGENT_READ_TOKENS: [
        `mamba:alex:fitness-write:${sha(WRITER)}`,
        `coach:alex:fitness:${sha(READER)}`,
        `chris:alex:presence:${sha(NONE)}`,
        `switchboard:alex:events:${sha(FEED)}`,
      ].join(','),
    });
    app = new Hono();
    registerAgentReadRoutes(app, { agentRead: service, fitness: new FitnessService(db, () => now) });
  });

  afterEach(() => db.close());

  it('keeps reads and writes to their scopes', async () => {
    expect((await call('GET', '/api/agent/fitness/summary', NONE)).status).toBe(403);
    expect((await call('GET', '/api/agent/fitness/summary', READER)).status).toBe(200);
    expect((await call('GET', '/api/agent/fitness/summary', WRITER)).status).toBe(200);
    const set = { sets: [{ exercise: 'Squat', weightKg: 100, reps: 5, performedOn: '2026-12-10' }] };
    expect((await call('POST', '/api/agent/fitness/sets', READER, set)).status).toBe(403);
    expect((await call('POST', '/api/agent/fitness/sets', NONE, set)).status).toBe(403);
    expect((await call('POST', '/api/agent/fitness/sets', `oer.mamba.${'x'.repeat(43)}`, set)).status).toBe(401);
    expect((await call('POST', '/api/agent/fitness/sets', WRITER, set)).status).toBe(200);
  });

  it('logs sets idempotently by source reference', async () => {
    const body = {
      source: 'kratos',
      sets: [
        { exercise: 'Bench Press', weightKg: 82.5, reps: 5, performedOn: '2026-06-10', sourceRef: 'events:8' },
        { exercise: 'squat', weightKg: 100, reps: 5, performedOn: '2026-06-10', sourceRef: 'events:9' },
      ],
    };
    const first = await (await call('POST', '/api/agent/fitness/sets', WRITER, body)).json();
    expect(first).toMatchObject({ inserted: 2, duplicates: 0 });
    const again = await (await call('POST', '/api/agent/fitness/sets', WRITER, body)).json();
    expect(again).toMatchObject({ inserted: 0, duplicates: 2, ids: first.ids });
    const list = await (await call('GET', '/api/agent/fitness/sets?days=3660&exercise=bench%20press', READER)).json();
    expect(list.sets).toHaveLength(1);
    expect(list.sets[0]).toMatchObject({ exercise: 'bench press', weightKg: 82.5, reps: 5, source: 'kratos', sourceRef: 'events:8' });
  });

  it('refuses bad input without writing anything', async () => {
    const bad = await call('POST', '/api/agent/fitness/sets', WRITER, {
      sets: [{ exercise: 'squat', weightKg: 100, reps: 5, performedOn: '2026-12-10' }, { exercise: 'squat', weightKg: -1, reps: 5, performedOn: '2026-12-10' }],
    });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toContain('weightKg');
    expect((db.prepare('SELECT COUNT(*) AS n FROM fitness_sets').get() as { n: number }).n).toBe(0);
    expect((await call('POST', '/api/agent/fitness/sets', WRITER, 'not json')).status).toBe(400);
    expect((await call('POST', '/api/agent/fitness/sets', WRITER, { sets: [] })).status).toBe(400);
    expect((await call('POST', '/api/agent/fitness/sets', WRITER, { source: 'Bad Source!', sets: [{ exercise: 'x', weightKg: 1, reps: 1, performedOn: '2026-12-10' }] })).status).toBe(400);
    expect((await call('PUT', '/api/agent/fitness/profile', WRITER, { fields: { 'Not-Snake': 1 } })).status).toBe(400);
  });

  it('keeps profile, gym calibrations and the plan, and summarises them', async () => {
    await call('PUT', '/api/agent/fitness/profile', WRITER, { fields: { goal: 'gain muscle', training_age: 'intermediate', injuries: ['right knee'] } });
    await call('PUT', '/api/agent/fitness/profile', WRITER, { fields: { days_per_week: 5, training_age: null } });
    await call('PUT', '/api/agent/fitness/gyms', WRITER, { gym: 'Teck Whye', exercise: 'Squat', factor: 0.9, incrementKg: 2.5 });
    await call('PUT', '/api/agent/fitness/gyms', WRITER, { gym: 'Teck Whye', exercise: 'squat', factor: 1, incrementKg: 5 });
    await call('PUT', '/api/agent/fitness/plan', WRITER, { dates: ['2026-12-09', '2026-12-11', '2026-12-13'] });
    // Replacing a window keeps plans outside it.
    await call('PUT', '/api/agent/fitness/plan', WRITER, { from: '2026-12-12', to: '2026-12-31', dates: ['2026-12-14'] });
    await call('POST', '/api/agent/fitness/sets', WRITER, { sets: [
      { exercise: 'squat', weightKg: 100, reps: 5, performedOn: '2026-12-09' },
      { exercise: 'squat', weightKg: 102.5, reps: 5, performedOn: '2026-12-11' },
    ] });
    await call('POST', '/api/agent/fitness/body', WRITER, { metrics: [
      { metric: 'bodyweight_kg', value: 69, unit: 'kg', measuredAt: '2026-06-10T00:00:00Z' },
      { metric: 'bodyweight_kg', value: 70.2, unit: 'kg', measuredAt: '2026-12-01T00:00:00Z' },
    ] });
    const s = await (await call('GET', '/api/agent/fitness/summary?days=30', READER)).json();
    expect(s.profile).toEqual({ goal: 'gain muscle', injuries: ['right knee'], days_per_week: 5 });
    expect(s.gyms).toEqual([{ gym: 'Teck Whye', exercise: 'squat', factor: 1, incrementKg: 5 }]);
    expect(s.plan.map((p: { date: string }) => p.date)).toEqual(['2026-12-09', '2026-12-11', '2026-12-14']);
    expect(s.trainedDays).toEqual(['2026-12-09', '2026-12-11']);
    expect(s.latestSets).toHaveLength(1);
    expect(s.latestSets[0]).toMatchObject({ exercise: 'squat', weightKg: 102.5, performedOn: '2026-12-11' });
    expect(s.body).toEqual([{ metric: 'bodyweight_kg', value: 70.2, unit: 'kg', measuredAt: Date.parse('2026-12-01T00:00:00Z') }]);
    expect(s.counts).toEqual({ sets: 2, workouts: 0, body: 2 });
  });

  it('logs workouts and puts training on the change feed', async () => {
    const w = await call('POST', '/api/agent/fitness/workouts', WRITER, { workouts: [
      { activity: 'Running', startedAt: START - 3_600_000, endedAt: START - 1_800_000, distanceM: 5000, sourceRef: 'hk-1' },
    ] });
    expect(await w.json()).toMatchObject({ inserted: 1 });
    expect((await call('POST', '/api/agent/fitness/workouts', WRITER, { workouts: [{ activity: 'x', startedAt: START, endedAt: START - 1 }] })).status).toBe(400);
    now += 1000;
    await call('POST', '/api/agent/fitness/sets', WRITER, { sets: [{ exercise: 'deadlift', weightKg: 140, reps: 3, performedAt: START }] });
    expect((await call('GET', '/api/agent/events', READER)).status).toBe(403);
    const feed = await (await call('GET', '/api/agent/events?limit=10', FEED)).json();
    expect(feed.events.map((e: { kind: string }) => e.kind)).toEqual(['fitness.workout', 'fitness.set']);
    expect(feed.events[1].data).toMatchObject({ exercise: 'deadlift', weightKg: 140, reps: 3, performedOn: '2026-12-11' });
    const after = await (await call('GET', `/api/agent/events?after=${feed.next}`, FEED)).json();
    expect(after.events).toEqual([]);
    // A page that fills up stops at its edge and resumes after it.
    const paged = await (await call('GET', '/api/agent/events?limit=1', FEED)).json();
    expect(paged.events.map((e: { kind: string }) => e.kind)).toEqual(['fitness.workout']);
    expect(paged.more).toBe(true);
    const rest = await (await call('GET', `/api/agent/events?after=${paged.next}`, FEED)).json();
    expect(rest.events.map((e: { kind: string }) => e.kind)).toEqual(['fitness.set']);
  });

  const day = (name: string, weightKg = 40) => ({
    key: name.toLowerCase(), name, weekdays: [1], notes: null,
    slots: [[
      { exercise: 'Bench Press', group: 'I', restS: 120, notes: null, sets: [
        { kind: 'warmup', reps: 10, durationS: null, weightKg: 20 }, { kind: 'working', reps: 8, durationS: null, weightKg }] },
      { exercise: 'Machine Press', group: 'II', restS: null, notes: null, sets: [{ kind: 'working', reps: 8, durationS: null, weightKg: null }] },
    ]],
  });
  const program = (over: object = {}) => ({
    source: 'otherapp', programs: [{ sourceRef: 'p1', name: 'Full body', position: 1, status: 'live', days: [day('Monday')], ...over }],
  });

  it('copies a program exactly, once, and never over a change made here', async () => {
    const send = async (body: unknown) => (await call('POST', '/api/agent/fitness/programs/import', WRITER, body)).json();
    expect(await send(program())).toEqual({ inserted: 1, updated: 0, unchanged: 0, kept: 0 });
    expect(await send(program())).toEqual({ inserted: 0, updated: 0, unchanged: 1, kept: 0 });
    expect(await send(program({ days: [day('Monday', 45)] }))).toMatchObject({ updated: 1 });
    const read = async () => (await (await call('GET', '/api/agent/fitness/programs', READER)).json()).programs;
    expect(await read()).toMatchObject([{ name: 'Full body', status: 'live', days: [day('Monday', 45)] }]);
    db.prepare("UPDATE fitness_programs SET updated_by = 'companion'").run();
    expect(await send(program())).toMatchObject({ kept: 1 });
    expect((await read())[0].days).toEqual([day('Monday', 45)]);
  });

  it('refuses a second live program and a half-readable one', async () => {
    const send = (body: unknown) => call('POST', '/api/agent/fitness/programs/import', WRITER, body);
    await send(program());
    expect((await send(program({ sourceRef: 'p2' }))).status).toBe(400);
    expect((await send(program({ days: [{ ...day('Monday'), slots: [[{ exercise: 'x', sets: [{ kind: 'drop' }] }]] }] }))).status).toBe(400);
    expect((await call('POST', '/api/agent/fitness/programs/import', READER, program())).status).toBe(403);
    expect((await call('GET', '/api/agent/fitness/programs', NONE)).status).toBe(403);
  });

  it('keeps programs, exercises and history behind the health switch', async () => {
    const service = new AgentReadService(db, () => now, null);
    service.sharing.set('alex', 'coach', 'health', 'off');
    for (const path of ['programs', 'exercises', 'sets', 'body']) {
      expect((await call('GET', `/api/agent/fitness/${path}`, READER)).status, path).toBe(403);
    }
  });

  it('changes the program only after a yes to that exact proposal', async () => {
    await call('POST', '/api/agent/fitness/programs/import', WRITER, program());
    const post = (path: string, body: unknown, token = WRITER) => call('POST', `/api/agent/fitness/programs/${path}`, token, body);
    const read = async () => (await (await call('GET', '/api/agent/fitness/programs', READER)).json()).programs[0];
    const { proposal } = await (await post('propose', { why: 'Heavier', days: [day('Monday', 50)] })).json();
    expect((await read()).days).toEqual([day('Monday')]);
    expect((await post('accept', { id: 'change-other' })).status).toBe(409);
    expect((await post('accept', { id: proposal.id }, READER)).status).toBe(403);
    expect((await call('PUT', '/api/agent/fitness/profile', WRITER, { fields: { program_draft: { id: 'x' } } })).status).toBe(400);
    expect((await post('propose', { why: 'Broken', days: [{}] })).status).toBe(400);
    expect((await post('accept', { id: proposal.id })).status).toBe(200);
    expect(await read()).toMatchObject({ days: [day('Monday', 50)], updatedBy: 'mamba' });
    expect((await post('accept', { id: proposal.id })).status).toBe(409);
  });

  it('refuses a proposal made before the program changed', async () => {
    await call('POST', '/api/agent/fitness/programs/import', WRITER, program());
    const { proposal } = await (await call('POST', '/api/agent/fitness/programs/propose', WRITER, { why: 'x', days: [day('Monday', 50)] })).json();
    now += 1000;
    await call('POST', '/api/agent/fitness/programs/import', WRITER, program({ days: [day('Monday', 45)] }));
    expect((await call('POST', '/api/agent/fitness/programs/accept', WRITER, { id: proposal.id })).status).toBe(409);
  });

  it('takes back a logged set but never imported history', async () => {
    const add = async (extra: object) => (await (await call('POST', '/api/agent/fitness/sets', WRITER,
      { ...extra, sets: [{ exercise: 'squat', weightKg: 60, reps: 5, performedOn: '2026-12-10' }] })).json()).ids[0];
    const [fresh, old] = [await add({}), await add({ history: true })];
    expect((await call('DELETE', `/api/agent/fitness/sets/${fresh}`, READER)).status).toBe(403);
    expect((await call('DELETE', `/api/agent/fitness/sets/${fresh}`, WRITER)).status).toBe(200);
    expect((await call('DELETE', `/api/agent/fitness/sets/${old}`, WRITER)).status).toBe(404);
  });

  it('stores what an exercise needs and trains', async () => {
    const list = { source: 'otherapp', exercises: [{ name: 'Bench Press', equipment: ['barbell'], primary: ['chest'], secondary: ['triceps'], notes: null }] };
    await call('POST', '/api/agent/fitness/exercises/import', WRITER, list);
    await call('POST', '/api/agent/fitness/exercises/import', WRITER, list);
    expect((await (await call('GET', '/api/agent/fitness/exercises', READER)).json()).exercises)
      .toEqual([{ ...list.exercises[0], load: 'added', source: 'otherapp' }]);
  });

  it('keeps imported history out of the event feed and out of the plan', async () => {
    const old = { exercise: 'Plank', weightKg: 0, reps: 0, durationS: 45, kind: 'warmup', session: 'Monday', performedOn: '2023-01-10', sourceRef: 'a' };
    await call('POST', '/api/agent/fitness/sets', WRITER, { source: 'otherapp', history: true, sets: [old] });
    expect((await (await call('GET', '/api/agent/events?limit=10', FEED)).json()).events).toEqual([]);
    const list = await (await call('GET', '/api/agent/fitness/sets?days=3660', READER)).json();
    expect(list.sets).toMatchObject([{ exercise: 'plank', kind: 'warmup', durationS: 45, session: 'Monday' }]);
    const summary = await (await call('GET', '/api/agent/fitness/summary', READER)).json();
    expect(summary.plan).toEqual([]);
    now += 1000;
    await call('POST', '/api/agent/fitness/sets', WRITER, { sets: [{ exercise: 'squat', weightKg: 60, reps: 5, performedOn: '2026-12-11' }] });
    expect((await (await call('GET', '/api/agent/events?limit=10', FEED)).json()).events).toHaveLength(1);
  });
});
