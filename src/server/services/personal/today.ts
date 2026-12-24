import type Database from 'better-sqlite3';
import { haversineMeters } from '../context/place-visits.js';
import { coachView } from './coach.js';
import { presenceFrom, type LatestPoint, type PresenceState } from './presence.js';
import type { SharingService } from './sharing.js';

/** The reader name under which a person shares with the rest of their household. */
export const HOUSEHOLD_READER = 'household';
const HOUR = 3_600_000;

export interface Money {
  month: string;
  spentCents: number;
  inCents: number;
  currency: string;
  runwayMonths: number | null;
  asOf: number | null;
}

export interface TodayDeps {
  db: Database.Database;
  sharing: SharingService;
  now: number;
  tzOffsetMinutes: number;
  homeFor: (memberId: string) => { lat: number; lng: number } | null;
  /** Household money, only ever for the household owner. */
  money: (householdId: string) => Money | null;
}

function latestPoint(db: Database.Database, memberId: string): LatestPoint | undefined {
  return db.prepare(`
    SELECT lat, lng, recorded_at, raw_json FROM location_points WHERE member_id = ? ORDER BY recorded_at DESC LIMIT 1
  `).get(memberId) as LatestPoint | undefined;
}

function where(deps: TodayDeps, memberId: string) {
  const point = latestPoint(deps.db, memberId);
  const { state } = presenceFrom(deps.db, memberId, point, deps.homeFor(memberId), deps.now);
  const visit = point && deps.db.prepare(`
    SELECT lat, lng, place_name FROM place_visits
    WHERE member_id = ? AND place_name IS NOT NULL ORDER BY left_at DESC LIMIT 1
  `).get(memberId) as { lat: number; lng: number; place_name: string } | undefined;
  return {
    state,
    placeName: visit && haversineMeters(visit, point) <= 200 ? visit.place_name : null,
    asOf: point?.recorded_at ?? null,
  };
}

function body(deps: TodayDeps, memberId: string) {
  const offset = deps.tzOffsetMinutes * 60_000;
  const midnight = Math.floor((deps.now + offset) / (24 * HOUR)) * 24 * HOUR - offset;
  const rows = deps.db.prepare(`
    SELECT kind, value, observed_at, ended_at, source, received_at, original FROM personal_observations
    WHERE member_id = ? AND observed_at >= ? ORDER BY observed_at
  `).all(memberId, midnight - 12 * HOUR) as Array<{
    kind: string; value: number | null; observed_at: number; ended_at: number | null; source: string; received_at: number;
  }>;
  const today = rows.filter((r) => r.observed_at >= midnight);
  const steps = today.filter((r) => r.kind === 'steps');
  // Last night: time asleep in stages that ended today. Two sources can record one night, so overlaps count once.
  const asleep = rows
    .filter((r) => /^sleep_(core|deep|rem|asleep)$/.test(r.kind) && r.ended_at !== null && r.ended_at >= midnight)
    .map((r) => [r.observed_at, r.ended_at as number] as const);
  let sleptMs = 0;
  let until = 0;
  for (const [from, to] of asleep) {
    sleptMs += Math.max(0, to - Math.max(from, until));
    until = Math.max(until, to);
  }
  const workouts = deps.db.prepare(`
    SELECT activity, started_at, ended_at FROM fitness_workouts WHERE member_id = ? AND started_at >= ? ORDER BY started_at
  `).all(memberId, midnight) as Array<{ activity: string; started_at: number; ended_at: number | null }>;
  const resting = rows.filter((r) => r.kind === 'resting_heart_rate').at(-1);
  return {
    steps: steps.length ? Math.round(steps.reduce((sum, r) => sum + (r.value ?? 0), 0)) : null,
    sleepMinutes: sleptMs ? Math.round(sleptMs / 60_000) : null,
    restingHeartRate: resting?.value ?? null,
    workouts: workouts.map((w) => ({
      activity: w.activity, startedAt: w.started_at,
      minutes: w.ended_at ? Math.round((w.ended_at - w.started_at) / 60_000) : null,
    })),
    asOf: rows.length ? Math.max(...rows.map((r) => r.received_at)) : null,
  };
}

/** One person's day, for their own phone. Others in the household appear only as far as they share. */
export function today(deps: TodayDeps, memberId: string, householdId: string) {
  const members = deps.db.prepare(
    'SELECT id, name, role FROM household_members WHERE household_id = ? ORDER BY created_at, id',
  ).all(householdId) as Array<{ id: string; name: string; role: string }>;
  const me = members.find((m) => m.id === memberId);
  const home = members.filter((m) => m.id !== memberId).map((other) => {
    const grant = deps.sharing.effective(other.id, HOUSEHOLD_READER, 'location');
    const seen = grant.level === 'off' ? null : where(deps, other.id);
    const visible = seen?.asOf != null && deps.sharing.visibleAt(other.id, grant.since)(seen.asOf);
    const state: PresenceState | 'not_shared' = !seen ? 'not_shared' : visible ? seen.state : 'unknown';
    return {
      name: other.name,
      state,
      placeName: visible && grant.level === 'precise' ? seen.placeName : null,
      asOf: visible ? seen.asOf : null,
    };
  });
  const own = body(deps, memberId);
  return {
    now: deps.now,
    member: me?.name ?? memberId,
    where: where(deps, memberId),
    body: own,
    coach: coachView(deps.db, memberId, own.sleepMinutes, deps.now, deps.tzOffsetMinutes),
    // No food source exists yet; the app says so instead of showing zero.
    food: null,
    money: me?.role === 'owner' ? deps.money(householdId) : null,
    home,
  };
}
