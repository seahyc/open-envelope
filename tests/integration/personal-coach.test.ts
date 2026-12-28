import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/server/db/migrations.js';
import { registerAgentReadRoutes } from '../../src/server/routes/agent.js';
import { registerPhoneRoutes } from '../../src/server/routes/phone.js';
import { AgentReadService } from '../../src/server/services/agent/agent-read-service.js';
import { FitnessService } from '../../src/server/services/agent/fitness-service.js';
import { LocationIngestService } from '../../src/server/services/context/location-ingest.js';
import { PhoneService } from '../../src/server/services/phone/phone-service.js';

const SECRET = 'device-secret-for-tests-1';
// 10:00 in Singapore on 12 December.
const START = Date.UTC(2026, 11, 12, 2, 0, 0);
const DAY = 86_400_000;
const token = (name: string) => `oer.${name}.${'s'.repeat(40)}`;
const bearer = (name: string) => ({ Authorization: `Bearer ${token(name)}`, 'Content-Type': 'application/json' });
const entry = (name: string, member: string) =>
  `${name}:${member}:fitness-write:${createHash('sha256').update(token(name)).digest('hex')}`;
const basic = (device: string) => ({
  Authorization: `Basic ${Buffer.from(`${device}:${SECRET}`).toString('base64')}`,
  'Content-Type': 'application/json',
});
const exercise = { exercise: 'bench press', sets: 3, reps: 10, rir: 2, weightKg: 40 };
const draft = {
  id: 'week-1',
  sessions: [
    { date: '2026-12-12', label: 'Calibration', reason: 'Find starting weights.', exercises: [exercise] },
    { date: '2026-12-13', label: 'Lower', reason: 'Second day.', exercises: [{ ...exercise, exercise: 'squat', weightKg: null }] },
  ],
};

describe('the training coach on the phone', () => {
  let db: Database.Database;
  let app: Hono<{ Variables: { authUser: string; householdId: string } }>;
  let now: number;
  const previous = process.env.CONTEXT_PHONE;

  const call = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
    app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const coach = async (device = 'a-phone') =>
    ((await (await call('GET', '/api/ingest/phone/today', basic(device))).json()) as any).coach;
  const propose = (value: unknown = draft) =>
    call('PUT', '/api/agent/fitness/profile', bearer('mamba'), { fields: { plan_draft: value } });
  const planned = () => (db.prepare('SELECT planned_on FROM fitness_plan_sessions ORDER BY planned_on').all() as any[])
    .map((r) => r.planned_on);
  const observe = (kind: string, value: number | null, at: number, end: number | null = null) =>
    db.prepare(`INSERT INTO personal_observations
      (id, household_id, member_id, kind, value, observed_at, ended_at, received_at, source, original, key)
      VALUES (?, 'hh-1', 'mem-a', ?, ?, ?, ?, ?, 'healthkit', '{}', ?)`)
      .run(`${kind}-${at}`, kind, value, at, end, now, `${kind}-${at}`);

  beforeEach(() => {
    process.env.CONTEXT_PHONE = '1';
    now = START;
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    const add = db.prepare('INSERT INTO household_members (id, name, role, created_at) VALUES (?, ?, ?, ?)');
    add.run('mem-a', 'Alex', 'owner', START);
    add.run('mem-s', 'Sam', 'partner', START);
    const location = new LocationIngestService(db, { reverse: async () => 'Somewhere' }, () => now);
    location.upsertDevice('a-phone', 'mem-a', SECRET);
    location.upsertDevice('s-phone', 'mem-s', SECRET);
    const agentRead = new AgentReadService(db, () => now, null);
    agentRead.bootstrapFromEnv({ AGENT_READ_TOKENS: `${entry('mamba', 'alex')},${entry('spouse', 'alex')}` });
    agentRead.sharing.set('mem-a', 'spouse', 'health', 'off');
    app = new Hono();
    registerPhoneRoutes(app, { phone: new PhoneService(db, null, () => now) });
    registerAgentReadRoutes(app, { agentRead, fitness: new FitnessService(db, () => now) });
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.CONTEXT_PHONE;
    else process.env.CONTEXT_PHONE = previous;
    db.close();
  });

  it('shows nothing as unknown before anyone proposes a plan', async () => {
    expect(await coach()).toMatchObject({
      status: 'none', session: null, upcoming: [], trained: false, easier: [], workouts: [], lastHeardAt: null,
    });
  });

  it('keeps a proposal inert until the person accepts it', async () => {
    await propose();
    expect(await coach()).toMatchObject({ status: 'draft', draftId: 'week-1', session: { label: 'Calibration' } });
    expect(planned()).toEqual([]);
    expect((await call('POST', '/api/ingest/phone/coach/accept', basic('a-phone'), { id: 'other' })).status).toBe(409);
    expect((await call('POST', '/api/ingest/phone/coach/accept', basic('s-phone'), { id: 'week-1' })).status).toBe(409);
    expect(planned()).toEqual([]);
    expect((await call('POST', '/api/ingest/phone/coach/accept', basic('a-phone'), { id: 'week-1' })).status).toBe(200);
    expect((await call('POST', '/api/ingest/phone/coach/accept', basic('a-phone'), { id: 'week-1' })).status).toBe(200);
    expect(planned()).toEqual(['2026-12-12', '2026-12-13']);
    expect(await coach()).toMatchObject({
      status: 'active', draftId: null, upcoming: [{ date: '2026-12-13', label: 'Lower' }],
    });
  });

  it('accepts from the assistant too, and never plans a day already gone', async () => {
    await propose();
    now = START + DAY;
    expect((await call('POST', '/api/agent/fitness/plan/accept', bearer('mamba'), { id: 'week-1' })).status).toBe(200);
    expect(planned()).toEqual(['2026-12-13']);
    now = START + 9 * DAY;
    await propose({ ...draft, id: 'old' });
    expect((await call('POST', '/api/agent/fitness/plan/accept', bearer('mamba'), { id: 'old' })).status).toBe(409);
  });

  it('keeps where an accepted week came from, so its numbers can be brought up to date', async () => {
    const lift = { ...exercise, reason: 'Same weight.', held: { reps: 10, weightKg: 37.5 }, restS: 90 };
    const week = { id: 'program-1', programId: 'fp-1', sessions: [{ date: '2026-12-12', label: 'Monday', reason: 'x', dayKey: 'mon', exercises: [lift] }] };
    await propose(week);
    await call('POST', '/api/ingest/phone/coach/accept', basic('a-phone'), { id: 'program-1' });
    const summary = (await (await call('GET', '/api/agent/fitness/summary', bearer('mamba'))).json()) as any;
    expect(summary.profile.plan).toEqual({ ...week, acceptedAt: START });
    expect(summary.profile.plan_draft).toBeUndefined();
  });

  it('logs a set once per tap and takes it back', async () => {
    await propose();
    const tap = () => call('POST', '/api/ingest/phone/coach/sets', basic('a-phone'),
      { key: 'tap-00000001', exercise: 'Bench Press', weightKg: 40, reps: 10 });
    expect((await tap()).status).toBe(200);
    expect((await tap()).status).toBe(200);
    const view = await coach();
    expect(view.trained).toBe(true);
    expect(view.session.exercises[0].logged).toEqual([{ weightKg: 40, reps: 10, key: 'tap-00000001' }]);
    expect((await call('DELETE', '/api/ingest/phone/coach/sets/tap-00000001', basic('s-phone'))).status).toBe(404);
    expect((await call('DELETE', '/api/ingest/phone/coach/sets/tap-00000001', basic('a-phone'))).status).toBe(200);
    expect((await coach()).trained).toBe(false);
    expect((await call('POST', '/api/ingest/phone/coach/sets', basic('a-phone'), { exercise: 'x', weightKg: 1, reps: 1 })).status).toBe(400);
  });

  it('counts a recorded workout as trained without typing', async () => {
    db.prepare(`INSERT INTO fitness_workouts (id, household_id, member_id, started_at, ended_at, activity, source, created_at)
      VALUES ('w1', 'hh-1', 'mem-a', ?, ?, 'strength', 'healthkit', ?)`).run(START - 3_600_000, START - 600_000, START);
    expect(await coach()).toMatchObject({ trained: true, workouts: [{ activity: 'strength', minutes: 50 }] });
  });

  it('only makes the day easier after short sleep or a raised resting heart rate', async () => {
    await propose();
    observe('sleep_core', null, START - 8 * 3_600_000, START - 3 * 3_600_000);
    let view = await coach();
    expect(view.easier).toEqual(['short sleep']);
    expect(view.session.exercises[0]).toMatchObject({ sets: 2, rir: 3, reps: 10, weightKg: 40 });

    db.prepare('DELETE FROM personal_observations').run();
    for (let day = 1; day <= 5; day += 1) observe('resting_heart_rate', 50, START - day * DAY);
    observe('resting_heart_rate', 40, START);
    view = await coach();
    expect(view.easier).toEqual([]);
    expect(view.session.exercises[0]).toMatchObject({ sets: 3, rir: 2 });
    db.prepare('DELETE FROM personal_observations WHERE observed_at = ?').run(START);
    observe('resting_heart_rate', 58, START - 60_000);
    expect((await coach()).easier).toEqual(['resting heart rate above your usual']);
  });

  it('holds back an increase, and one set, on a day the body or a long break says so', async () => {
    const raised = {
      ...exercise, weightKg: 42.5, reps: 8, reason: 'All sets reached 10 last time.', restS: 120,
      held: { reps: 10, weightKg: 40 },
      alternatives: [{ ...exercise, exercise: 'machine press', weightKg: 30, reason: 'Same weight.' }],
    };
    await propose({ id: 'week-2', sessions: [{ date: '2026-12-12', label: 'Upper', reason: '', exercises: [raised] }] });
    const first = async () => (await coach()).session.exercises[0];
    expect(await first()).toMatchObject({ weightKg: 42.5, reps: 8, sets: 3, reason: 'All sets reached 10 last time.', restS: 120 });
    expect((await first()).held).toBeUndefined();

    for (let day = 1; day <= 5; day += 1) observe('hrv_sdnn', 60, START - day * DAY);
    observe('hrv_sdnn', 50, START - 60_000);
    expect((await coach()).easier).toEqual([]);
    db.prepare('UPDATE personal_observations SET value = 40 WHERE observed_at = ?').run(START - 60_000);
    expect(await first()).toMatchObject({
      weightKg: 40, reps: 10, sets: 2, rir: 3,
      reason: 'Easier for heart rate variability below your usual: the increase waits, one set fewer.',
      alternatives: [{ exercise: 'machine press', weightKg: 30, sets: 2, logged: [] }],
    });

    db.prepare('DELETE FROM personal_observations').run();
    const lifted = (on: string) => call('POST', '/api/agent/fitness/sets', bearer('mamba'),
      { sets: [{ exercise: 'bench press', weightKg: 40, reps: 10, performedOn: on }] });
    await lifted('2026-11-28');
    expect((await coach()).easier).toEqual(['14 days since your last session']);
    await lifted('2026-11-29');
    expect((await coach()).easier).toEqual([]);
  });

  it('puts an alternative he does in the exercise\'s place, and leaves warm-ups out of the count', async () => {
    const withOther = { ...exercise, alternatives: [{ ...exercise, exercise: 'Machine Press', weightKg: 30 }] };
    await propose({ id: 'week-3', sessions: [{ date: '2026-12-12', label: 'Upper', reason: '', exercises: [withOther] }] });
    const log = (kind: string, name: string) => call('POST', '/api/agent/fitness/sets', bearer('mamba'),
      { sets: [{ exercise: name, weightKg: 20, reps: 10, performedOn: '2026-12-12', kind }] });
    await log('warmup', 'machine press');
    expect((await coach()).session.exercises[0]).toMatchObject({ exercise: 'bench press', logged: [] });
    await log('working', 'machine press');
    const [shown] = (await coach()).session.exercises;
    expect(shown).toMatchObject({ exercise: 'Machine Press', logged: [{ weightKg: 20 }], alternatives: [{ exercise: 'bench press' }] });
  });

  const twoDays = () => propose({
    id: 'w', programId: 'fp', sessions: [
      { date: '2026-12-12', label: 'Upper', reason: '', dayKey: 'u', exercises: [
        { ...exercise, last: { date: '2026-12-05', sets: [{ reps: 9, weightKg: 40 }] }, alternatives: [{ ...exercise, exercise: 'Machine Press' }] }] },
      { date: '2026-12-14', label: 'Lower', reason: '', dayKey: 'l', exercises: [{ ...exercise, exercise: 'squat' }] },
    ],
  });
  const change = (body: unknown, device = 'a-phone') => call('POST', '/api/ingest/phone/coach/session', basic(device), body);
  const planOf = async () => ((await (await call('GET', '/api/agent/fitness/summary', bearer('mamba'))).json()) as any).profile;

  it('swaps today\'s exercise from the watch, twice without harm, and remembers the pick', async () => {
    await twoDays();
    expect((await coach()).session.exercises[0].last).toEqual({ date: '2026-12-05', sets: [{ reps: 9, weightKg: 40 }] });
    const swap = { date: '2026-12-12', swap: { exercise: 'Bench Press', with: 'machine press' } };
    expect((await change(swap)).status).toBe(200);
    expect((await change(swap)).status).toBe(200);
    expect((await coach()).session.exercises[0]).toMatchObject({ exercise: 'Machine Press', alternatives: [{ exercise: 'bench press', logged: [] }] });
    expect((await planOf()).plan_draft.sessions[0].chosen).toEqual(['machine press']);
    expect((await change({ ...swap, swap: { exercise: 'bench press', with: 'squat' } })).status).toBe(409);
    expect((await change({ ...swap, date: '2026-12-13' })).status).toBe(409);
    expect((await change({ date: '2026-12-12' })).status).toBe(400);
    expect((await change(swap, 's-phone')).status).toBe(409);
  });

  it('makes today easier on request, and undoes it', async () => {
    await twoDays();
    const ask = (ease: boolean) => call('POST', '/api/agent/fitness/session', bearer('mamba'), { date: '2026-12-12', ease });
    expect((await ask(true)).status).toBe(200);
    expect(await coach()).toMatchObject({ easier: ['your request'], session: { exercises: [{ sets: 2, weightKg: 40 }] } });
    await ask(false);
    expect((await coach()).easier).toEqual([]);
    expect((await call('POST', '/api/agent/fitness/session', bearer('spouse'), { date: '2026-12-12', ease: true })).status).toBe(403);
  });

  it('moves a session to a free day, with the day it is expected on', async () => {
    await twoDays();
    await call('POST', '/api/ingest/phone/coach/accept', basic('a-phone'), { id: 'w' });
    expect((await change({ date: '2026-12-12', moveTo: '2026-12-14' })).status).toBe(409);
    expect((await change({ date: '2026-12-12', moveTo: '2026-12-11' })).status).toBe(409);
    for (let i = 0; i < 2; i += 1) expect((await change({ date: '2026-12-14', moveTo: '2026-12-13' })).status).toBe(200);
    expect(planned()).toEqual(['2026-12-12', '2026-12-13']);
    expect((await planOf()).plan.sessions.map((s: any) => [s.date, s.label])).toEqual([['2026-12-12', 'Upper'], ['2026-12-13', 'Lower']]);
  });

  it('keeps the day a set was done when it arrives late', async () => {
    const late = (key: string, at: number) => call('POST', '/api/ingest/phone/coach/sets', basic('a-phone'),
      { key, exercise: 'squat', weightKg: 60, reps: 5, at });
    await late('watch-0001', START - DAY);
    await late('watch-0002', START - 400 * DAY);
    await late('watch-0003', START + DAY);
    expect(db.prepare('SELECT source_ref AS k, performed_on AS d FROM fitness_sets ORDER BY source_ref').all())
      .toEqual([{ k: 'watch-0001', d: '2026-12-11' }, { k: 'watch-0002', d: '2026-12-12' }, { k: 'watch-0003', d: '2026-12-12' }]);
  });

  it('keeps one person\'s training from the other and from a reader without health', async () => {
    await propose();
    expect(await coach('s-phone')).toMatchObject({ status: 'none', session: null, lastHeardAt: null });
    expect((await call('GET', '/api/agent/fitness/coach', bearer('spouse'))).status).toBe(403);
    expect((await call('POST', '/api/agent/fitness/plan/accept', bearer('spouse'), { id: 'week-1' })).status).toBe(403);
    const mine = (await (await call('GET', '/api/agent/fitness/coach', bearer('mamba'))).json()) as any;
    expect(mine.coach).toEqual(await coach());
  });
});
