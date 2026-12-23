import crypto from 'crypto';
import type Database from 'better-sqlite3';

/**
 * Time-stamped facts about a person, from any source (a phone's health store, a ring, a food log).
 * Adapters only turn device data into these records; `(member, source, key)` makes repeats and
 * late arrivals safe. Workouts and body weight are also projected into the training tables.
 * Location keeps its own table, `location_points`, which already has this shape.
 */
export const SAMPLES_MAX = 500;

export interface Person {
  memberId: string;
  householdId: string;
}

const KIND = /^[a-z][a-z0-9_]{0,39}$/;
const SOURCE = /^[a-z][a-z0-9-]{0,23}$/;

interface Sample {
  key: string;
  kind: string;
  value: number | null;
  unit: string | null;
  start: number;
  end: number | null;
  source: string;
  device: string | null;
  accuracy: number | null;
  meta: Record<string, unknown>;
}

const shortText = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
const finite = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

function parse(raw: unknown, now: number): Sample | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  const key = shortText(s.key, 100);
  const kind = shortText(s.kind, 40);
  const source = shortText(s.source, 24);
  const start = finite(s.start);
  const end = finite(s.end);
  if (!key || !kind || !KIND.test(kind) || !source || !SOURCE.test(source)) return null;
  // Milliseconds, after 2000 and not from the future (a day of clock slack).
  if (start === null || start < 946_684_800_000 || start > now + 86_400_000) return null;
  if (end !== null && (end < start || end > now + 86_400_000)) return null;
  const meta = s.meta && typeof s.meta === 'object' && !Array.isArray(s.meta) ? s.meta as Record<string, unknown> : {};
  return {
    key, kind, source, start, end,
    value: finite(s.value), unit: shortText(s.unit, 20), device: shortText(s.device, 80),
    accuracy: finite(s.accuracy), meta,
  };
}

export class ObservationService {
  constructor(private db: Database.Database, private now: () => number = Date.now) {}

  /** Store a batch. Invalid records are counted and dropped, so one bad one cannot block a queue. */
  ingest(person: Person, samples: unknown[]): { accepted: number; duplicates: number; rejected: number } {
    const now = this.now();
    const result = { accepted: 0, duplicates: 0, rejected: 0 };
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO personal_observations (
        id, household_id, member_id, kind, value, unit, observed_at, ended_at, received_at, source, device, accuracy, original, key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.db.transaction(() => {
      for (const raw of samples) {
        const s = parse(raw, now);
        if (!s) {
          result.rejected += 1;
          continue;
        }
        const added = insert.run(
          crypto.randomBytes(8).toString('hex'), person.householdId, person.memberId, s.kind, s.value, s.unit,
          s.start, s.end, now, s.source, s.device, s.accuracy, JSON.stringify(raw), s.key,
        ).changes;
        if (!added) {
          result.duplicates += 1;
          continue;
        }
        result.accepted += 1;
        this.project(person, s, now);
      }
    })();
    return result;
  }

  /** Rebuildable: the training tables hold what the observations already say. */
  private project(person: Person, s: Sample, now: number): void {
    const ref = `${s.source}:${s.key}`.slice(0, 200);
    if (s.kind === 'workout') {
      this.db.prepare(`
        INSERT OR IGNORE INTO fitness_workouts (
          id, household_id, member_id, started_at, ended_at, activity, energy_kcal, distance_m, avg_hr, source, source_ref, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        `fw-${crypto.randomBytes(8).toString('hex')}`, person.householdId, person.memberId, s.start, s.end,
        shortText(s.meta.activity, 40) ?? 'other', finite(s.meta.energyKcal), finite(s.meta.distanceM),
        finite(s.meta.avgHr), s.source, ref, now,
      );
    } else if (s.kind === 'body_mass' && s.value !== null && s.unit === 'kg') {
      this.db.prepare(`
        INSERT OR IGNORE INTO fitness_body_metrics (
          id, household_id, member_id, metric, value, unit, measured_at, source, source_ref, created_at
        ) VALUES (?, ?, ?, 'weight', ?, 'kg', ?, ?, ?, ?)
      `).run(`fb-${crypto.randomBytes(8).toString('hex')}`, person.householdId, person.memberId, s.value, s.start, s.source, ref, now);
    }
  }

  read(memberId: string, query: { kind?: string; since?: number; limit?: number }, visible: (at: number) => boolean) {
    const limit = Math.min(Math.max(Math.trunc(query.limit || 1000), 1), 5000);
    const since = query.since ?? this.now() - 86_400_000;
    const rows = this.db.prepare(`
      SELECT kind, value, unit, observed_at, ended_at, received_at, source, device, accuracy
      FROM personal_observations
      WHERE member_id = ? AND observed_at >= ? AND (? = '' OR kind = ?)
      ORDER BY observed_at DESC LIMIT ?
    `).all(memberId, since, query.kind ?? '', query.kind ?? '', limit) as Array<Record<string, number | string | null>>;
    return rows.filter((r) => visible(r.observed_at as number)).map((r) => ({
      kind: r.kind, value: r.value, unit: r.unit, observedAt: r.observed_at, endedAt: r.ended_at,
      receivedAt: r.received_at, source: r.source, device: r.device, accuracy: r.accuracy,
    }));
  }
}
