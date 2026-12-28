import type Database from 'better-sqlite3';
import { haversineMeters } from '../context/place-visits.js';

/** Within this of home counts as home. */
export const HOME_RADIUS_M = 300;
/** Further than this from home counts as travelling (another city or country). */
export const TRAVEL_RADIUS_M = 50_000;
/**
 * How long a position still says where someone is. A moving phone reports every few minutes (95% of
 * gaps under half an hour), so silence means we do not know. A phone that arrived somewhere and has
 * not left reports little: 95% of those gaps are under 7 hours, and a night at home is about 11.
 * It would send its departure with any other contact, so hearing from the app at all starts the 12
 * hours again: a weekend at home stays "home". Three days is the most one arrival can say.
 */
export const MOVING_MAX_AGE_MS = 2 * 3_600_000;
export const STAY_MAX_AGE_MS = 12 * 3_600_000;
export const STAY_HEARD_MAX_AGE_MS = 72 * 3_600_000;

export interface LatestPoint {
  lat: number;
  lng: number;
  recorded_at: number;
  raw_json: string | null;
}

/** True while the point can still be taken as where the person is. */
export function isFresh(db: Database.Database, memberId: string, point: LatestPoint, now: number): boolean {
  const age = now - point.recorded_at;
  if (age <= MOVING_MAX_AGE_MS) return true;
  if (age > STAY_HEARD_MAX_AGE_MS) return false;
  if (age > STAY_MAX_AGE_MS) {
    const heard = db.prepare('SELECT MAX(last_seen_at) AS at FROM phone_devices WHERE member_id = ? AND last_seen_at <= ?')
      .get(memberId, now) as { at: number | null };
    if (heard.at === null || now - heard.at > STAY_MAX_AGE_MS) return false;
  }
  const visit = db.prepare(`
    SELECT lat, lng, json_extract(raw_json, '$.vis') AS vis FROM location_points
    WHERE member_id = ? AND recorded_at <= ? AND json_extract(raw_json, '$.vis') IN ('arr', 'dep')
    ORDER BY recorded_at DESC LIMIT 1
  `).get(memberId, point.recorded_at) as { lat: number; lng: number; vis: string } | undefined;
  return visit?.vis === 'arr' && haversineMeters(visit, point) <= 200;
}

export type PresenceState = 'home' | 'away' | 'travelling' | 'unknown';

/** Home, away or travelling from the newest visible point; `unknown` rather than a guess. */
export function presenceFrom(
  db: Database.Database, memberId: string, point: LatestPoint | undefined,
  home: { lat: number; lng: number } | null, now: number,
): { state: PresenceState; reason: 'no-location' | 'stale' | 'no-home' | 'ok' } {
  if (!point) return { state: 'unknown', reason: 'no-location' };
  if (!isFresh(db, memberId, point, now)) return { state: 'unknown', reason: 'stale' };
  if (!home) return { state: 'unknown', reason: 'no-home' };
  const distance = haversineMeters(home, point);
  return { state: distance <= HOME_RADIUS_M ? 'home' : distance >= TRAVEL_RADIUS_M ? 'travelling' : 'away', reason: 'ok' };
}
