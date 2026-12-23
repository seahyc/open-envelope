import { describe, expect, it } from 'vitest';
import { buildPlan, defaultBucket, type PlanSettings } from '../../src/server/services/levels.js';

const settings: PlanSettings = { withdrawalRate: 0.04, buckets: {}, luxuries: [] };
const input = {
  byCategory: new Map([
    ['expenses.personal-expenses.housing', 2_000_00],
    ['expenses.personal-expenses.food', 1_000_00],
    ['expenses.personal-expenses.retail', 400_00],
    ['expenses.personal-expenses.overseas-travel', 300_00],
    ['expenses.personal-expenses.income-tax', 700_00],
  ]),
  unsortedCents: 100_00, months: ['2026-06'], settings, fundsCents: 900_000_00, provisional: [] as string[],
};

describe('the five levels', () => {
  it('costs each level from yearly spending', () => {
    const plan = buildPlan(input);
    expect(plan.levels.map((level) => level.yearlyCents)).toEqual([
      12 * 2_500_00, // housing and half of food
      12 * 2_950_00, // and half of the comforts: food's other half and retail
      12 * 3_800_00, // and the rest, unsorted money too, tax aside
      null, null,
    ]);
    expect(plan).toMatchObject({ current: 'vitality', next: 'independence', stillNeededCents: 12 * 3_800_00 * 25 - 900_000_00 });
  });

  it('prices freedom only once luxuries are named', () => {
    const plan = buildPlan({ ...input, settings: { ...settings, luxuries: [{ name: 'Boat', yearlyCents: 10_000_00, level: 'freedom' }] } });
    expect(plan.levels[3]!.yearlyCents).toBe(12 * 3_800_00 + 10_000_00);
    expect(plan.levels[4]!.yearlyCents).toBeNull();
  });

  it('shows costs but claims no level while anything is missing', () => {
    for (const gap of [{ provisional: ['A month is missing.'] }, { fundsCents: null }]) {
      const plan = buildPlan({ ...input, ...gap });
      expect(plan.levels[0]!.yearlyCents).toBe(12 * 2_500_00);
      expect(plan).toMatchObject({ current: null, stillNeededCents: null, fundsCents: null });
      expect(plan.levels.every((level) => level.progress === null)).toBe(true);
    }
  });

  it('follows the owner’s rate and categories', () => {
    const plan = buildPlan({ ...input, settings: { ...settings, withdrawalRate: 0.05, buckets: { 'expenses.personal-expenses.retail': 'essential' } } });
    expect(plan.levels[0]).toMatchObject({ yearlyCents: 12 * 2_900_00, neededCents: 12 * 2_900_00 * 20 });
  });

  it('files categories by the book’s lists', () => {
    expect(defaultBucket('exp.food.groceries')).toBe('essential');
    expect(defaultBucket('exp.food.dining')).toBe('comfort');
    expect(defaultBucket('exp.income-tax')).toBe('left-out');
    expect(defaultBucket('exp.something-new')).toBe('lifestyle');
  });
});
