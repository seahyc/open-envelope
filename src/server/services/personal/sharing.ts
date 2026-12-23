import type Database from 'better-sqlite3';

/**
 * Who may see one person's data. Per person, per kind, per reader ("consumer": the name of its
 * token), checked where the data is served. The household owner's readers are on until he turns
 * them off; everyone else's are off until that person turns them on, from their own phone.
 */
export type ShareKind = 'location' | 'health';
/** `coarse` is home/away only, with no coordinates or place names. */
export type ShareLevel = 'off' | 'coarse' | 'on' | 'precise';

export const SHARE_LEVELS: Record<ShareKind, ShareLevel[]> = {
  location: ['off', 'coarse', 'precise'],
  health: ['off', 'on'],
};

export interface Grant {
  level: ShareLevel;
  /** Nothing observed before this is served. */
  since: number;
}

export class SharingService {
  constructor(private db: Database.Database, private now: () => number = Date.now) {}

  paused(memberId: string): boolean {
    return Boolean(this.db.prepare(
      'SELECT 1 FROM sharing_pauses WHERE member_id = ? AND to_at IS NULL',
    ).get(memberId));
  }

  /** The person's own choice, ignoring any pause. */
  grant(memberId: string, consumer: string, kind: ShareKind): Grant {
    const row = this.db.prepare(
      'SELECT level, since FROM sharing_grants WHERE member_id = ? AND consumer = ? AND kind = ?',
    ).get(memberId, consumer, kind) as Grant | undefined;
    if (row) return row;
    // On by default only for the household owner, or someone who has the household to themselves.
    const member = this.db.prepare(`
      SELECT m.role = 'owner' OR NOT EXISTS (
        SELECT 1 FROM household_members o WHERE o.household_id = m.household_id AND o.id != m.id
      ) AS own
      FROM household_members m WHERE m.id = ?
    `).get(memberId) as { own: number } | undefined;
    if (!member?.own) return { level: 'off', since: 0 };
    return { level: kind === 'location' ? 'precise' : 'on', since: 0 };
  }

  /** What the reader gets now: nothing while paused. */
  effective(memberId: string, consumer: string, kind: ShareKind): Grant {
    const grant = this.grant(memberId, consumer, kind);
    return this.paused(memberId) ? { ...grant, level: 'off' } : grant;
  }

  /** True when something observed at `at` may be served: not before the grant, not during a pause. */
  visibleAt(memberId: string, since: number): (at: number) => boolean {
    const pauses = this.db.prepare('SELECT from_at, to_at FROM sharing_pauses WHERE member_id = ?')
      .all(memberId) as Array<{ from_at: number; to_at: number | null }>;
    return (at) => at >= since && !pauses.some((p) => at >= p.from_at && (p.to_at === null || at <= p.to_at));
  }

  set(memberId: string, consumer: string, kind: ShareKind, level: ShareLevel): void {
    const before = this.grant(memberId, consumer, kind);
    // Turning sharing on starts from now; changing between on levels keeps the start.
    const since = before.level === 'off' && level !== 'off' ? this.now() : before.since;
    this.db.prepare(`
      INSERT INTO sharing_grants (member_id, consumer, kind, level, since, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (member_id, consumer, kind) DO UPDATE SET level = excluded.level, since = excluded.since, updated_at = excluded.updated_at
    `).run(memberId, consumer, kind, level, since, this.now());
  }

  setPaused(memberId: string, paused: boolean): void {
    if (paused === this.paused(memberId)) return;
    if (paused) this.db.prepare('INSERT INTO sharing_pauses (member_id, from_at) VALUES (?, ?)').run(memberId, this.now());
    else this.db.prepare('UPDATE sharing_pauses SET to_at = ? WHERE member_id = ? AND to_at IS NULL').run(this.now(), memberId);
  }
}
