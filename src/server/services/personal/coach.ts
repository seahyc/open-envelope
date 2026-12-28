/**
 * The person's training plan as the phone shows it. The plan itself (exercises, loads, reps) is
 * computed by the coach that writes it, with its own maths; this stores a proposal, turns it into
 * planned sessions when the person accepts it, and reads today's session back.
 *
 * Two keys in `fitness_profile`: `plan_draft` (proposed, inert) and `plan` (accepted). The dates that
 * count are the rows in `fitness_plan_sessions`; `plan` only adds what to do on each.
 */
import type Database from 'better-sqlite3';

const DAY_MS = 86_400_000;
/** Below this much sleep, today's session gets easier. */
export const SHORT_SLEEP_MINUTES = 360;
/** Resting heart rate this far above the person's own two-week median also does. */
export const RAISED_HEART_BPM = 7;
/** So does heart rate variability this far below the person's own two-week median. */
export const LOW_VARIABILITY = 0.75;
/** And the first session after this many days without one. */
export const LONG_BREAK_DAYS = 14;
const BASELINE_DAYS = 14;
const BASELINE_MIN_DAYS = 5;
export const PAIN_NOTE = 'If your knee or anything else hurts, stop and see a professional.';

export interface PlanExercise {
  exercise: string;
  sets: number;
  reps: number;
  /** Reps to leave in reserve. */
  rir: number;
  /** Null until the person has found their weight. */
  weightKg: number | null;
  /** One line: why this weight and these reps. */
  reason?: string;
  /** Each working set, when they are not all the same. */
  setTargets?: SetGoal[];
  /** Set when the weight went up: the same lift without the increase, for a day that should be easier. */
  held?: { reps: number; weightKg: number | null; setTargets?: SetGoal[] };
  /** Rest between sets, in seconds. */
  restS?: number;
  /** What was done last time: the day and its working sets. */
  last?: { date: string; sets: SetGoal[] };
  /** Other exercises that fill the same place today. */
  alternatives?: PlanExercise[];
}

export interface SetGoal {
  reps: number;
  weightKg: number | null;
}

export interface PlanSession {
  date: string;
  label: string;
  reason: string;
  /** The program day it came from, so the coach can bring its numbers up to date. */
  dayKey?: string;
  /** Exercises the person picked over their usual one, so refreshed numbers keep the pick. */
  chosen?: string[];
  /** The person asked for an easier day. */
  eased?: boolean;
  exercises: PlanExercise[];
}

export interface Plan {
  id: string;
  /** The program the week was planned from. */
  programId?: string;
  sessions: PlanSession[];
  acceptedAt?: number;
}

export interface CoachScope {
  memberId: string;
  householdId: string;
}

const isDate = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const whole = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

const isWeight = (value: unknown): value is number | null =>
  value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1000);

const goals = (value: unknown): SetGoal[] | undefined =>
  Array.isArray(value) && value.length >= 1 && value.length <= 10
    && value.every((g) => g && whole(g.reps, 1, 100) && isWeight(g.weightKg))
    ? value.map((g) => ({ reps: g.reps, weightKg: g.weightKg })) : undefined;

/** One exercise of a stored plan, or null when its numbers make no sense. Optional parts are dropped alone. */
function parseExercise(raw: unknown, nested = false): PlanExercise | null {
  const e = raw as Partial<PlanExercise> | null;
  if (!e || typeof e.exercise !== 'string' || !whole(e.sets, 1, 10) || !whole(e.reps, 1, 100) || !whole(e.rir, 0, 10)
    || !isWeight(e.weightKg)) return null;
  const out: PlanExercise = { exercise: e.exercise, sets: e.sets, reps: e.reps, rir: e.rir, weightKg: e.weightKg };
  if (typeof e.reason === 'string' && e.reason) out.reason = e.reason.slice(0, 300);
  if (whole(e.restS, 1, 3600)) out.restS = e.restS;
  const setTargets = goals(e.setTargets);
  if (setTargets?.length === e.sets) out.setTargets = setTargets;
  if (e.held && whole(e.held.reps, 1, 100) && isWeight(e.held.weightKg)) {
    const held = goals(e.held.setTargets);
    out.held = { reps: e.held.reps, weightKg: e.held.weightKg, ...(held?.length === e.sets ? { setTargets: held } : {}) };
  }
  const last = e.last && isDate(e.last.date) ? goals(e.last.sets) : undefined;
  if (last) out.last = { date: e.last!.date, sets: last };
  if (!nested && Array.isArray(e.alternatives)) {
    const others = e.alternatives.slice(0, 9).flatMap((a) => parseExercise(a, true) ?? []);
    if (others.length) out.alternatives = others;
  }
  return out;
}

/** A stored plan, or null when it is not one; bad entries are dropped rather than shown. */
export function parsePlan(json: string | undefined): Plan | null {
  if (!json) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  const plan = raw as Partial<Plan> | null;
  if (!plan || typeof plan.id !== 'string' || !Array.isArray(plan.sessions)) return null;
  const sessions = plan.sessions.flatMap((s) => {
    if (!s || !isDate(s.date) || !Array.isArray(s.exercises)) return [];
    const exercises = s.exercises.flatMap((e) => parseExercise(e) ?? []);
    return [{ date: s.date, label: String(s.label ?? ''), reason: String(s.reason ?? ''),
      ...(typeof s.dayKey === 'string' ? { dayKey: s.dayKey } : {}),
      ...(Array.isArray(s.chosen) && s.chosen.length ? { chosen: s.chosen.filter((c) => typeof c === 'string').slice(0, 40) } : {}),
      ...(s.eased === true ? { eased: true } : {}), exercises }];
  });
  return {
    id: plan.id, ...(typeof plan.programId === 'string' ? { programId: plan.programId } : {}),
    sessions, acceptedAt: plan.acceptedAt,
  };
}

function stored(db: Database.Database, memberId: string, key: 'plan' | 'plan_draft'): Plan | null {
  const row = db.prepare('SELECT value_json FROM fitness_profile WHERE member_id = ? AND key = ?')
    .get(memberId, key) as { value_json: string } | undefined;
  return parsePlan(row?.value_json);
}

export const localDay = (at: number, tzOffsetMinutes: number): string =>
  new Date(at + tzOffsetMinutes * 60_000).toISOString().slice(0, 10);

/**
 * Turn the proposal `id` into the plan. Only what is still ahead is planned, so accepting late never
 * creates missed sessions. Accepting the same proposal twice is fine.
 */
export function acceptPlan(
  db: Database.Database, who: CoachScope, id: string, by: string, now: number, tzOffsetMinutes: number,
): 'accepted' | 'stale' {
  return db.transaction(() => {
    if (stored(db, who.memberId, 'plan')?.id === id) return 'accepted';
    const draft = stored(db, who.memberId, 'plan_draft');
    const today = localDay(now, tzOffsetMinutes);
    const sessions = draft?.sessions.filter((s) => s.date >= today) ?? [];
    if (!draft || draft.id !== id || sessions.length === 0) return 'stale';
    db.prepare('DELETE FROM fitness_plan_sessions WHERE member_id = ? AND planned_on >= ?').run(who.memberId, today);
    const insert = db.prepare(`
      INSERT OR REPLACE INTO fitness_plan_sessions (household_id, member_id, planned_on, label, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const s of sessions) insert.run(who.householdId, who.memberId, s.date, s.label.slice(0, 200), now, by);
    db.prepare(`
      INSERT INTO fitness_profile (household_id, member_id, key, value_json, updated_at, updated_by)
      VALUES (?, ?, 'plan', ?, ?, ?)
      ON CONFLICT(member_id, key) DO UPDATE SET value_json = excluded.value_json,
        updated_at = excluded.updated_at, updated_by = excluded.updated_by
    `).run(who.householdId, who.memberId, JSON.stringify({ ...draft, sessions, acceptedAt: now }), now, by);
    db.prepare("DELETE FROM fitness_profile WHERE member_id = ? AND key = 'plan_draft'").run(who.memberId);
    return 'accepted';
  })();
}

/** The week on show: a proposal while it has something ahead, else the accepted plan. */
function onShow(db: Database.Database, memberId: string, today: string): { key: 'plan' | 'plan_draft'; week: Plan } | null {
  const draft = stored(db, memberId, 'plan_draft');
  if (draft?.sessions.some((s) => s.date >= today)) return { key: 'plan_draft', week: draft };
  const plan = stored(db, memberId, 'plan');
  return plan && { key: 'plan', week: plan };
}

export type SessionChange =
  | { date: string; swap: { exercise: string; with: string } }
  | { date: string; ease: boolean }
  | { date: string; moveTo: string };

/** A change request as it arrives, or null when it is not exactly one of the three. */
export function parseSessionChange(body: unknown): SessionChange | null {
  const b = body as { date?: unknown; swap?: { exercise?: unknown; with?: unknown }; ease?: unknown; moveTo?: unknown } | null;
  if (!b || !isDate(b.date)) return null;
  if ([b.swap, b.ease, b.moveTo].filter((v) => v !== undefined).length !== 1) return null;
  if (typeof b.ease === 'boolean') return { date: b.date, ease: b.ease };
  if (isDate(b.moveTo)) return { date: b.date, moveTo: b.moveTo };
  if (typeof b.swap?.exercise === 'string' && typeof b.swap.with === 'string') {
    return { date: b.date, swap: { exercise: b.swap.exercise, with: b.swap.with } };
  }
  return null;
}

/**
 * Change one planned session: do another of its listed exercises, make it easier, or do it on another day.
 * The program itself stays as it is. Asking twice for the same thing is fine, so a retry is safe.
 */
export function changeSession(
  db: Database.Database, who: CoachScope, change: SessionChange, by: string, now: number, tzOffsetMinutes: number,
): 'changed' | 'no_session' | 'no_such_exercise' | 'day_taken' | 'past_day' {
  return db.transaction(() => {
    const today = localDay(now, tzOffsetMinutes);
    const shown = onShow(db, who.memberId, today);
    const session = shown?.week.sessions.find((s) => s.date === change.date);
    if (!shown || !session) {
      const moved = 'moveTo' in change && shown?.week.sessions.some((s) => s.date === change.moveTo);
      return moved ? 'changed' : 'no_session';
    }
    if ('swap' in change) {
      const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
      const { exercise, with: wanted } = change.swap;
      const at = session.exercises.findIndex((e) => [e, ...(e.alternatives ?? [])].some((c) => same(c.exercise, exercise))
        && [e, ...(e.alternatives ?? [])].some((c) => same(c.exercise, wanted)));
      if (at < 0) return 'no_such_exercise';
      const { alternatives = [], ...first } = session.exercises[at]!;
      const other = alternatives.find((a) => same(a.exercise, wanted));
      if (other) {
        session.exercises[at] = { ...other, alternatives: [first, ...alternatives.filter((a) => a !== other)] };
      }
      const names = [first, ...alternatives].map((c) => c.exercise.toLowerCase());
      session.chosen = [...(session.chosen ?? []).filter((c) => !names.includes(c)), wanted.toLowerCase()];
    } else if ('ease' in change) {
      session.eased = change.ease;
    } else {
      if (change.moveTo < today) return 'past_day';
      if (change.moveTo !== change.date && shown.week.sessions.some((s) => s.date === change.moveTo)) return 'day_taken';
      session.date = change.moveTo;
      shown.week.sessions.sort((a, b) => a.date.localeCompare(b.date));
      if (shown.key === 'plan') {
        const planned = db.prepare('SELECT 1 FROM fitness_plan_sessions WHERE member_id = ? AND planned_on = ?');
        if (change.moveTo !== change.date && planned.get(who.memberId, change.moveTo)) return 'day_taken';
        db.prepare('UPDATE fitness_plan_sessions SET planned_on = ?, updated_at = ?, updated_by = ? WHERE member_id = ? AND planned_on = ?')
          .run(change.moveTo, now, by, who.memberId, change.date);
      }
    }
    db.prepare('UPDATE fitness_profile SET value_json = ?, updated_at = ?, updated_by = ? WHERE member_id = ? AND key = ?')
      .run(JSON.stringify(shown.week), now, by, who.memberId, shown.key);
    return 'changed';
  })();
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length / 2;
  return sorted.length % 2 ? sorted[Math.floor(mid)]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/** Today's reading beside the person's own recent days; null without today's or without enough days before it. */
function againstUsual(
  db: Database.Database, memberId: string, kind: string, now: number, tzOffsetMinutes: number,
): { today: number; usual: number } | null {
  const rows = db.prepare(`
    SELECT observed_at, value FROM personal_observations
    WHERE member_id = ? AND kind = ? AND observed_at >= ? AND observed_at <= ? AND value IS NOT NULL ORDER BY observed_at
  `).all(memberId, kind, now - (BASELINE_DAYS + 1) * DAY_MS, now) as Array<{ observed_at: number; value: number }>;
  const byDay = new Map<string, number[]>();
  for (const r of rows) {
    const d = localDay(r.observed_at, tzOffsetMinutes);
    byDay.set(d, [...(byDay.get(d) ?? []), r.value]);
  }
  const today = byDay.get(localDay(now, tzOffsetMinutes));
  byDay.delete(localDay(now, tzOffsetMinutes));
  if (!today || byDay.size < BASELINE_MIN_DAYS) return null;
  return { today: median(today), usual: median([...byDay.values()].map(median)) };
}

/** Why today should be easier. Unknown values give no reason: nothing is guessed. */
function easierBecause(
  db: Database.Database, memberId: string, sleepMinutes: number | null, now: number, tzOffsetMinutes: number,
): string[] {
  const reasons: string[] = [];
  if (sleepMinutes !== null && sleepMinutes < SHORT_SLEEP_MINUTES) reasons.push('short sleep');
  const heart = againstUsual(db, memberId, 'resting_heart_rate', now, tzOffsetMinutes);
  if (heart && heart.today - heart.usual >= RAISED_HEART_BPM) reasons.push('resting heart rate above your usual');
  const variability = againstUsual(db, memberId, 'hrv_sdnn', now, tzOffsetMinutes);
  if (variability && variability.today <= variability.usual * LOW_VARIABILITY) reasons.push('heart rate variability below your usual');
  const today = localDay(now, tzOffsetMinutes);
  const last = db.prepare(`
    SELECT MAX(d) AS d FROM (
      SELECT MAX(performed_on) AS d FROM fitness_sets WHERE member_id = @memberId AND performed_on < @today
      UNION ALL SELECT MAX(date((started_at + @offset) / 1000, 'unixepoch')) FROM fitness_workouts
        WHERE member_id = @memberId AND activity LIKE '%strength%' AND date((started_at + @offset) / 1000, 'unixepoch') < @today
    )
  `).get({ memberId, today, offset: tzOffsetMinutes * 60_000 }) as { d: string | null };
  const away = last.d === null ? 0 : Math.round((Date.parse(today) - Date.parse(last.d)) / DAY_MS);
  if (away >= LONG_BREAK_DAYS) reasons.push(`${away} days since your last session`);
  return reasons;
}

/** One set fewer, more in reserve, and no increase in weight. Never more weight or sets. */
function eased(e: PlanExercise, because: string): PlanExercise {
  const base = e.held ? { ...e, ...e.held, setTargets: e.held.setTargets } : e;
  const sets = Math.max(1, e.sets - 1);
  return {
    ...base,
    held: undefined,
    sets,
    rir: Math.min(10, e.rir + 1),
    setTargets: base.setTargets?.slice(0, sets),
    ...(e.reason ? { reason: `Easier for ${because}: ${e.held ? 'the increase waits' : 'same weight'}${sets < e.sets ? ', one set fewer' : ''}.` } : {}),
    alternatives: e.alternatives?.map((a) => eased(a, because)),
  };
}

/** What the phone needs: `held` is only for working out an easier day, and every exercise lists its sets done. */
function shown({ held: _held, alternatives, ...e }: PlanExercise) {
  return alternatives ? { ...e, alternatives: alternatives.map(({ held: _other, ...a }) => ({ ...a, logged: [] })) } : e;
}

/** Doing an alternative puts it in the exercise's place for the day. */
function chosen(e: PlanExercise, done: Set<string>): PlanExercise {
  const { alternatives = [], ...first } = e;
  if (done.has(e.exercise.toLowerCase())) return e;
  const other = alternatives.find((a) => done.has(a.exercise.toLowerCase()));
  return other ? { ...other, alternatives: [first, ...alternatives.filter((a) => a !== other)] } : e;
}

export function coachView(
  db: Database.Database, memberId: string, sleepMinutes: number | null, now: number, tzOffsetMinutes: number,
) {
  const today = localDay(now, tzOffsetMinutes);
  const plan = stored(db, memberId, 'plan');
  const draft = stored(db, memberId, 'plan_draft');
  const planned = db.prepare(`
    SELECT planned_on, label FROM fitness_plan_sessions WHERE member_id = ? AND planned_on >= ? ORDER BY planned_on LIMIT 14
  `).all(memberId, today) as Array<{ planned_on: string; label: string | null }>;
  // A proposal is shown while it still has something ahead of it.
  const proposed = draft?.sessions.filter((s) => s.date >= today) ?? [];
  const status = proposed.length ? 'draft' : planned.length ? 'active' : 'none';
  const measured = easierBecause(db, memberId, sleepMinutes, now, tzOffsetMinutes);

  const sets = db.prepare(`
    SELECT exercise, weight_kg, reps, source, source_ref FROM fitness_sets
    WHERE member_id = ? AND performed_on = ? AND kind = 'working' ORDER BY COALESCE(performed_at, created_at), created_at, rowid
  `).all(memberId, today) as Array<{ exercise: string; weight_kg: number; reps: number; source: string; source_ref: string | null }>;
  const midnight = Math.floor((now + tzOffsetMinutes * 60_000) / DAY_MS) * DAY_MS - tzOffsetMinutes * 60_000;
  const workouts = (db.prepare(`
    SELECT activity, started_at, ended_at FROM fitness_workouts WHERE member_id = ? ORDER BY started_at DESC LIMIT 3
  `).all(memberId) as Array<{ activity: string; started_at: number; ended_at: number | null }>).map((w) => ({
    activity: w.activity, startedAt: w.started_at,
    minutes: w.ended_at ? Math.round((w.ended_at - w.started_at) / 60_000) : null,
  }));

  // Today's proposal shows before it is accepted, so there is something to look at and agree to.
  const detail = status === 'draft'
    ? proposed.find((s) => s.date === today)
    : planned[0]?.planned_on === today
      ? plan?.sessions.find((s) => s.date === today) ?? { date: today, label: planned[0].label ?? 'Training', reason: '', exercises: [] }
      : undefined;
  const reasons = detail && 'eased' in detail && detail.eased ? [...measured, 'your request'] : measured;
  const done = new Set(sets.map((s) => s.exercise));
  const because = reasons.join(' and ');
  const session = detail && {
    date: detail.date,
    label: detail.label,
    reason: detail.reason,
    exercises: detail.exercises.map((e) => chosen(reasons.length ? eased(e, because) : e, done)).map((e) => ({
      ...shown(e),
      logged: sets.filter((s) => s.exercise === e.exercise.toLowerCase()).map((s) => ({
        weightKg: s.weight_kg, reps: s.reps, key: s.source === 'companion' ? s.source_ref : null,
      })),
    })),
  };

  const heard = db.prepare(`
    SELECT MAX(at) AS at FROM (
      SELECT MAX(received_at) AS at FROM location_points WHERE member_id = ?
      UNION ALL SELECT MAX(received_at) FROM personal_observations WHERE member_id = ?
      UNION ALL SELECT MAX(last_seen_at) FROM phone_devices WHERE member_id = ?
    )
  `).get(memberId, memberId, memberId) as { at: number | null };

  return {
    status,
    draftId: status === 'draft' ? draft!.id : null,
    session: session ?? null,
    upcoming: (status === 'draft'
      ? proposed.map((s) => ({ date: s.date, label: s.label }))
      : planned.map((p) => ({ date: p.planned_on, label: p.label ?? 'Training' }))
    ).filter((s) => s.date > today).slice(0, 6),
    /** Sets logged or any recorded workout today. */
    trained: sets.length > 0 || workouts.some((w) => w.startedAt >= midnight),
    easier: reasons,
    workouts,
    lastHeardAt: heard.at,
    painNote: PAIN_NOTE,
  };
}
