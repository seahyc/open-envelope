/** Training as a body: what each exercise lights up, and how each part is doing. */
import type Database from 'better-sqlite3';
import { musclesOf, type Muscles } from './muscles.js';

export const BODY_GROUPS = ['shoulders', 'chest', 'back', 'arms', 'core', 'legs'] as const;
export type BodyGroup = (typeof BODY_GROUPS)[number];

const GROUP_OF: Record<string, BodyGroup> = {
  frontShoulders: 'shoulders', sideShoulders: 'shoulders', rearShoulders: 'shoulders',
  pectorals: 'chest',
  dorsalMuscles: 'back', trapezius: 'back', lumbarMuscles: 'back',
  armFlexors: 'arms', armExtensors: 'arms', wristFlexors: 'arms', wristExtensors: 'arms',
  abdominals: 'core', obliques: 'core',
  quadriceps: 'legs', thighFlexors: 'legs', glutes: 'legs', calves: 'legs', adductors: 'legs',
};

export type Equipment = 'dumbbell' | 'barbell' | 'cable' | 'machine' | 'kettlebell' | 'body';
/** What to draw, from the library's own words, else from the exercise's name. The first match wins. */
const EQUIPMENT: Array<[RegExp, Equipment]> = [
  [/dumbbell|\bdb\b/i, 'dumbbell'], [/kettlebell/i, 'kettlebell'], [/cable|rope|pushdown/i, 'cable'],
  [/smith|weightMachine|machine|leg press|leg curl|leg extension|assisted/i, 'machine'],
  [/barbell|tBar|t-bar|\bbb\b|deadlift|bench press|squat/i, 'barbell'],
  [/pullUpBar|pull-?up|chin-?up|push-?up|\bdips?\b|plank/i, 'body'],
];

/** Trained this recently, a part is still recovering. A plain rule, not a measurement: no percentage is shown. */
const RECOVERING_DAYS = 2;
/** The coach works the verdicts out from three months of lifts; after this long they say nothing about now. */
const VERDICT_DAYS = 14;
/** From worst to best: a tie goes to the worse one, so good news is never a coin toss. */
const VERDICTS = ['going back', 'stuck', 'growing'] as const;
export type Verdict = (typeof VERDICTS)[number];

const daysBetween = (from: string, to: string): number => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
const groupsOf = (names: string[]): BodyGroup[] => [...new Set(names.flatMap((name) => GROUP_OF[name] ?? []))];

export interface Drawn {
  /** The part a finished lift flies to. */
  group?: BodyGroup;
  /** Every part it trains directly, `group` first. */
  groups?: BodyGroup[];
  equipment?: Equipment;
}

interface LibraryRow { exercise: string; equipment_json: string | null; primary_json: string; secondary_json: string; muscles_json: string | null }

function library(db: Database.Database, memberId: string): Map<string, Muscles & { equipment: string }> {
  const rows = db.prepare(`
    SELECT exercise, equipment_json, primary_json, secondary_json, muscles_json FROM fitness_exercises WHERE member_id = ?
  `).all(memberId) as LibraryRow[];
  return new Map(rows.map((r) => [r.exercise.toLowerCase(), { ...musclesOf(r), equipment: r.equipment_json ?? '' }]));
}

/** What the app draws for an exercise. Anything unknown is left out, never guessed as a muscle. */
export function drawing(db: Database.Database, memberId: string): (exercise: string) => Drawn {
  const known = library(db, memberId);
  return (exercise) => {
    const entry = known.get(exercise.toLowerCase());
    const groups = groupsOf(entry?.primary ?? []);
    const look = (text: string) => EQUIPMENT.find(([words]) => words.test(text))?.[1];
    const equipment = look(entry?.equipment ?? '') ?? look(exercise);
    return { ...(groups[0] ? { group: groups[0], groups } : {}), ...(equipment ? { equipment } : {}) };
  };
}

type Said = Map<string, Verdict>;
const saidOf = (muscles: unknown): Said =>
  new Map(Object.entries((muscles ?? {}) as Record<string, Verdict>).filter(([, verdict]) => VERDICTS.includes(verdict)));

/**
 * `growth` in the profile, written by the coach:
 * `{asOf: "YYYY-MM-DD", muscles: {pectorals: "stuck", …}, earlier: [{weeksAgo: 8, muscles: {…}}, …]}`.
 */
function verdicts(db: Database.Database, memberId: string, today: string) {
  const row = db.prepare("SELECT value_json FROM fitness_profile WHERE member_id = ? AND key = 'growth'").get(memberId) as { value_json: string } | undefined;
  try {
    const { asOf, muscles, earlier } = JSON.parse(row?.value_json ?? 'null') as { asOf: string; muscles: unknown; earlier?: Array<{ weeksAgo: number; muscles: unknown }> };
    const age = daysBetween(asOf, today);
    if (!(age >= 0 && age <= VERDICT_DAYS)) return null;
    return { asOf, muscles: saidOf(muscles), earlier: (earlier ?? []).map((e) => ({ weeksAgo: Number(e.weeksAgo), muscles: saidOf(e.muscles) })) };
  } catch {
    return null;
  }
}

const musclesIn = (group: BodyGroup): string[] => Object.keys(GROUP_OF).filter((muscle) => GROUP_OF[muscle] === group);

/** What most of a part's muscles are doing. Null: not known. */
function verdictOf(group: BodyGroup, said: Said): Verdict | null {
  const all = musclesIn(group).map((muscle) => said.get(muscle));
  const count = (verdict: Verdict) => all.filter((v) => v === verdict).length;
  return VERDICTS.reduce<Verdict | null>((best, v) => (count(v) > (best ? count(best) : 0) ? v : best), null);
}

export function bodyView(db: Database.Database, memberId: string, today: string) {
  const known = library(db, memberId);
  const days = db.prepare(`
    SELECT exercise, performed_on AS day, COUNT(*) AS n FROM fitness_sets
    WHERE member_id = ? AND kind = 'working' AND performed_on <= ? AND performed_on >= date(?, '-90 days')
    GROUP BY exercise, performed_on ORDER BY performed_on DESC
  `).all(memberId, today, today) as Array<{ exercise: string; day: string; n: number }>;
  const trained = new Map<BodyGroup, Map<string, number>>();
  for (const { exercise, day, n } of days) {
    for (const group of groupsOf(known.get(exercise.toLowerCase())?.primary ?? [])) {
      const byDay = trained.get(group) ?? new Map<string, number>();
      byDay.set(day, (byDay.get(day) ?? 0) + n);
      trained.set(group, byDay);
    }
  }
  const said = verdicts(db, memberId, today);
  return {
    /** The day the verdicts were worked out; null when there are none recent enough. */
    verdictsAsOf: said?.asOf ?? null,
    groups: BODY_GROUPS.map((group) => {
      const byDay = trained.get(group) ?? new Map<string, number>();
      const last = [...byDay].find(([day]) => day < today);
      return {
        group,
        setsToday: byDay.get(today) ?? 0,
        last: last ? { date: last[0], sets: last[1] } : null,
        recovering: last !== undefined && daysBetween(last[0], today) <= RECOVERING_DAYS,
        verdict: said ? verdictOf(group, said.muscles) : null,
        muscles: musclesIn(group).flatMap((muscle) => {
          const verdict = said?.muscles.get(muscle);
          return verdict ? [{ muscle, verdict }] : [];
        }),
      };
    }),
    /** The same verdicts some weeks ago, oldest first. A part that was not known then is left out. */
    earlier: (said?.earlier ?? []).sort((a, b) => b.weeksAgo - a.weeksAgo).map(({ weeksAgo, muscles }) => ({
      weeksAgo,
      verdicts: Object.fromEntries(BODY_GROUPS.flatMap((group) => {
        const verdict = verdictOf(group, muscles);
        return verdict ? [[group, verdict]] : [];
      })),
    })),
  };
}
