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
}

export interface PlanSession {
  date: string;
  label: string;
  reason: string;
  exercises: PlanExercise[];
}

export interface Plan {
  id: string;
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
    const exercises = s.exercises.filter((e) => e && typeof e.exercise === 'string' && whole(e.sets, 1, 10)
      && whole(e.reps, 1, 100) && whole(e.rir, 0, 10)
      && (e.weightKg === null || (typeof e.weightKg === 'number' && e.weightKg >= 0 && e.weightKg <= 1000)));
    return [{ date: s.date, label: String(s.label ?? ''), reason: String(s.reason ?? ''), exercises }];
  });
  return { id: plan.id, sessions, acceptedAt: plan.acceptedAt };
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
    `).run(who.householdId, who.memberId, JSON.stringify({ id, sessions, acceptedAt: now }), now, by);
    db.prepare("DELETE FROM fitness_profile WHERE member_id = ? AND key = 'plan_draft'").run(who.memberId);
    return 'accepted';
  })();
}

/** Why today should be easier. Unknown values give no reason: nothing is guessed. */
function easierBecause(
  db: Database.Database, memberId: string, sleepMinutes: number | null, now: number, tzOffsetMinutes: number,
): string[] {
  const reasons: string[] = [];
  if (sleepMinutes !== null && sleepMinutes < SHORT_SLEEP_MINUTES) reasons.push('short sleep');
  const rows = db.prepare(`
    SELECT observed_at, value FROM personal_observations
    WHERE member_id = ? AND kind = 'resting_heart_rate' AND observed_at >= ? AND value IS NOT NULL ORDER BY observed_at
  `).all(memberId, now - (BASELINE_DAYS + 1) * DAY_MS) as Array<{ observed_at: number; value: number }>;
  const byDay = new Map(rows.map((r) => [localDay(r.observed_at, tzOffsetMinutes), r.value]));
  const today = byDay.get(localDay(now, tzOffsetMinutes));
  byDay.delete(localDay(now, tzOffsetMinutes));
  const before = [...byDay.values()].sort((a, b) => a - b);
  if (today !== undefined && before.length >= BASELINE_MIN_DAYS) {
    const mid = before.length / 2;
    const median = before.length % 2 ? before[Math.floor(mid)]! : (before[mid - 1]! + before[mid]!) / 2;
    if (today - median >= RAISED_HEART_BPM) reasons.push('resting heart rate above your usual');
  }
  return reasons;
}

/** Fewer sets and more in reserve. Never more weight, reps or sets. */
const eased = (e: PlanExercise): PlanExercise => ({ ...e, sets: Math.max(1, e.sets - 1), rir: e.rir + 1 });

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
  const reasons = easierBecause(db, memberId, sleepMinutes, now, tzOffsetMinutes);

  const sets = db.prepare(`
    SELECT exercise, weight_kg, reps, source, source_ref FROM fitness_sets
    WHERE member_id = ? AND performed_on = ? ORDER BY COALESCE(performed_at, created_at), created_at, rowid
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
  const session = detail && {
    date: detail.date,
    label: detail.label,
    reason: detail.reason,
    exercises: (reasons.length ? detail.exercises.map(eased) : detail.exercises).map((e) => ({
      ...e,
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
