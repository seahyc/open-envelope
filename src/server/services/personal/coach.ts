/**
 * The person's training plan as the phone shows it. The plan itself (exercises, loads, reps) is
 * computed by the coach that writes it, with its own maths; this stores a proposal, turns it into
 * planned sessions when the person accepts it, and reads today's session back.
 *
 * Two keys in `fitness_profile`: `plan_draft` (proposed, inert) and `plan` (accepted). The dates that
 * count are the rows in `fitness_plan_sessions`; `plan` only adds what to do on each.
 */
import type Database from 'better-sqlite3';
import { bodyView, drawing, type Drawn } from './body-view.js';
import { weeklySets } from './muscles.js';
import { parseDays, type ProgramDay } from './program.js';

const DAY_MS = 86_400_000;
/** Below this much sleep, today's session gets easier. */
export const SHORT_SLEEP_MINUTES = 360;
/** Resting heart rate this far above the person's own two-week median also does. */
export const RAISED_HEART_BPM = 7;
/** So does heart rate variability this far below the person's own two-week median. */
export const LOW_VARIABILITY = 0.75;
/** And the first session after this many days without one. */
export const LONG_BREAK_DAYS = 14;
/** Under this many days off, the first week back keeps about half to two thirds of the sets. From it on, the
 * longer-break rule (about 10% lighter, from the coach that writes the plan) stands alone. */
export const RETURN_BREAK_MAX_DAYS = 90;
/** Still the first week back while the return session is fewer than this many days ago. */
export const BACK_WINDOW_DAYS = 7;
/** Share of working sets kept on a short-sleep or low day, and on the first week back. Rounded, at least one. */
export const EASY_SHARE = 0.75;
export const BACK_SHARE = 0.6;
const BASELINE_DAYS = 14;
const BASELINE_MIN_DAYS = 5;
export const PAIN_NOTE = 'If your knee or anything else hurts, stop and see a professional.';

/**
 * What the weight of an exercise means. `added` is weight to lift, so more is harder. `assistance` is how much
 * a machine takes off, so less is harder; at 0 there is no help, and below 0 it is weight added to the body.
 */
export type Load = 'added' | 'assistance';
/** The most weight added to an exercise that began with help. */
export const MAX_ADDED_PAST_HELP = 200;

export function assistedExercises(db: Database.Database, memberId: string): Set<string> {
  const rows = db.prepare("SELECT exercise FROM fitness_exercises WHERE member_id = ? AND load = 'assistance'")
    .all(memberId) as Array<{ exercise: string }>;
  return new Set(rows.map((r) => r.exercise));
}

export interface PlanExercise {
  exercise: string;
  sets: number;
  reps: number;
  /** A hold: seconds for each set. `reps` is then 1. */
  durationS?: number;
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
  durationS?: number;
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
  /** Something short for any day. Optional: never planned, never missed, and doing it does not make a training day. */
  daily?: { label: string; reason: string; exercises: PlanExercise[] };
  /** Days that are not in the program but belong to its weeks, so the coach can plan them again. */
  extra?: ProgramDay[];
  /** An easy week: half the sets, same weights. Nothing makes its sessions easier still. */
  easy?: boolean;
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
  value === null || (typeof value === 'number' && Number.isFinite(value) && value >= -MAX_ADDED_PAST_HELP && value <= 1000);
const isHold = (value: unknown): value is number => whole(value, 1, 3600);

const goals = (value: unknown): SetGoal[] | undefined =>
  Array.isArray(value) && value.length >= 1 && value.length <= 10
    && value.every((g) => g && whole(g.reps, 1, 100) && isWeight(g.weightKg))
    ? value.map((g) => ({ reps: g.reps, weightKg: g.weightKg, ...(isHold(g.durationS) ? { durationS: g.durationS } : {}) })) : undefined;

/** One exercise of a stored plan, or null when its numbers make no sense. Optional parts are dropped alone. */
function parseExercise(raw: unknown, nested = false): PlanExercise | null {
  const e = raw as Partial<PlanExercise> | null;
  if (!e || typeof e.exercise !== 'string' || !whole(e.sets, 1, 10) || !whole(e.reps, 1, 100) || !whole(e.rir, 0, 10)
    || !isWeight(e.weightKg)) return null;
  const out: PlanExercise = { exercise: e.exercise, sets: e.sets, reps: e.reps, rir: e.rir, weightKg: e.weightKg };
  if (typeof e.reason === 'string' && e.reason) out.reason = e.reason.slice(0, 300);
  if (isHold(e.durationS)) out.durationS = e.durationS;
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
  const daily = plan.daily && Array.isArray(plan.daily.exercises)
    ? { label: String(plan.daily.label ?? ''), reason: String(plan.daily.reason ?? ''), exercises: plan.daily.exercises.flatMap((e) => parseExercise(e) ?? []) }
    : undefined;
  let extra: ProgramDay[] | undefined;
  try {
    if (Array.isArray(plan.extra) && plan.extra.length) extra = parseDays(plan.extra);
  } catch {
    // Not days: the week itself still stands.
  }
  return {
    id: plan.id, ...(typeof plan.programId === 'string' ? { programId: plan.programId } : {}),
    sessions, ...(daily?.exercises.length ? { daily } : {}), ...(extra ? { extra } : {}),
    ...(plan.easy === true ? { easy: true } : {}), acceptedAt: plan.acceptedAt,
  };
}

function stored(db: Database.Database, memberId: string, key: 'plan' | 'plan_draft'): Plan | null {
  const row = db.prepare('SELECT value_json FROM fitness_profile WHERE member_id = ? AND key = ?')
    .get(memberId, key) as { value_json: string } | undefined;
  return parsePlan(row?.value_json);
}

/**
 * The week as it stands on `today`. A lifting session that was not done is next on the days left, in the program's
 * order, so a missed day moves the sessions and skips none. Days from `extra` are not lifting: one gives its day to a
 * session that is late, and never takes one. What finds no day comes first in the next week. A session is done on the
 * day a set was logged in it.
 */
function rolled(db: Database.Database, memberId: string, week: Plan, today: string): Plan {
  const extras = new Set(week.extra?.map((d) => d.key));
  const lifting = (s: PlanSession) => !(s.dayKey && extras.has(s.dayKey));
  const first = week.sessions.map((s) => s.date).sort()[0];
  if (!first || first > today) return week;
  const doneOn = new Map((db.prepare(`
    SELECT session, MIN(performed_on) AS day FROM fitness_sets
    WHERE member_id = ? AND performed_on BETWEEN ? AND ? AND kind = 'working' AND session IS NOT NULL GROUP BY session
  `).all(memberId, first, today) as Array<{ session: string; day: string }>).map((r) => [r.session, r.day]));
  const done = week.sessions.flatMap((s) => (doneOn.has(s.label) ? [{ ...s, date: doneOn.get(s.label)! }] : []));
  const waiting = week.sessions.filter((s) => lifting(s) && !doneOn.has(s.label));
  if (!waiting.some((s) => s.date < today) && done.every((s) => week.sessions.some((w) => w.label === s.label && w.date === s.date))) return week;
  const sessions: PlanSession[] = [...done];
  for (const day of week.sessions.filter((s) => s.date >= today && !done.some((d) => d.date === s.date || d.label === s.label && !lifting(s)))) {
    const next = lifting(day) || (waiting[0] && waiting[0].date < day.date) ? waiting.shift() : day;
    if (next) sessions.push(next.date < day.date ? { ...next, date: day.date, reason: late(next.reason) } : { ...next, date: day.date });
  }
  return { ...week, sessions: sessions.sort((a, b) => a.date.localeCompare(b.date)) };
}

const LATE = 'Next in your program, as an earlier day was missed. ';
const late = (reason: string): string => (reason.startsWith(LATE) ? reason : LATE + reason);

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
    const today = localDay(now, tzOffsetMinutes);
    const draft = shownWeek(db, who.memberId, 'plan_draft', today);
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

function shownWeek(db: Database.Database, memberId: string, key: 'plan' | 'plan_draft', today: string): Plan | null {
  const week = stored(db, memberId, key);
  return week && rolled(db, memberId, week, today);
}

/** The name of the session `exercise` belongs to on `day`, which is how a session counts as done. */
export function sessionOn(db: Database.Database, memberId: string, day: string, exercise: string): string | null {
  const session = onShow(db, memberId, day)?.week.sessions.find((s) => s.date === day);
  return session?.exercises.some((e) => [e, ...(e.alternatives ?? [])].some((c) => c.exercise.toLowerCase() === exercise)) ? session.label : null;
}

/** The week on show: a proposal while it has something ahead, else the accepted plan. */
function onShow(db: Database.Database, memberId: string, today: string): { key: 'plan' | 'plan_draft'; week: Plan } | null {
  const draft = shownWeek(db, memberId, 'plan_draft', today);
  if (draft?.sessions.some((s) => s.date >= today)) return { key: 'plan_draft', week: draft };
  const plan = shownWeek(db, memberId, 'plan', today);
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

/** Why today should be easier, and whether anything was measured at all. Unknown values give no reason: nothing is guessed.
 * `share` is the share of working sets to keep: the first week back keeps fewer than a low day; past 90 days off the
 * longer-break rule stands as it was ('fewer': one set fewer). The strongest reduction wins; two never stack. */
function easierBecause(
  db: Database.Database, memberId: string, sleepMinutes: number | null, now: number, tzOffsetMinutes: number,
): { reasons: string[]; recovery: 'poor' | 'fine' | 'unknown'; share: number | 'fewer' | null } {
  const reasons: string[] = [];
  if (sleepMinutes !== null && sleepMinutes < SHORT_SLEEP_MINUTES) reasons.push('short sleep');
  const heart = againstUsual(db, memberId, 'resting_heart_rate', now, tzOffsetMinutes);
  if (heart && heart.today - heart.usual >= RAISED_HEART_BPM) reasons.push('resting heart rate above your usual');
  const variability = againstUsual(db, memberId, 'hrv_sdnn', now, tzOffsetMinutes);
  if (variability && variability.today <= variability.usual * LOW_VARIABILITY) reasons.push('heart rate variability below your usual');
  // Time away is a reason of its own, and says nothing about recovery.
  const recovery = reasons.length ? 'poor' : sleepMinutes !== null || heart || variability ? 'fine' : 'unknown';
  const today = localDay(now, tzOffsetMinutes);
  const days = db.prepare(`
    SELECT DISTINCT d FROM (
      SELECT performed_on AS d FROM fitness_sets WHERE member_id = @memberId AND performed_on < @today AND kind != 'mobility'
      UNION ALL SELECT date((started_at + @offset) / 1000, 'unixepoch') FROM fitness_workouts
        WHERE member_id = @memberId AND activity LIKE '%strength%' AND date((started_at + @offset) / 1000, 'unixepoch') < @today
    ) ORDER BY d DESC LIMIT ${BACK_WINDOW_DAYS + 1}
  `).all({ memberId, today, offset: tzOffsetMinutes * 60_000 }) as Array<{ d: string }>;
  const between = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
  const away = days[0] ? between(days[0].d, today) : 0;
  // The break that ended within the last few days, if any: every session of the first week back counts.
  const ended = days.flatMap(({ d }, i) => (days[i + 1] && between(d, today) < BACK_WINDOW_DAYS ? [between(days[i + 1]!.d, d)] : []))
    .find((gap) => gap >= LONG_BREAK_DAYS);
  let share: number | 'fewer' | null = null;
  if (away >= LONG_BREAK_DAYS) {
    if (away < RETURN_BREAK_MAX_DAYS) {
      reasons.push(`first week back after ${away} days off`);
      share = BACK_SHARE;
    } else {
      reasons.push(`${away} days since your last session`);
      share = 'fewer';
    }
  } else if (ended !== undefined && ended < RETURN_BREAK_MAX_DAYS) {
    reasons.push(`first week back after ${ended} days off`);
    share = BACK_SHARE;
  }
  return { reasons, recovery, share };
}

/** About a tenth more help, to the next 2.5 kg. Weight already added to the body stays. */
const moreHelp = (kg: number | null): number | null =>
  kg === null || kg < 0 ? kg : kg === 0 ? 5 : Math.ceil((kg * 1.1) / 2.5 - 1e-9) * 2.5;

/** A share of the working sets (rounded, at least one), more in reserve, and no increase in weight; with a machine's
 * help, more of it. 'fewer' is the longer-break rule as it was: one set fewer. Never harder. */
function eased(e: PlanExercise, because: string, assisted: Set<string>, keep: number | 'fewer'): PlanExercise {
  const planned = e.held ? { ...e, ...e.held, setTargets: e.held.setTargets } : e;
  const helped = assisted.has(e.exercise.toLowerCase());
  const base = helped
    ? { ...planned, weightKg: moreHelp(planned.weightKg), setTargets: planned.setTargets?.map((s) => ({ ...s, weightKg: moreHelp(s.weightKg) })) }
    : planned;
  const more = helped && [base, ...(base.setTargets ?? [])].some((s, i) => s.weightKg !== [planned, ...(planned.setTargets ?? [])][i]!.weightKg);
  const change = more ? 'more help' : e.held ? 'the increase waits' : e.durationS ? 'same hold' : 'same weight';
  const sets = keep === 'fewer' ? Math.max(1, e.sets - 1) : Math.max(1, Math.round(e.sets * keep));
  const cut = keep === 'fewer' ? (sets < e.sets ? ', one set fewer' : '') : sets < e.sets ? `, ${sets} of ${e.sets} sets` : '';
  return {
    ...base,
    held: undefined,
    sets,
    rir: Math.min(10, e.rir + 1),
    setTargets: base.setTargets?.slice(0, sets),
    ...(e.reason ? { reason: `Easier for ${because}: ${change}${cut}.` } : {}),
    alternatives: e.alternatives?.map((a) => eased(a, because, assisted, keep)),
  };
}

/** What the phone needs: `held` is only for working out an easier day, and every exercise lists its sets done. */
function shown({ held: _held, alternatives, ...e }: PlanExercise, assisted: Set<string>, draw: (exercise: string) => Drawn) {
  const load = (name: string): { load?: Load } => (assisted.has(name.toLowerCase()) ? { load: 'assistance' } : {});
  return {
    ...e, ...load(e.exercise), ...draw(e.exercise),
    ...(alternatives ? { alternatives: alternatives.map(({ held: _other, ...a }) => ({ ...a, ...load(a.exercise), ...draw(a.exercise), logged: [] })) } : {}),
  };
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
  const plan = shownWeek(db, memberId, 'plan', today);
  const draft = shownWeek(db, memberId, 'plan_draft', today);
  const planned = db.prepare(`
    SELECT planned_on, label FROM fitness_plan_sessions WHERE member_id = ? AND planned_on >= ? ORDER BY planned_on LIMIT 14
  `).all(memberId, today) as Array<{ planned_on: string; label: string | null }>;
  // A proposal is shown while it still has something ahead of it.
  const proposed = draft?.sessions.filter((s) => s.date >= today) ?? [];
  const status = proposed.length ? 'draft' : planned.length ? 'active' : 'none';
  const { reasons: found, recovery, share } = easierBecause(db, memberId, sleepMinutes, now, tzOffsetMinutes);

  const sets = db.prepare(`
    SELECT exercise, weight_kg, reps, duration_s, rir, source, source_ref FROM fitness_sets
    WHERE member_id = ? AND performed_on = ? AND kind = 'working' ORDER BY COALESCE(performed_at, created_at), created_at, rowid
  `).all(memberId, today) as Array<{ exercise: string; weight_kg: number; reps: number; duration_s: number | null; rir: number | null; source: string; source_ref: string | null }>;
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
  const easyWeek = (status === 'draft' ? draft : plan)?.easy === true;
  const reasons = easyWeek ? [] : detail && 'eased' in detail && detail.eased ? [...found, 'your request'] : found;
  const done = new Set(sets.map((s) => s.exercise));
  const assisted = assistedExercises(db, memberId);
  const draw = drawing(db, memberId);
  const because = reasons.join(' and ');
  const keep = reasons.length ? share ?? EASY_SHARE : null;
  const session = detail && {
    date: detail.date,
    label: detail.label,
    reason: detail.reason,
    exercises: detail.exercises.map((e) => chosen(keep === null ? e : eased(e, because, assisted, keep), done)).map((e) => ({
      ...shown(e, assisted, draw),
      logged: sets.filter((s) => s.exercise === e.exercise.toLowerCase()).map((s) => ({
        weightKg: s.weight_kg, reps: s.reps, ...(s.duration_s === null ? {} : { durationS: s.duration_s }),
        ...(s.rir === null ? {} : { rir: s.rir }), key: s.source === 'companion' ? s.source_ref : null,
      })),
    })),
  };

  const daily = (status === 'draft' ? draft : plan)?.daily;
  const stretched = db.prepare("SELECT 1 FROM fitness_sets WHERE member_id = ? AND performed_on = ? AND kind = 'mobility'").get(memberId, today);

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
    /** The week shown is an easy one: half the sets, same weights. */
    easyWeek,
    session: session ?? null,
    /** Optional, on any day: it changes neither `session` nor `trained`. */
    daily: daily ? { ...daily, exercises: daily.exercises.map((e) => ({ ...shown(e, assisted, draw), logged: [] })), done: Boolean(stretched) } : null,
    upcoming: (status === 'draft'
      ? proposed.map((s) => ({ date: s.date, label: s.label }))
      : planned.map((p) => ({ date: p.planned_on, label: plan?.sessions.find((s) => s.date === p.planned_on)?.label ?? p.label ?? 'Training' }))
    ).filter((s) => s.date > today).slice(0, 6),
    /** Sets logged or any recorded workout today. */
    trained: sets.length > 0 || workouts.some((w) => w.startedAt >= midnight),
    easier: reasons,
    /** `unknown` without a reading today: never a reason to do more. */
    recovery,
    /** Hard sets for each muscle, this week and on average. */
    muscles: weeklySets(db, memberId, today),
    /** The same training as a body to look at. */
    body: bodyView(db, memberId, today),
    workouts,
    lastHeardAt: heard.at,
    painNote: PAIN_NOTE,
  };
}
