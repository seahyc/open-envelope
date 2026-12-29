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

  it('holds back an increase on a day the body or a break says so', async () => {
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
      reason: 'Easier for heart rate variability below your usual: the increase waits, 2 of 3 sets.',
      alternatives: [{ exercise: 'machine press', weightKg: 30, sets: 2, logged: [] }],
    });

    db.prepare('DELETE FROM personal_observations').run();
    const lifted = (on: string) => call('POST', '/api/agent/fitness/sets', bearer('mamba'),
      { sets: [{ exercise: 'bench press', weightKg: 40, reps: 10, performedOn: on }] });
    await lifted('2026-11-28');
    expect((await coach()).easier).toEqual(['first week back after 14 days off']);
    await lifted('2026-11-29');
    expect((await coach()).easier).toEqual([]);
  });

  it('keeps three quarters of the working sets on a short-sleep day, at the same weights', async () => {
    const lift = (sets: number) => ({ exercise: `lift ${sets}`, sets, reps: 10, rir: 2, weightKg: 40, reason: 'Same weight.' });
    const raised = { ...lift(4), weightKg: 42.5, reps: 8, held: { reps: 10, weightKg: 40 } };
    await propose({ id: 'week-1', sessions: [{ date: '2026-12-12', label: 'Upper', reason: '', exercises: [raised, lift(2), lift(1)] }] });
    expect((await coach()).session.exercises.map((e: any) => e.sets)).toEqual([4, 2, 1]);
    observe('sleep_core', null, START - 8 * 3_600_000, START - 3 * 3_600_000);
    const view = await coach();
    expect(view.easier).toEqual(['short sleep']);
    expect(view.session.exercises.map((e: any) => [e.sets, e.weightKg, e.reps, e.rir])).toEqual([[3, 40, 10, 3], [2, 40, 10, 3], [1, 40, 10, 3]]);
    expect(view.session.exercises[0].reason).toBe('Easier for short sleep: the increase waits, 3 of 4 sets.');
  });

  it('eases the first week back after 14 to 90 days off, the stronger reduction winning over a low day', async () => {
    const lift = { exercise: 'bench press', sets: 4, reps: 10, rir: 2, weightKg: 40, reason: 'Same weight.' };
    const week = { id: 'week-1', sessions: ['2026-12-12', '2026-12-15', '2026-12-16'].map((date) => ({ date, label: 'Upper', reason: '', exercises: [lift] })) };
    await propose(week);
    const lifted = (on: string) => call('POST', '/api/agent/fitness/sets', bearer('mamba'),
      { sets: [{ exercise: 'bench press', weightKg: 40, reps: 10, performedOn: on }] });
    const first = async () => (await coach()).session.exercises[0];
    expect((await coach()).easier).toEqual([]);
    await lifted('2026-11-22'); // 20 days since the last session
    expect((await coach()).easier).toEqual(['first week back after 20 days off']);
    expect((await coach()).recovery).toBe('unknown'); // time away is not poor recovery
    expect(await first()).toMatchObject({ sets: 2, weightKg: 40, rir: 3, reason: 'Easier for first week back after 20 days off: same weight, 2 of 4 sets.' });
    await lifted('2026-12-09'); // back 3 days ago, after 17 days off
    expect((await coach()).easier).toEqual(['first week back after 17 days off']);
    expect((await first()).sets).toBe(2);
    observe('sleep_core', null, START - 8 * 3_600_000, START - 3 * 3_600_000);
    expect((await coach()).easier).toEqual(['short sleep', 'first week back after 17 days off']);
    expect((await first()).sets).toBe(2); // about half to two thirds, not three quarters of that again
    db.prepare('DELETE FROM personal_observations').run();
    await lifted('2026-12-11');
    expect((await first()).sets).toBe(2); // the third session back is still in the first week
    now = START + 3 * DAY; // the 7th day back
    expect((await coach()).easier).toEqual(['first week back after 17 days off']);
    now = START + 4 * DAY; // the 8th day back
    expect((await coach()).easier).toEqual([]);
    expect((await first()).sets).toBe(4);
  });

  it('keeps the longer-break rule past 90 days as it was, and does nothing under 14', async () => {
    const lift = { exercise: 'bench press', sets: 4, reps: 10, rir: 2, weightKg: 40, reason: 'Same weight.' };
    await propose({ id: 'week-1', sessions: [{ date: '2026-12-12', label: 'Upper', reason: '', exercises: [lift] }] });
    const lifted = (on: string) => call('POST', '/api/agent/fitness/sets', bearer('mamba'),
      { sets: [{ exercise: 'bench press', weightKg: 40, reps: 10, performedOn: on }] });
    await lifted('2026-09-01'); // 102 days
    expect((await coach()).easier).toEqual(['102 days since your last session']);
    expect((await coach()).session.exercises[0]).toMatchObject({ sets: 3, reason: 'Easier for 102 days since your last session: same weight, one set fewer.' });
    await lifted('2026-12-09'); // a 99-day break ended 3 days ago: the longer-break rule already had its say
    expect((await coach()).easier).toEqual([]);
    db.prepare('DELETE FROM fitness_sets').run();
    await lifted('2026-11-29'); // 13 days
    expect((await coach()).easier).toEqual([]);
    expect((await coach()).session.exercises[0].sets).toBe(4);
  });

  it('takes reps in reserve from the phone, and leaves sets without it unchanged', async () => {
    await propose();
    const tap = (body: unknown) => call('POST', '/api/ingest/phone/coach/sets', basic('a-phone'), body);
    expect((await tap({ key: 'rir-00000001', exercise: 'bench press', weightKg: 40, reps: 10, rir: 3 })).status).toBe(200);
    expect(db.prepare('SELECT rir FROM fitness_sets WHERE source_ref = ?').get('rir-00000001')).toEqual({ rir: 3 });
    expect((await coach()).session.exercises[0].logged).toEqual([{ weightKg: 40, reps: 10, rir: 3, key: 'rir-00000001' }]);
    expect((await tap({ key: 'rir-00000002', exercise: 'bench press', weightKg: 40, reps: 10, rir: 11 })).status).toBe(400);
    expect((await tap({ key: 'rir-00000003', exercise: 'bench press', weightKg: 40, reps: 9 })).status).toBe(200);
    expect((await coach()).session.exercises[0].logged[1]).toEqual({ weightKg: 40, reps: 9, key: 'rir-00000003' });
  });

  it('keeps an easy week marked when it is accepted', async () => {
    await propose({ ...draft, id: 'easy-1', easy: true });
    await call('POST', '/api/ingest/phone/coach/accept', basic('a-phone'), { id: 'easy-1' });
    expect((await planOf()).plan.easy).toBe(true);
    const planned = (await coach()).session.exercises.map((e: any) => e.sets);
    observe('sleep_core', null, START - 8 * 3_600_000, START - 3 * 3_600_000);
    const after = await coach();
    expect(after.easyWeek).toBe(true);
    expect(after.session.exercises.map((e: any) => e.sets)).toEqual(planned); // already easy: never cut twice
    expect([after.easier, after.recovery]).toEqual([[], 'poor']);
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

  describe('an exercise where the number is a machine\'s help', () => {
    const assisted = { exercise: 'Assisted Pull-Up', sets: 3, reps: 8, rir: 2, weightKg: 20, reason: 'Less help.', held: { reps: 10, weightKg: 25 } };
    const library = async () => {
      await call('POST', '/api/agent/fitness/exercises/import', bearer('mamba'), { exercises: [{ name: 'Assisted Pull-Up' }, { name: 'Bench Press' }] });
      return call('PUT', '/api/agent/fitness/exercises/load', bearer('mamba'), { exercise: 'Assisted Pull-Up', load: 'assistance' });
    };
    const week = (...exercises: unknown[]) => ({ id: 'week-1', sessions: [{ date: '2026-12-12', label: 'Pull', reason: '', exercises }] });
    const ease = () => call('POST', '/api/ingest/phone/coach/session', basic('a-phone'), { date: '2026-12-12', ease: true });
    const log = (exercise: string, weightKg: number) =>
      call('POST', '/api/ingest/phone/coach/sets', basic('a-phone'), { key: `set-key-${exercise}-${weightKg}`.replace(/[^a-z0-9-]/gi, '-'), exercise, weightKg, reps: 5 });

    it('is marked in the library, survives another import, and reaches the phone', async () => {
      expect((await library()).status).toBe(200);
      await call('POST', '/api/agent/fitness/exercises/import', bearer('mamba'), { exercises: [{ name: 'Assisted Pull-Up' }] });
      const { exercises } = await (await call('GET', '/api/agent/fitness/exercises', bearer('mamba'))).json() as any;
      expect(exercises.map((e: any) => [e.name, e.load])).toEqual([['Assisted Pull-Up', 'assistance'], ['Bench Press', 'added']]);
      await propose(week({ ...exercise, alternatives: [assisted] }));
      const [first] = (await coach()).session.exercises;
      expect(first).not.toHaveProperty('load');
      expect(first.alternatives[0]).toMatchObject({ load: 'assistance', weightKg: 20 });
      expect((await call('PUT', '/api/agent/fitness/exercises/load', bearer('mamba'), { exercise: 'unknown', load: 'assistance' })).status).toBe(400);
      expect((await call('PUT', '/api/agent/fitness/exercises/load', bearer('mamba'), { exercise: 'bench press', load: 'heavy' })).status).toBe(400);
    });

    it('gets more help on an easier day, never less', async () => {
      await library();
      await propose(week(assisted, { ...assisted, held: undefined, weightKg: 0 }, { ...assisted, held: undefined, weightKg: -5 }));
      await ease();
      const [helped, none, added] = (await coach()).session.exercises;
      expect(helped).toMatchObject({ weightKg: 27.5, sets: 2, reps: 10, reason: 'Easier for your request: more help, 2 of 3 sets.' });
      expect(none.weightKg).toBe(5);
      expect(added).toMatchObject({ weightKg: -5, reason: 'Easier for your request: same weight, 2 of 3 sets.' });
    });

    it('goes on past no help to added weight, which other exercises never do', async () => {
      await library();
      await propose(week(assisted));
      expect((await log('assisted pull-up', -2.5)).status).toBe(200);
      expect((await coach()).session.exercises[0].logged).toMatchObject([{ weightKg: -2.5, reps: 5 }]);
      expect((await log('bench press', -2.5)).status).toBe(400);
    });
  });

  it('plans holds in seconds and logs them', async () => {
    const hold = { exercise: 'Plank', sets: 3, reps: 1, durationS: 30, rir: 2, weightKg: null, reason: 'Hold.' };
    await propose({ id: 'week-1', sessions: [{ date: '2026-12-12', label: 'Skills', reason: '', exercises: [hold] }] });
    const sent = { key: 'hold-key-1', exercise: 'plank', weightKg: 0, reps: 0, durationS: 25 };
    expect((await call('POST', '/api/ingest/phone/coach/sets', basic('a-phone'), sent)).status).toBe(200);
    const today = await coach();
    expect(today.session.exercises[0]).toMatchObject({ durationS: 30, logged: [{ durationS: 25, key: 'hold-key-1' }] });
    expect(today.trained).toBe(true);
  });

  it('offers an optional daily stretch that never plans, breaks or makes a training day', async () => {
    const stretch = { exercise: 'Calf Stretch', sets: 2, reps: 1, durationS: 45, rir: 0, weightKg: null };
    const extra = [{ key: 'daily', name: 'Daily stretch', weekdays: [1, 2, 3, 4, 5, 6, 7], optional: true,
      slots: [[{ exercise: 'Calf Stretch', sets: [{ kind: 'working', durationS: 45 }] }]] }];
    await propose({ ...draft, sessions: [draft.sessions[1]], daily: { label: 'Daily stretch', reason: 'Optional.', exercises: [stretch] }, extra });
    await call('POST', '/api/ingest/phone/coach/accept', basic('a-phone'), { id: 'week-1' });
    expect(planned()).toEqual(['2026-12-13']);
    expect(await coach()).toMatchObject({ session: null, trained: false, daily: { label: 'Daily stretch', done: false, exercises: [{ exercise: 'Calf Stretch', durationS: 45 }] } });
    await call('POST', '/api/agent/fitness/sets', bearer('mamba'), { sets: [{ exercise: 'Calf Stretch', weightKg: 0, reps: 0, durationS: 45, kind: 'mobility', performedOn: '2026-12-12' }] });
    expect(await coach()).toMatchObject({ session: null, trained: false, daily: { done: true } });
    // Changing the week keeps both, so the coach can plan the next one the same way.
    await call('POST', '/api/ingest/phone/coach/session', basic('a-phone'), { date: '2026-12-13', moveTo: '2026-12-14' });
    const summary = await (await call('GET', '/api/agent/fitness/summary', bearer('mamba'))).json() as any;
    expect(summary.trainedDays).toEqual([]);
    expect(summary.latestSets).toEqual([]);
    expect(summary.profile.plan).toMatchObject({ daily: { label: 'Daily stretch' }, extra: [{ key: 'daily', optional: true }] });
  });

  describe('a missed day', () => {
    // Saturday to Tuesday, with a skills day on Monday that is not lifting.
    const lift = (date: string, label: string) => ({ date, label, reason: 'Same weights.', dayKey: label, exercises: [{ ...exercise, exercise: `${label} lift` }] });
    const extra = [{ key: 'skills', name: 'Skills', weekdays: [1], slots: [[{ exercise: 'Plank', sets: [{ kind: 'working', durationS: 30 }] }]] }];
    const week = { id: 'week-1', extra, sessions: [lift('2026-12-12', 'A'), lift('2026-12-13', 'B'),
      { ...lift('2026-12-14', 'Skills'), dayKey: 'skills' }, lift('2026-12-15', 'C'), lift('2026-12-16', 'D')] };
    const accept = async () => {
      await propose(week);
      await call('POST', '/api/ingest/phone/coach/accept', basic('a-phone'), { id: 'week-1' });
    };
    const log = (exercise: string, key: string) =>
      call('POST', '/api/ingest/phone/coach/sets', basic('a-phone'), { key: `set-key-${key}`, exercise, weightKg: 40, reps: 8 });
    const shown = async () => {
      const c = await coach();
      return [c.session?.label ?? null, ...c.upcoming.map((u: any) => u.label)];
    };

    it('leaves a week that is on track alone', async () => {
      await accept();
      expect(await shown()).toEqual(['A', 'B', 'Skills', 'C', 'D']);
      await log('A lift', 'one');
      expect(await shown()).toEqual(['A', 'B', 'Skills', 'C', 'D']);
      now += DAY;
      expect(await shown()).toEqual(['B', 'Skills', 'C', 'D']);
      await log('b lift', 'two');
      now += DAY;
      expect(await shown()).toEqual(['Skills', 'C', 'D']);
    });

    it('offers the missed session next and lets the skills day give way to it', async () => {
      await accept();
      now += DAY;
      expect(await shown()).toEqual(['A', 'B', 'C', 'D']);
      expect((await coach()).session.reason).toBe('Next in your program, as an earlier day was missed. Same weights.');
      expect(planned()).toEqual(['2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16']);
      await log('A lift', 'one');
      expect((await coach()).session).toMatchObject({ label: 'A', exercises: [{ logged: [{ key: 'set-key-one' }] }] });
      now += DAY;
      expect(await shown()).toEqual(['B', 'C', 'D']);
    });

    it('never makes up a missed skills day, and lets what finds no day wait', async () => {
      await accept();
      await log('A lift', 'one');
      now += DAY;
      await log('B lift', 'two');
      now += 2 * DAY;
      expect(await shown()).toEqual(['C', 'D']);
      now += DAY;
      expect(await shown()).toEqual(['C']);
    });

    it('changes the session on show, not the one first planned for that day', async () => {
      await accept();
      now += DAY;
      await call('POST', '/api/ingest/phone/coach/session', basic('a-phone'), { date: '2026-12-13', ease: true });
      const c = await coach();
      expect([c.session.label, c.easier]).toEqual(['A', ['your request']]);
      expect(await shown()).toEqual(['A', 'B', 'C', 'D']);
    });

    it('accepts late without skipping a session', async () => {
      await propose(week);
      now += DAY;
      await call('POST', '/api/ingest/phone/coach/accept', basic('a-phone'), { id: 'week-1' });
      expect(await shown()).toEqual(['A', 'B', 'C', 'D']);
      expect(planned()).toEqual(['2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16']);
    });
  });

  it('counts hard sets for each muscle, from our own table where there is one', async () => {
    const put = (exercises: unknown[]) => call('PUT', '/api/agent/fitness/exercises/muscles', bearer('mamba'), { exercises });
    const library = { exercises: [{ name: 'Row', primary: ['lats'], secondary: ['biceps'] }, { name: 'Curl' }, { name: 'Crow Pose' }] };
    await call('POST', '/api/agent/fitness/exercises/import', bearer('mamba'), library);
    expect((await put([{ name: 'Curl', primary: ['biceps'], secondary: [] }, { name: 'Crow Pose', primary: [], secondary: [] }])).status).toBe(200);
    expect((await put([{ name: 'Row', primary: ['chest'], secondary: [] }, { name: 'Unheard of', primary: [], secondary: [] }])).status).toBe(400);
    await call('POST', '/api/agent/fitness/exercises/import', bearer('mamba'), library);
    const { exercises } = await (await call('GET', '/api/agent/fitness/exercises', bearer('mamba'))).json() as any;
    expect(exercises.map((e: any) => [e.name, e.primary])).toEqual([['Crow Pose', []], ['Curl', ['biceps']], ['Row', ['lats']]]);
    // 12 December is a Saturday: its week began on the 7th.
    const set = (exercise: string, performedOn: string, more = {}) => ({ exercise, performedOn, weightKg: 10, reps: 8, ...more });
    await call('POST', '/api/agent/fitness/sets', bearer('mamba'), { sets: [
      set('row', '2026-12-07'), set('row', '2026-12-12'), set('curl', '2026-12-12'), set('row', '2026-12-12', { kind: 'warmup' }),
      set('curl', '2026-12-12', { reps: 0, durationS: 30 }), set('row', '2026-12-06'), set('row', '2026-11-09'), set('row', '2026-11-08'),
      set('crow pose', '2026-12-12'), set('mystery', '2026-12-12'),
    ] });
    expect((await coach()).muscles).toEqual({ weeks: 4, unknown: 1, sets: [
      { muscle: 'biceps', thisWeek: 2, average: 0.3 }, { muscle: 'lats', thisWeek: 2, average: 0.5 }] });
  });

  it('draws training on a body: what a lift lights up, and how each part is doing', async () => {
    await call('POST', '/api/agent/fitness/exercises/import', bearer('mamba'), { exercises: [
      { name: 'Bench Press', equipment: ['flatBench', 'barbell'], primary: ['pectorals', 'armExtensors'] },
      { name: 'Seated Press', equipment: [], primary: ['frontShoulders'] }, { name: 'DB Row', equipment: [], primary: ['dorsalMuscles'] },
      { name: 'Leg Press', equipment: ['weightMachine'], primary: ['quadriceps', 'glutes'] },
    ] });
    await propose({ id: 'w', sessions: [{ date: '2026-12-12', label: 'A', reason: '', exercises: [
      { ...exercise, alternatives: [{ ...exercise, exercise: 'db row' }] }, { ...exercise, exercise: 'seated press' }, { ...exercise, exercise: 'mystery' },
    ] }] });
    const set = (name: string, performedOn: string) => ({ exercise: name, performedOn, weightKg: 10, reps: 8 });
    await call('POST', '/api/agent/fitness/sets', bearer('mamba'), { sets: [
      set('bench press', '2026-12-12'), set('bench press', '2026-12-12'), set('bench press', '2026-12-09'),
      set('leg press', '2026-12-10'), set('leg press', '2026-12-10'), set('leg press', '2026-12-03'),
    ] });
    const muscles = { quadriceps: 'growing', glutes: 'stuck', pectorals: 'going back', dorsalMuscles: 'not enough data' };
    const earlier = [{ weeksAgo: 2, muscles: { quadriceps: 'growing' } }, { weeksAgo: 8, muscles: { quadriceps: 'stuck', calves: 'soon' } }];
    const verdicts = (asOf: string) => call('PUT', '/api/agent/fitness/profile', bearer('mamba'), { fields: { growth: { asOf, muscles, earlier } } });
    await verdicts('2026-12-10');
    const { session, body } = await coach();
    const look = (e: any) => [e.exercise, e.group, e.groups, e.equipment];
    expect(session.exercises.map(look)).toEqual([
      ['bench press', 'chest', ['chest', 'arms'], 'barbell'], ['seated press', 'shoulders', ['shoulders'], undefined], ['mystery', undefined, undefined, undefined],
    ]);
    expect(look(session.exercises[0].alternatives[0])).toEqual(['db row', 'back', ['back'], 'dumbbell']);
    const part = (name: string, from = body) => from.groups.find((g: any) => g.group === name);
    expect(body.groups.map((g: any) => g.group)).toEqual(['shoulders', 'chest', 'back', 'arms', 'core', 'legs']);
    expect(part('chest')).toMatchObject({ setsToday: 2, last: { date: '2026-12-09', sets: 1 }, recovering: false, verdict: 'going back' });
    expect(part('legs')).toMatchObject({ setsToday: 0, last: { date: '2026-12-10', sets: 2 }, recovering: true, verdict: 'stuck' });
    expect(part('back')).toEqual({ group: 'back', setsToday: 0, last: null, recovering: false, verdict: null, muscles: [] });
    expect(body.verdictsAsOf).toBe('2026-12-10');
    expect(body.earlier).toEqual([{ weeksAgo: 8, verdicts: { legs: 'stuck' } }, { weeksAgo: 2, verdicts: { legs: 'growing' } }]);
    // Too old, or not something the coach writes: unknown, never the last thing heard.
    for (const bad of ['2026-11-20', '2026-12-13', 'soon']) {
      await verdicts(bad);
      expect([(await coach()).body.verdictsAsOf, part('legs', (await coach()).body).verdict], bad).toEqual([null, null]);
    }
  });

  it('says whether recovery is known before anyone reads it as fine', async () => {
    expect((await coach()).recovery).toBe('unknown');
    for (let d = 0; d <= 6; d += 1) observe('resting_heart_rate', 55, START - d * DAY);
    expect((await coach()).recovery).toBe('fine');
    observe('resting_heart_rate', 90, START - 1000);
    observe('resting_heart_rate', 90, START - 2000);
    expect((await coach()).recovery).toBe('poor');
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
