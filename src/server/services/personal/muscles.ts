/** Which muscles an exercise trains, and how many hard sets each has had. */
import type Database from 'better-sqlite3';

const DAY_MS = 86_400_000;
/** A muscle that only helps gets half a set. */
const HELPER_CREDIT = 0.5;
export const AVERAGE_WEEKS = 4;

export interface Muscles {
  primary: string[];
  secondary: string[];
}

/** Our own answer when there is one, else what the import said. An import never writes ours. */
export function musclesOf(row: { primary_json: string; secondary_json: string; muscles_json: string | null }): Muscles {
  return row.muscles_json
    ? JSON.parse(row.muscles_json) as Muscles
    : { primary: JSON.parse(row.primary_json) as string[], secondary: JSON.parse(row.secondary_json) as string[] };
}

const shift = (date: string, days: number): string => new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);

/**
 * Hard sets for each muscle: this week from Monday, and the average of the full weeks before it. Only working sets
 * counted in repetitions: warm-ups, holds and stretches are not. `unknown` is how many sets had no muscle to go to.
 */
export function weeklySets(db: Database.Database, memberId: string, today: string) {
  const monday = shift(today, -((new Date(today).getUTCDay() + 6) % 7));
  const rows = db.prepare(`
    SELECT s.performed_on >= @monday AS current, COUNT(*) AS n, e.primary_json, e.secondary_json, e.muscles_json
    FROM fitness_sets s LEFT JOIN fitness_exercises e ON e.member_id = s.member_id AND e.exercise = s.exercise
    WHERE s.member_id = @memberId AND s.kind = 'working' AND s.reps > 0 AND s.performed_on BETWEEN @from AND @today
    GROUP BY current, s.exercise
  `).all({ memberId, monday, today, from: shift(monday, -7 * AVERAGE_WEEKS) }) as Array<{
    current: number; n: number; primary_json: string | null; secondary_json: string; muscles_json: string | null;
  }>;
  const sets = new Map<string, { thisWeek: number; before: number }>();
  let unknown = 0;
  for (const row of rows) {
    const muscles = row.primary_json === null ? null : musclesOf({ ...row, primary_json: row.primary_json });
    if (!muscles?.primary.length) {
      if (!row.muscles_json) unknown += row.n; // ours can say "none", such as for a skill
      continue;
    }
    for (const [names, credit] of [[muscles.primary, 1], [muscles.secondary, HELPER_CREDIT]] as const) {
      for (const name of names) {
        const total = sets.get(name) ?? { thisWeek: 0, before: 0 };
        total[row.current ? 'thisWeek' : 'before'] += row.n * credit;
        sets.set(name, total);
      }
    }
  }
  return {
    weeks: AVERAGE_WEEKS,
    sets: [...sets].sort(([a], [b]) => a.localeCompare(b))
      .map(([muscle, { thisWeek, before }]) => ({ muscle, thisWeek, average: Math.round((before / AVERAGE_WEEKS) * 10) / 10 })),
    unknown,
  };
}
