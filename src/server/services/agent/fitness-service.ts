import crypto from 'crypto';
import type Database from 'better-sqlite3';
import { assistedExercises, MAX_ADDED_PAST_HELP, sessionOn } from '../personal/coach.js';
import { musclesOf } from '../personal/muscles.js';
import { parseDays, ProgramError, type ProgramDay } from '../personal/program.js';
import type { ReadAgent, ReadResult } from './agent-read-service.js';

/**
 * Training and body data for assistants, under `/api/agent/fitness/*`: what the Kratos engine kept
 * in its own event log, now in the household store next to location and money.
 *
 * - `fitness` reads; `fitness-write` writes (and reads).
 * - Every row records who wrote it (`source`, the agent's name unless the body names another
 *   source, such as a migration) and an optional `sourceRef`. The pair is unique per member, so
 *   replaying a write, or a whole migration, inserts nothing twice.
 * - Numbers are kept exactly as given. The coaching math (progression, calibration, volume,
 *   adherence) belongs to the caller; this only stores and returns facts.
 */

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SOURCE = /^[a-z][a-z0-9:._-]{0,39}$/;
const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_ITEMS = 500;
const MAX_TEXT = 200;
const MAX_NOTES = 2000;
const MAX_JSON = 8000;
/** A week with every alternative and set target is larger than the other profile facts. */
const MAX_PLAN_JSON = 100_000;
const PLAN_KEYS = new Set(['plan', 'plan_draft']);
/** Written only by proposeProgram, which checks it. */
const PROGRAM_DRAFT = 'program_draft';

type Row = Record<string, unknown>;

export class FitnessInputError extends Error {}

function text(value: unknown, field: string, max = MAX_TEXT, required = true): string | null {
  if (value === undefined || value === null || value === '') {
    if (required) throw new FitnessInputError(`${field} is required`);
    return null;
  }
  if (typeof value !== 'string') throw new FitnessInputError(`${field} must be text`);
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (!trimmed && required) throw new FitnessInputError(`${field} is required`);
  if (trimmed.length > max) throw new FitnessInputError(`${field} is longer than ${max}`);
  return trimmed || null;
}

function num(value: unknown, field: string, min: number, max: number, required = true): number | null {
  if (value === undefined || value === null) {
    if (required) throw new FitnessInputError(`${field} is required`);
    return null;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new FitnessInputError(`${field} must be a number from ${min} to ${max}`);
  }
  return value;
}

function day(value: unknown, field: string, required = true): string | null {
  if (value === undefined || value === null || value === '') {
    if (required) throw new FitnessInputError(`${field} is required`);
    return null;
  }
  if (typeof value !== 'string' || !DAY.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new FitnessInputError(`${field} must be YYYY-MM-DD`);
  }
  return value;
}

/** Milliseconds since the epoch, from a number or an ISO string. */
function instant(value: unknown, field: string, required = true): number | null {
  if (value === undefined || value === null || value === '') {
    if (required) throw new FitnessInputError(`${field} is required`);
    return null;
  }
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms) || ms < Date.UTC(2000, 0, 1) || ms > Date.UTC(2100, 0, 1)) {
    throw new FitnessInputError(`${field} must be a time (ms since epoch or ISO 8601)`);
  }
  return Math.trunc(ms);
}

/** `mobility` is optional stretching: kept, but it never makes a training day. */
function setKind(value: unknown, field: string): 'working' | 'warmup' | 'mobility' {
  if (value === undefined || value === null || value === 'working') return 'working';
  if (value === 'warmup' || value === 'mobility') return value;
  throw new FitnessInputError(`${field} must be working, warmup or mobility`);
}

const words = (value: unknown, field: string): string =>
  JSON.stringify((Array.isArray(value) ? value : []).slice(0, 20).map((v) => text(v, field, 60)));

function items(body: unknown, key: string): Row[] {
  const list = body && typeof body === 'object' ? (body as Row)[key] : undefined;
  if (!Array.isArray(list) || list.length === 0) throw new FitnessInputError(`${key} must be a non-empty list`);
  if (list.length > MAX_ITEMS) throw new FitnessInputError(`at most ${MAX_ITEMS} ${key} per call`);
  return list.map((item, i) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new FitnessInputError(`${key}[${i}] must be an object`);
    return item as Row;
  });
}

function sourceOf(agent: ReadAgent, body: unknown): string {
  const raw = body && typeof body === 'object' ? (body as Row).source : undefined;
  if (raw === undefined || raw === null || raw === '') return agent.name;
  if (typeof raw !== 'string' || !SOURCE.test(raw)) throw new FitnessInputError('source must match ^[a-z][a-z0-9:._-]{0,39}$');
  return raw;
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = Number(raw);
  if (raw === undefined || raw === '' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The person's own day (Singapore), as `summary` counts training days. */
function localDay(ms: number): string {
  return isoDay(ms + 8 * 3_600_000);
}

function parseJson(raw: unknown): unknown {
  try {
    return JSON.parse(String(raw));
  } catch {
    return null;
  }
}

export class FitnessService {
  constructor(private db: Database.Database, private now: () => number = Date.now) {}

  private canRead(agent: ReadAgent): boolean {
    return agent.scopes.has('fitness') || agent.scopes.has('fitness-write');
  }

  /** `training` alone: the same rows by day, without what shows where or when the person was. */
  private byDayOnly(agent: ReadAgent): boolean {
    return agent.scopes.has('training') && !this.canRead(agent);
  }

  private guard(agent: ReadAgent, write: boolean): ReadResult | null {
    if (write ? !agent.scopes.has('fitness-write') : !this.canRead(agent)) return { status: 403, body: { error: 'scope' } };
    return null;
  }

  /** Runs a write, turning bad input into 400 with the reason. */
  private write(agent: ReadAgent, fn: () => Row): ReadResult {
    const denied = this.guard(agent, true);
    if (denied) return denied;
    try {
      return { status: 200, body: this.db.transaction(fn)() };
    } catch (error) {
      if (error instanceof FitnessInputError || error instanceof ProgramError) return { status: 400, body: { error: error.message } };
      throw error;
    }
  }

  // --- writes ---------------------------------------------------------------------------------

  /** `history: true` marks an import of old sets, which the event feed leaves out. */
  logSets(agent: ReadAgent, body: unknown): ReadResult {
    return this.write(agent, () => {
      const source = sourceOf(agent, body);
      const insert = this.db.prepare(`
        INSERT OR IGNORE INTO fitness_sets (id, household_id, member_id, performed_on, performed_at, exercise, gym,
          weight_kg, reps, rir, workout_id, notes, source, source_ref, created_at, kind, duration_s, session, history)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const history = (body as Row).history === true ? 1 : 0;
      const existing = this.db.prepare('SELECT id FROM fitness_sets WHERE member_id = ? AND source = ? AND source_ref = ?');
      const assisted = assistedExercises(this.db, agent.memberId);
      const ids: string[] = [];
      let inserted = 0;
      let duplicates = 0;
      for (const [i, item] of items(body, 'sets').entries()) {
        const performedAt = instant(item.performedAt, `sets[${i}].performedAt`, false);
        const performedOn = day(item.performedOn, `sets[${i}].performedOn`, performedAt === null) ?? isoDay(performedAt!);
        const ref = text(item.sourceRef, `sets[${i}].sourceRef`, MAX_TEXT, false);
        const id = `fs-${crypto.randomBytes(8).toString('hex')}`;
        const exercise = text(item.exercise, `sets[${i}].exercise`)!.toLowerCase();
        const result = insert.run(
          id, agent.householdId, agent.memberId, performedOn, performedAt,
          exercise,
          text(item.gym, `sets[${i}].gym`, MAX_TEXT, false),
          num(item.weightKg, `sets[${i}].weightKg`, assisted.has(exercise) ? -MAX_ADDED_PAST_HELP : 0, 1000),
          Math.trunc(num(item.reps, `sets[${i}].reps`, 0, 1000)!),
          num(item.rir, `sets[${i}].rir`, 0, 10, false),
          text(item.workoutId, `sets[${i}].workoutId`, 64, false),
          text(item.notes, `sets[${i}].notes`, MAX_NOTES, false),
          source, ref, this.now(), setKind(item.kind, `sets[${i}].kind`),
          num(item.durationS, `sets[${i}].durationS`, 0, 86_400, false),
          text(item.session, `sets[${i}].session`, MAX_TEXT, false)
            ?? (history || item.kind === 'mobility' ? null : sessionOn(this.db, agent.memberId, performedOn, exercise)), history,
        );
        if (result.changes > 0) {
          inserted += 1;
          ids.push(id);
        } else {
          duplicates += 1;
          ids.push((existing.get(agent.memberId, source, ref) as { id: string }).id);
        }
      }
      return { inserted, duplicates, ids };
    });
  }

  /** Takes back a set logged by mistake. Imported history is never deleted here. */
  removeSet(agent: ReadAgent, id: string): ReadResult {
    const denied = this.guard(agent, true);
    if (denied) return denied;
    const gone = this.db.prepare('DELETE FROM fitness_sets WHERE id = ? AND member_id = ? AND history = 0').run(id, agent.memberId);
    return gone.changes ? { status: 200, body: { removed: true } } : { status: 404, body: { error: 'no such set' } };
  }

  /** A changed version of the live program, waiting for the person's yes. The program stays as it is until then. */
  proposeProgram(agent: ReadAgent, body: unknown): ReadResult {
    return this.write(agent, () => {
      const b = (body && typeof body === 'object' ? body : {}) as Row;
      const program = this.liveProgram(agent.memberId);
      if (!program) throw new FitnessInputError('no live program');
      const draft = {
        id: `change-${crypto.randomBytes(4).toString('hex')}`, programId: program.id, basedOn: program.updated_at,
        why: text(b.why, 'why', 300), days: parseDays(b.days),
      };
      this.db.prepare(`
        INSERT INTO fitness_profile (household_id, member_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(member_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by
      `).run(agent.householdId, agent.memberId, PROGRAM_DRAFT, JSON.stringify(draft), this.now(), agent.name);
      return { proposal: draft };
    });
  }

  /** The person said yes to exactly this proposal. Refused when the program changed after it was made. */
  acceptProgram(agent: ReadAgent, body: unknown): ReadResult {
    const denied = this.guard(agent, true);
    if (denied) return denied;
    const id = body && typeof body === 'object' ? (body as Row).id : undefined;
    return this.db.transaction((): ReadResult => {
      const draft = this.profileOf(agent.memberId)[PROGRAM_DRAFT] as { id: string; programId: string; basedOn: number; days: ProgramDay[] } | undefined;
      const program = this.liveProgram(agent.memberId);
      if (!draft || !program || draft.id !== id || draft.programId !== program.id || draft.basedOn !== program.updated_at) {
        return { status: 409, body: { error: 'stale' } };
      }
      this.db.prepare('UPDATE fitness_programs SET days_json = ?, updated_at = ?, updated_by = ? WHERE id = ?')
        .run(JSON.stringify(draft.days), Math.max(this.now(), (program.updated_at as number) + 1), agent.name, program.id);
      this.db.prepare('DELETE FROM fitness_profile WHERE member_id = ? AND key = ?').run(agent.memberId, PROGRAM_DRAFT);
      return { status: 200, body: { accepted: true } };
    })();
  }

  private liveProgram(memberId: string): Row | undefined {
    return this.db.prepare("SELECT id, updated_at FROM fitness_programs WHERE member_id = ? AND status = 'live'").get(memberId) as Row | undefined;
  }

  logWorkouts(agent: ReadAgent, body: unknown): ReadResult {
    return this.write(agent, () => {
      const source = sourceOf(agent, body);
      const insert = this.db.prepare(`
        INSERT OR IGNORE INTO fitness_workouts (id, household_id, member_id, started_at, ended_at, activity, gym,
          energy_kcal, distance_m, avg_hr, notes, source, source_ref, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const existing = this.db.prepare('SELECT id FROM fitness_workouts WHERE member_id = ? AND source = ? AND source_ref = ?');
      const ids: string[] = [];
      let inserted = 0;
      let duplicates = 0;
      for (const [i, item] of items(body, 'workouts').entries()) {
        const startedAt = instant(item.startedAt, `workouts[${i}].startedAt`)!;
        const endedAt = instant(item.endedAt, `workouts[${i}].endedAt`, false);
        if (endedAt !== null && endedAt < startedAt) throw new FitnessInputError(`workouts[${i}].endedAt is before startedAt`);
        const ref = text(item.sourceRef, `workouts[${i}].sourceRef`, MAX_TEXT, false);
        const id = `fw-${crypto.randomBytes(8).toString('hex')}`;
        const result = insert.run(
          id, agent.householdId, agent.memberId, startedAt, endedAt,
          text(item.activity, `workouts[${i}].activity`)!.toLowerCase(),
          text(item.gym, `workouts[${i}].gym`, MAX_TEXT, false),
          num(item.energyKcal, `workouts[${i}].energyKcal`, 0, 20000, false),
          num(item.distanceM, `workouts[${i}].distanceM`, 0, 1_000_000, false),
          num(item.avgHr, `workouts[${i}].avgHr`, 20, 250, false),
          text(item.notes, `workouts[${i}].notes`, MAX_NOTES, false),
          source, ref, this.now(),
        );
        if (result.changes > 0) {
          inserted += 1;
          ids.push(id);
        } else {
          duplicates += 1;
          ids.push((existing.get(agent.memberId, source, ref) as { id: string }).id);
        }
      }
      return { inserted, duplicates, ids };
    });
  }

  logBody(agent: ReadAgent, body: unknown): ReadResult {
    return this.write(agent, () => {
      const source = sourceOf(agent, body);
      const insert = this.db.prepare(`
        INSERT OR IGNORE INTO fitness_body_metrics (id, household_id, member_id, metric, value, unit, measured_at,
          source, source_ref, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      let inserted = 0;
      let duplicates = 0;
      for (const [i, item] of items(body, 'metrics').entries()) {
        const metric = text(item.metric, `metrics[${i}].metric`, 40)!;
        if (!KEY.test(metric)) throw new FitnessInputError(`metrics[${i}].metric must be snake_case`);
        const result = insert.run(
          `fb-${crypto.randomBytes(8).toString('hex')}`, agent.householdId, agent.memberId, metric,
          num(item.value, `metrics[${i}].value`, -1e6, 1e6),
          text(item.unit, `metrics[${i}].unit`, 20)!,
          instant(item.measuredAt, `metrics[${i}].measuredAt`),
          source, text(item.sourceRef, `metrics[${i}].sourceRef`, MAX_TEXT, false), this.now(),
        );
        if (result.changes > 0) inserted += 1;
        else duplicates += 1;
      }
      return { inserted, duplicates };
    });
  }

  /** Merges keys into the profile; a null value removes the key. */
  setProfile(agent: ReadAgent, body: unknown): ReadResult {
    return this.write(agent, () => {
      const fields = body && typeof body === 'object' ? (body as Row).fields : undefined;
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new FitnessInputError('fields must be an object');
      const entries = Object.entries(fields as Row);
      if (entries.length === 0 || entries.length > 50) throw new FitnessInputError('fields: 1 to 50 keys');
      const upsert = this.db.prepare(`
        INSERT INTO fitness_profile (household_id, member_id, key, value_json, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(member_id, key) DO UPDATE SET value_json = excluded.value_json,
          updated_at = excluded.updated_at, updated_by = excluded.updated_by
      `);
      const remove = this.db.prepare('DELETE FROM fitness_profile WHERE member_id = ? AND key = ?');
      for (const [key, value] of entries) {
        if (key === PROGRAM_DRAFT) throw new FitnessInputError('propose a program change at programs/propose');
        if (!KEY.test(key)) throw new FitnessInputError(`profile key ${JSON.stringify(key)} must be snake_case`);
        if (value === null) {
          remove.run(agent.memberId, key);
          continue;
        }
        const json = JSON.stringify(value);
        const max = PLAN_KEYS.has(key) ? MAX_PLAN_JSON : MAX_JSON;
        if (json === undefined || json.length > max) throw new FitnessInputError(`profile ${key}: a JSON value under ${max} bytes`);
        upsert.run(agent.householdId, agent.memberId, key, json, this.now(), sourceOf(agent, body));
      }
      return { profile: this.profileOf(agent.memberId) };
    });
  }

  setGym(agent: ReadAgent, body: unknown): ReadResult {
    return this.write(agent, () => {
      const b = (body && typeof body === 'object' ? body : {}) as Row;
      const gym = text(b.gym, 'gym')!;
      const exercise = text(b.exercise, 'exercise')!.toLowerCase();
      const factor = num(b.factor, 'factor', 0.1, 10)!;
      const increment = num(b.incrementKg, 'incrementKg', 0.1, 50)!;
      this.db.prepare(`
        INSERT INTO fitness_gym_calibrations (household_id, member_id, gym, exercise, factor, increment_kg, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(member_id, gym, exercise) DO UPDATE SET factor = excluded.factor,
          increment_kg = excluded.increment_kg, updated_at = excluded.updated_at, updated_by = excluded.updated_by
      `).run(agent.householdId, agent.memberId, gym, exercise, factor, increment, this.now(), sourceOf(agent, b));
      return { gym, exercise, factor, incrementKg: increment };
    });
  }

  /** Replaces the planned sessions between `from` and `to` (inclusive) with `dates`. */
  setPlan(agent: ReadAgent, body: unknown): ReadResult {
    return this.write(agent, () => {
      const b = (body && typeof body === 'object' ? body : {}) as Row;
      if (!Array.isArray(b.dates) || b.dates.length > 400) throw new FitnessInputError('dates must be a list of at most 400 days');
      const dates = [...new Set(b.dates.map((d, i) => day(d, `dates[${i}]`)!))].sort();
      const from = day(b.from, 'from', false) ?? dates[0];
      const to = day(b.to, 'to', false) ?? dates[dates.length - 1];
      if (!from || !to || from > to) throw new FitnessInputError('from and to (or dates) are required, from <= to');
      if (dates.some((d) => d < from || d > to)) throw new FitnessInputError('every date must be within from..to');
      const labels = (b.labels && typeof b.labels === 'object' ? b.labels : {}) as Row;
      this.db.prepare('DELETE FROM fitness_plan_sessions WHERE member_id = ? AND planned_on BETWEEN ? AND ?')
        .run(agent.memberId, from, to);
      const insert = this.db.prepare(`
        INSERT INTO fitness_plan_sessions (household_id, member_id, planned_on, label, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const d of dates) {
        insert.run(agent.householdId, agent.memberId, d, text(labels[d], `labels.${d}`, MAX_TEXT, false), this.now(), sourceOf(agent, b));
      }
      return { from, to, planned: dates };
    });
  }

  /**
   * Programs copied from another app, keyed by that app's own id. Repeating an import brings a copy up to
   * date, but never touches one changed here since, and never takes over from another live program.
   */
  importPrograms(agent: ReadAgent, body: unknown): ReadResult {
    return this.write(agent, () => {
      const source = sourceOf(agent, body);
      const out = { inserted: 0, updated: 0, unchanged: 0, kept: 0 };
      const find = this.db.prepare(`
        SELECT id, name, position, status, days_json, updated_by FROM fitness_programs WHERE member_id = ? AND source = ? AND source_ref = ?
      `);
      const live = this.db.prepare("SELECT id FROM fitness_programs WHERE member_id = ? AND status = 'live'");
      for (const [i, item] of items(body, 'programs').entries()) {
        const ref = text(item.sourceRef, `programs[${i}].sourceRef`)!;
        const name = text(item.name, `programs[${i}].name`)!;
        const position = Math.trunc(num(item.position, `programs[${i}].position`, 0, 1000)!);
        const status = item.status;
        if (status !== 'live' && status !== 'saved' && status !== 'archived') {
          throw new FitnessInputError(`programs[${i}].status must be live, saved or archived`);
        }
        const days = JSON.stringify(parseDays(item.days));
        const row = find.get(agent.memberId, source, ref) as Row | undefined;
        if (row && row.updated_by !== source) {
          out.kept += 1;
          continue;
        }
        const current = live.get(agent.memberId) as { id: string } | undefined;
        if (status === 'live' && current && current.id !== row?.id) throw new FitnessInputError('another program is live');
        if (row && row.name === name && row.position === position && row.status === status && row.days_json === days) {
          out.unchanged += 1;
        } else if (row) {
          this.db.prepare('UPDATE fitness_programs SET name = ?, position = ?, status = ?, days_json = ?, updated_at = ? WHERE id = ?')
            .run(name, position, status, days, this.now(), row.id);
          out.updated += 1;
        } else {
          this.db.prepare(`
            INSERT INTO fitness_programs (id, household_id, member_id, name, position, status, days_json, source, source_ref, updated_at, updated_by)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(`fp-${crypto.randomBytes(8).toString('hex')}`, agent.householdId, agent.memberId, name, position, status, days,
            source, ref, this.now(), source);
          out.inserted += 1;
        }
      }
      return out;
    });
  }

  /** What an exercise needs and trains. The name is the key, as it is on sets. */
  importExercises(agent: ReadAgent, body: unknown): ReadResult {
    return this.write(agent, () => {
      const source = sourceOf(agent, body);
      const upsert = this.db.prepare(`
        INSERT INTO fitness_exercises (household_id, member_id, exercise, name, equipment_json, primary_json, secondary_json, notes, source, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(member_id, exercise) DO UPDATE SET name = excluded.name, equipment_json = excluded.equipment_json,
          primary_json = excluded.primary_json, secondary_json = excluded.secondary_json, notes = excluded.notes,
          updated_at = excluded.updated_at WHERE fitness_exercises.source = excluded.source
      `);
      const list = items(body, 'exercises');
      for (const [i, item] of list.entries()) {
        const name = text(item.name, `exercises[${i}].name`)!;
        upsert.run(agent.householdId, agent.memberId, name.toLowerCase(), name, words(item.equipment, 'equipment'),
          words(item.primary, 'primary'), words(item.secondary, 'secondary'),
          text(item.notes, `exercises[${i}].notes`, MAX_NOTES, false), source, this.now());
      }
      return { saved: list.length };
    });
  }

  /** What the weight of an exercise means (see `Load`). An import never changes it. */
  setLoad(agent: ReadAgent, body: unknown): ReadResult {
    return this.write(agent, () => {
      const b = (body && typeof body === 'object' ? body : {}) as Row;
      const exercise = text(b.exercise, 'exercise')!.toLowerCase();
      if (b.load !== 'added' && b.load !== 'assistance') throw new FitnessInputError('load must be added or assistance');
      const set = this.db.prepare('UPDATE fitness_exercises SET load = ? WHERE member_id = ? AND exercise = ?').run(b.load, agent.memberId, exercise);
      if (!set.changes) throw new FitnessInputError(`${exercise} is not in the exercise library`);
      return { exercise, load: b.load };
    });
  }

  /** The muscles exercises train, kept apart from what an import says. All of them, or none when one is refused. */
  setMuscles(agent: ReadAgent, body: unknown): ReadResult {
    return this.write(agent, () => {
      const save = this.db.prepare('UPDATE fitness_exercises SET muscles_json = ? WHERE member_id = ? AND exercise = ?');
      const names = (value: unknown, field: string): string[] => {
        if (!Array.isArray(value) || value.length > 10) throw new FitnessInputError(`${field} must be a list of at most 10`);
        return value.map((v) => text(v, field, 60)!);
      };
      const list = items(body, 'exercises');
      for (const [i, item] of list.entries()) {
        const name = text(item.name, `exercises[${i}].name`)!;
        const muscles = { primary: names(item.primary, `exercises[${i}].primary`), secondary: names(item.secondary, `exercises[${i}].secondary`) };
        if (!save.run(JSON.stringify(muscles), agent.memberId, name.toLowerCase()).changes) {
          throw new FitnessInputError(`${name} is not in the exercise library`);
        }
      }
      return { saved: list.length };
    });
  }

  // --- reads ----------------------------------------------------------------------------------

  private profileOf(memberId: string): Record<string, unknown> {
    const rows = this.db.prepare('SELECT key, value_json FROM fitness_profile WHERE member_id = ? ORDER BY key')
      .all(memberId) as Array<{ key: string; value_json: string }>;
    return Object.fromEntries(rows.map((r) => [r.key, parseJson(r.value_json)]));
  }

  private gymsOf(memberId: string): Array<Record<string, unknown>> {
    return (this.db.prepare(`
      SELECT gym, exercise, factor, increment_kg FROM fitness_gym_calibrations WHERE member_id = ? ORDER BY gym, exercise
    `).all(memberId) as Row[]).map((r) => ({ gym: r.gym, exercise: r.exercise, factor: r.factor, incrementKg: r.increment_kg }));
  }

  private setOut(r: Row): Record<string, unknown> {
    return {
      id: r.id, performedOn: r.performed_on, performedAt: r.performed_at, exercise: r.exercise, gym: r.gym,
      weightKg: r.weight_kg, reps: r.reps, rir: r.rir, workoutId: r.workout_id, notes: r.notes,
      source: r.source, sourceRef: r.source_ref, createdAt: r.created_at,
      kind: r.kind, durationS: r.duration_s, session: r.session,
    };
  }

  /** Everything a coach needs at once: profile, gyms, plan, latest set per exercise, recent days trained. */
  summary(agent: ReadAgent, query: { days?: string }): ReadResult {
    const denied = this.guard(agent, false);
    if (denied) return denied;
    const days = clampInt(query.days, 60, 1, 3660);
    const since = isoDay(this.now() - days * 86_400_000);
    const latest = this.db.prepare(`
      SELECT s.* FROM fitness_sets s
      WHERE s.member_id = ? AND s.id = (
        SELECT s2.id FROM fitness_sets s2 WHERE s2.member_id = s.member_id AND s2.exercise = s.exercise AND s2.kind != 'mobility'
        ORDER BY s2.performed_on DESC, COALESCE(s2.performed_at, 0) DESC, s2.created_at DESC, s2.id DESC LIMIT 1)
      ORDER BY s.exercise
    `).all(agent.memberId) as Row[];
    const trained = this.db.prepare(`
      SELECT DISTINCT d FROM (
        SELECT performed_on AS d FROM fitness_sets WHERE member_id = ? AND performed_on >= ? AND kind != 'mobility'
        UNION SELECT date(started_at / 1000, 'unixepoch', '+8 hours') FROM fitness_workouts WHERE member_id = ? AND started_at >= ?
      ) ORDER BY d
    `).all(agent.memberId, since, agent.memberId, Date.parse(`${since}T00:00:00Z`) - 8 * 3_600_000) as Array<{ d: string }>;
    const plan = this.db.prepare(`
      SELECT planned_on, label FROM fitness_plan_sessions WHERE member_id = ? AND planned_on >= ? ORDER BY planned_on
    `).all(agent.memberId, since) as Array<{ planned_on: string; label: string | null }>;
    const counts = this.db.prepare(`
      SELECT (SELECT COUNT(*) FROM fitness_sets WHERE member_id = ?) AS sets,
             (SELECT COUNT(*) FROM fitness_workouts WHERE member_id = ?) AS workouts,
             (SELECT COUNT(*) FROM fitness_body_metrics WHERE member_id = ?) AS body
    `).get(agent.memberId, agent.memberId, agent.memberId) as Row;
    const bodyLatest = this.db.prepare(`
      SELECT b.metric, b.value, b.unit, b.measured_at FROM fitness_body_metrics b
      WHERE b.member_id = ? AND b.measured_at = (SELECT MAX(measured_at) FROM fitness_body_metrics WHERE member_id = b.member_id AND metric = b.metric)
      GROUP BY b.metric ORDER BY b.metric
    `).all(agent.memberId) as Row[];
    return {
      status: 200,
      body: {
        now: this.now(),
        days,
        profile: this.profileOf(agent.memberId),
        gyms: this.gymsOf(agent.memberId),
        plan: plan.map((p) => ({ date: p.planned_on, label: p.label })),
        trainedDays: trained.map((t) => t.d),
        latestSets: latest.map((r) => this.setOut(r)),
        body: bodyLatest.map((b) => ({ metric: b.metric, value: b.value, unit: b.unit, measuredAt: b.measured_at })),
        counts,
      },
    };
  }

  programs(agent: ReadAgent): ReadResult {
    const denied = this.guard(agent, false);
    if (denied) return denied;
    const rows = this.db.prepare('SELECT * FROM fitness_programs WHERE member_id = ? ORDER BY position, name').all(agent.memberId) as Row[];
    return {
      status: 200,
      body: {
        programs: rows.map((r) => ({
          id: r.id, name: r.name, position: r.position, status: r.status, days: parseJson(r.days_json) as ProgramDay[],
          source: r.source, sourceRef: r.source_ref, updatedAt: r.updated_at, updatedBy: r.updated_by,
        })),
      },
    };
  }

  exercises(agent: ReadAgent): ReadResult {
    const denied = this.guard(agent, false);
    if (denied) return denied;
    const rows = this.db.prepare('SELECT * FROM fitness_exercises WHERE member_id = ? ORDER BY exercise').all(agent.memberId) as Row[];
    return {
      status: 200,
      body: {
        exercises: rows.map((r) => ({
          name: r.name, equipment: parseJson(r.equipment_json), ...musclesOf(r as unknown as Parameters<typeof musclesOf>[0]), load: r.load, notes: r.notes, source: r.source,
        })),
      },
    };
  }

  sets(agent: ReadAgent, query: { days?: string; exercise?: string; limit?: string }): ReadResult {
    const byDay = this.byDayOnly(agent);
    const denied = byDay ? null : this.guard(agent, false);
    if (denied) return denied;
    const days = clampInt(query.days, 90, 1, 3660);
    const limit = clampInt(query.limit, 500, 1, 5000);
    const since = isoDay(this.now() - days * 86_400_000);
    const exercise = (query.exercise || '').trim().toLowerCase();
    const rows = this.db.prepare(`
      SELECT * FROM fitness_sets WHERE member_id = ? AND performed_on >= ? AND (? = '' OR exercise = ?)
      ORDER BY performed_on DESC, COALESCE(performed_at, 0) DESC, created_at DESC, id DESC LIMIT ?
    `).all(agent.memberId, since, exercise, exercise, limit) as Row[];
    const out = byDay ? (r: Row) => ({
      performedOn: r.performed_on, exercise: r.exercise, weightKg: r.weight_kg, reps: r.reps, rir: r.rir, durationS: r.duration_s, kind: r.kind,
    }) : (r: Row) => this.setOut(r);
    return { status: 200, body: { days, sets: rows.map(out) } };
  }

  workouts(agent: ReadAgent, query: { days?: string; limit?: string }): ReadResult {
    const byDay = this.byDayOnly(agent);
    const denied = byDay ? null : this.guard(agent, false);
    if (denied) return denied;
    const days = clampInt(query.days, 90, 1, 3660);
    const limit = clampInt(query.limit, 500, 1, 5000);
    const rows = this.db.prepare(`
      SELECT * FROM fitness_workouts WHERE member_id = ? AND started_at >= ? ORDER BY started_at DESC LIMIT ?
    `).all(agent.memberId, this.now() - days * 86_400_000, limit) as Row[];
    return {
      status: 200,
      body: {
        days,
        workouts: rows.map((r) => byDay ? {
          on: localDay(Number(r.started_at)), activity: r.activity,
          minutes: r.ended_at == null ? null : Math.round((Number(r.ended_at) - Number(r.started_at)) / 60_000),
          energyKcal: r.energy_kcal, distanceM: r.distance_m, avgHr: r.avg_hr,
        } : ({
          id: r.id, startedAt: r.started_at, endedAt: r.ended_at, activity: r.activity, gym: r.gym,
          energyKcal: r.energy_kcal, distanceM: r.distance_m, avgHr: r.avg_hr, notes: r.notes,
          source: r.source, sourceRef: r.source_ref,
        })),
      },
    };
  }

  body(agent: ReadAgent, query: { days?: string; metric?: string }): ReadResult {
    const byDay = this.byDayOnly(agent);
    const denied = byDay ? null : this.guard(agent, false);
    if (denied) return denied;
    const days = clampInt(query.days, 365, 1, 3660);
    const metric = (query.metric || '').trim();
    const rows = this.db.prepare(`
      SELECT metric, value, unit, measured_at, source FROM fitness_body_metrics
      WHERE member_id = ? AND measured_at >= ? AND (? = '' OR metric = ?) ORDER BY measured_at DESC LIMIT 5000
    `).all(agent.memberId, this.now() - days * 86_400_000, metric, metric) as Row[];
    return {
      status: 200,
      body: { days, metrics: rows.map((r) => byDay ? { metric: r.metric, value: r.value, unit: r.unit, on: localDay(Number(r.measured_at)) } : ({ metric: r.metric, value: r.value, unit: r.unit, measuredAt: r.measured_at, source: r.source })) },
    };
  }
}
