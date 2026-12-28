/**
 * A training program: days, each a list of slots. A slot is one movement of the day with its choices in
 * order of preference; the person does one of them. Choices keep the group name they had where the
 * program came from, so it can be shown there exactly as it was written.
 */
export class ProgramError extends Error {}

export interface SetTarget {
  kind: 'working' | 'warmup';
  /** The most reps to do (or null for a timed set). */
  reps: number | null;
  durationS: number | null;
  weightKg: number | null;
}

export interface ProgramChoice {
  exercise: string;
  group: string | null;
  restS: number | null;
  notes: string | null;
  sets: SetTarget[];
}

export interface ProgramDay {
  key: string;
  name: string;
  /** 1 is Monday, 7 is Sunday. */
  weekdays: number[];
  notes: string | null;
  /** Something short for any of its weekdays, beside the day's training rather than instead of it. */
  optional?: true;
  slots: ProgramChoice[][];
}

type Raw = Record<string, unknown>;

const object = (value: unknown, field: string): Raw => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProgramError(`${field} must be an object`);
  return value as Raw;
};
const list = (value: unknown, field: string, max: number, min = 1): unknown[] => {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw new ProgramError(`${field} must be a list of ${min} to ${max}`);
  return value;
};
const text = (value: unknown, field: string, max = 200): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new ProgramError(`${field} must be text up to ${max}`);
  return value.trim();
};
const maybeText = (value: unknown, field: string, max: number): string | null =>
  value === undefined || value === null || value === '' ? null : text(value, field, max);
const maybeNumber = (value: unknown, field: string, max: number): number | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) throw new ProgramError(`${field} must be 0 to ${max}`);
  return value;
};

/** The days of a program, checked. Anything unexpected refuses the whole program rather than losing part of it. */
export function parseDays(value: unknown): ProgramDay[] {
  return list(value, 'days', 14).map((rawDay, d) => {
    const day = object(rawDay, `days[${d}]`);
    const weekdays = list(day.weekdays ?? [], `days[${d}].weekdays`, 7, 0);
    if (weekdays.some((w) => !Number.isInteger(w) || (w as number) < 1 || (w as number) > 7)) throw new ProgramError(`days[${d}].weekdays are 1 to 7`);
    return {
      key: text(day.key, `days[${d}].key`, 64),
      name: text(day.name, `days[${d}].name`),
      weekdays: weekdays as number[],
      notes: maybeText(day.notes, `days[${d}].notes`, 2000),
      ...(day.optional === true ? { optional: true as const } : {}),
      slots: list(day.slots, `days[${d}].slots`, 40).map((rawSlot, s) =>
        list(rawSlot, `days[${d}].slots[${s}]`, 10).map((rawChoice) => {
          const at = `days[${d}].slots[${s}]`;
          const choice = object(rawChoice, at);
          return {
            exercise: text(choice.exercise, `${at}.exercise`),
            group: maybeText(choice.group, `${at}.group`, 60),
            restS: maybeNumber(choice.restS, `${at}.restS`, 3600),
            notes: maybeText(choice.notes, `${at}.notes`, 2000),
            sets: list(choice.sets, `${at}.sets`, 20, 0).map((rawSet) => {
              const set = object(rawSet, `${at}.sets`);
              if (set.kind !== 'working' && set.kind !== 'warmup') throw new ProgramError(`${at}.sets.kind must be working or warmup`);
              return {
                kind: set.kind,
                reps: maybeNumber(set.reps, `${at}.sets.reps`, 1000),
                durationS: maybeNumber(set.durationS, `${at}.sets.durationS`, 86_400),
                weightKg: maybeNumber(set.weightKg, `${at}.sets.weightKg`, 1000),
              };
            }),
          };
        })),
    };
  });
}
