import type Database from 'better-sqlite3';
import { hh } from '../lib/tenancy.js';

/**
 * The five financial dreams in Tony Robbins, "MONEY Master the Game" (Simon & Schuster, 2014),
 * section 3, "What's the Price of Your Dreams?". What each level covers is the book's. How this
 * household's categories map to a level, and the withdrawal rate, are ours and the owner can change them.
 */
export const LEVEL_SOURCE = {
  book: 'MONEY Master the Game, Tony Robbins (2014)',
  chapter: 'What’s the Price of Your Dreams?',
  url: 'https://www.google.com/books/edition/_/y8nNCwAAQBAJ?gbpv=1&bsq=financial%20vitality',
};

export type LevelId = 'security' | 'vitality' | 'independence' | 'freedom' | 'absolute';
export const LEVELS: Array<{ id: LevelId; name: string; covers: string }> = [
  { id: 'security', name: 'Security', covers: 'Home, utilities, household food, transport and insurance, without having to work.' },
  { id: 'vitality', name: 'Vitality', covers: 'Security, plus half of clothing, dining and entertainment, and small indulgences.' },
  { id: 'independence', name: 'Independence', covers: 'Your current lifestyle, without having to work.' },
  { id: 'freedom', name: 'Freedom', covers: 'Independence, plus two or three significant luxuries.' },
  { id: 'absolute', name: 'Absolute freedom', covers: 'Whatever you want, whenever you want it.' },
];

export type Bucket = 'essential' | 'split' | 'comfort' | 'lifestyle' | 'left-out';
export const BUCKETS: Bucket[] = ['essential', 'split', 'comfort', 'lifestyle', 'left-out'];

export interface Luxury { name: string; yearlyCents: number; level: 'freedom' | 'absolute' }
export interface PlanSettings {
  /** Share of the money taken out each year. The book works with 5%; this starts at 4%, which asks for more. */
  withdrawalRate: number;
  buckets: Record<string, Bucket>;
  luxuries: Luxury[];
}
export const DEFAULT_WITHDRAWAL_RATE = 0.04;
export const BOOK_WITHDRAWAL_RATE = 0.05;

export interface PlanCategory { categoryId: string; label: string; bucket: Bucket; yearlyCents: number }
export interface Level {
  id: LevelId;
  name: string;
  covers: string;
  /** Yearly cost. Null until the owner names what this level adds. */
  yearlyCents: number | null;
  /** Money needed to pay for that at the withdrawal rate. */
  neededCents: number | null;
  /** Share of it already there. Null until every balance and month is in. */
  progress: number | null;
}
export interface Plan {
  levels: Level[];
  /** Highest level already paid for; null when none is, or when it cannot be known yet. */
  current: LevelId | null;
  next: LevelId | null;
  stillNeededCents: number | null;
  fundsCents: number | null;
  /** Why the costs may still move. Empty when they are settled. */
  provisional: string[];
  /** Months the yearly cost is worked out from. */
  months: string[];
  categories: PlanCategory[];
  unsortedYearlyCents: number;
  settings: PlanSettings;
}

/** Ours: which of the book's lists a category belongs to. */
export function defaultBucket(categoryId: string): Bucket {
  if (/income-tax|^exp\.tax/.test(categoryId)) return 'left-out';
  if (/dining|restaurant|hawker/.test(categoryId)) return 'comfort';
  if (/grocer/.test(categoryId)) return 'essential';
  if (/(?:^|\.)food$/.test(categoryId)) return 'split';
  if (/housing|utilit|(?:^|\.)home|transport|insurance|phone|medical|health|parents/.test(categoryId)) return 'essential';
  if (/retail|clothing|shopping|entertainment|gym/.test(categoryId)) return 'comfort';
  return 'lifestyle';
}

export function categoryName(categoryId: string): string {
  const leaf = categoryId.split('.').pop()!.replace(/-/g, ' ');
  return leaf.charAt(0).toUpperCase() + leaf.slice(1);
}

export function buildPlan(input: {
  byCategory: Map<string, number>;
  unsortedCents: number;
  months: string[];
  settings: PlanSettings;
  /** Null until every balance is in. */
  fundsCents: number | null;
  provisional: string[];
}): Plan {
  const { settings, months, fundsCents } = input;
  const yearly = (cents: number) => Math.max(0, Math.round((cents / Math.max(1, months.length)) * 12));
  const categories = [...input.byCategory]
    .map(([categoryId, cents]) => ({
      categoryId, label: categoryName(categoryId), bucket: settings.buckets[categoryId] ?? defaultBucket(categoryId), yearlyCents: yearly(cents),
    }))
    .filter((row) => row.yearlyCents > 0)
    .sort((a, b) => b.yearlyCents - a.yearlyCents);
  const sum = (bucket: Bucket) => categories.filter((row) => row.bucket === bucket).reduce((acc, row) => acc + row.yearlyCents, 0);
  const unsorted = yearly(input.unsortedCents);
  const known = months.length > 0;

  const security = sum('essential') + Math.round(sum('split') / 2);
  const comforts = sum('comfort') + Math.round(sum('split') / 2);
  const vitality = security + Math.round(comforts / 2);
  const independence = security + comforts + sum('lifestyle') + unsorted;
  const luxury = (level: Luxury['level']) => settings.luxuries.filter((row) => row.level === level);
  const add = (rows: Luxury[]) => rows.reduce((acc, row) => acc + row.yearlyCents, 0);
  const freedom = luxury('freedom').length > 0 ? independence + add(luxury('freedom')) : null;
  const absolute = luxury('absolute').length > 0 ? (freedom ?? independence) + add(luxury('absolute')) : null;
  const costs: Record<LevelId, number | null> = { security, vitality, independence, freedom, absolute };

  const settled = known && input.provisional.length === 0 && fundsCents !== null;
  const levels: Level[] = LEVELS.map((level) => {
    const cost = known ? costs[level.id] : null;
    const needed = cost === null ? null : Math.round(cost / settings.withdrawalRate);
    return {
      ...level, yearlyCents: cost, neededCents: needed,
      progress: settled && needed !== null && needed > 0 ? Math.min(1, Math.max(0, fundsCents! / needed)) : null,
    };
  });
  const reached = settled ? levels.filter((level) => level.progress === 1) : [];
  const next = levels.find((level) => level.progress !== 1) ?? null;
  return {
    levels,
    current: reached[reached.length - 1]?.id ?? null,
    next: next?.id ?? null,
    stillNeededCents: settled && next?.neededCents != null ? Math.max(0, next.neededCents - fundsCents!) : null,
    fundsCents: settled ? fundsCents : null,
    provisional: input.provisional,
    months, categories, unsortedYearlyCents: unsorted, settings,
  };
}

const EMPTY: PlanSettings = { withdrawalRate: DEFAULT_WITHDRAWAL_RATE, buckets: {}, luxuries: [] };

/** The owner's own choices for the plan, one row per household. */
export class PlanSettingsStore {
  constructor(private db: Database.Database) {}

  read(household = hh()): PlanSettings {
    const row = this.db.prepare('SELECT settings FROM plan_settings WHERE household_id = ?').get(household) as { settings: string } | undefined;
    return row ? { ...EMPTY, ...(JSON.parse(row.settings) as Partial<PlanSettings>) } : { ...EMPTY };
  }

  save(changes: Partial<PlanSettings>, household = hh()): PlanSettings {
    const next = { ...this.read(household), ...changes };
    this.db.prepare(`
      INSERT INTO plan_settings (household_id, settings, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (household_id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at
    `).run(household, JSON.stringify(next), Date.now());
    return next;
  }
}
