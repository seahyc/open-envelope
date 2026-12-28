import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../src/server/db/migrations.js';
import { BudgetService, type BudgetState } from '../../src/server/services/budget-service.js';

const at = (day: string) => Date.parse(`${day}T12:00:00+08:00`);
const midnight = (day: string) => Date.parse(`${day}T00:00:00+08:00`);
const FOOD = 'expenses.personal-expenses.food';
const FUN = 'expenses.personal-expenses.entertainment';
const HOME = 'expenses.personal-expenses.housing';
const TRIP = 'expenses.personal-expenses.overseas-travel';

describe('BudgetService', () => {
  let db: Database.Database;
  let budget: BudgetService;
  let now: number;
  let n = 0;

  beforeEach(() => {
    now = at('2026-07-16');
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    db.prepare("INSERT INTO accounts (id, name, aliases, account_group, created_at) VALUES ('bank', 'Bank', '[]', 'budget', 0)").run();
    budget = new BudgetService(db, () => now);
  });
  afterEach(() => db.close());

  const tx = (day: string, cents: number, category: string | null, merchant = 'SHOP') =>
    db.prepare("INSERT INTO transactions (id, account_id, timestamp, amount_cents, currency, merchant_text, state, category, observation_ids, created_at, updated_at) VALUES (?, 'bank', ?, ?, 'SGD', ?, 'posted', ?, '[]', 0, 0)")
      .run(`t${n++}`, at(day), cents, merchant, category);
  const statement = (month: string, last: number) =>
    db.prepare("INSERT INTO statement_periods (id, account_id, start_date, end_date, opening_balance_cents, closing_balance_cents, status, created_at) VALUES (?, 'bank', ?, ?, 0, 0, 'balanced', 0)")
      .run(`p${n++}`, midnight(`${month}-01`), midnight(`${month}-${last}`));

  /** January to June: 5,000 in; food 400 to 900, housing 1,000, fun 200 each month; one trip. */
  function halfYear() {
    const lastDay = [31, 28, 31, 30, 31, 30];
    [400_00, 600_00, 500_00, 900_00, 600_00, 600_00].forEach((food, i) => {
      const month = `2026-0${i + 1}`;
      statement(month, lastDay[i]!);
      tx(`${month}-25`, 5_000_00, 'income.active-income.work-salary', 'EMPLOYER');
      tx(`${month}-05`, -food, FOOD);
      tx(`${month}-06`, -1_000_00, HOME, 'LANDLORD');
      tx(`${month}-07`, -200_00, FUN);
    });
    tx('2026-03-15', -900_00, TRIP, 'ACME AIR');
  }
  const accept = (changes: Record<string, number> = {}) => {
    const amounts = Object.fromEntries(budget.state(true).proposals[0]!.lines.map((line) => [line.name, line.monthlyCents]));
    budget.start({ ...amounts, ...changes });
  };
  const line = (state: BudgetState, name: string) => state.lines.find((row) => row.name === name)!;

  it('says what it waits for instead of proposing from too little', () => {
    statement('2026-06', 30);
    const state = budget.state();
    expect(state).toMatchObject({ started: false, proposals: [], lines: [], safe: { cents: null } });
    expect(state.waiting).toContain('3 full months');
  });

  it('proposes the middle month, sets yearly costs aside, and changes nothing until accepted', () => {
    halfYear();
    tx('2026-04-20', -8_000_00, HOME, 'ACME SOFA');
    const [plan] = budget.state().proposals;
    expect(plan!.lines.map(({ name, kind, monthlyCents }) => [name, kind, monthlyCents])).toEqual([
      ['Food', 'everyday', 600_00],
      ['Entertainment', 'everyday', 200_00],
      ['Everything else', 'everyday', 10_00],
      ['Housing', 'bill', 1_000_00],
      // Seen once, so a twelfth of it.
      ['Overseas travel', 'yearly', 80_00],
    ]);
    expect(plan!.basis!.oneOffs).toEqual([{ name: 'Acme Sofa', month: '2026-04', cents: 8_000_00 }]);
    expect(plan!.basis!.incomeCents).toBe(5_000_00);
    expect(budget.state().started).toBe(false);
    expect(db.prepare('SELECT COUNT(*) AS n FROM envelopes').get()).toEqual({ n: 0 });
  });

  it('plans for spending that has no category, and says how much of it there is', () => {
    halfYear();
    for (let month = 1; month <= 6; month++) tx(`2026-0${month}-09`, -300_00, null, `SHOP ${month}`);
    const [plan] = budget.state().proposals;
    expect(plan!.lines.find((row) => row.name === 'Everything else')!.monthlyCents).toBe(300_00);
    expect(plan!.basis!.unsortedShare).toBeCloseTo(1800 / (3600 + 6000 + 1200 + 900 + 1800));
  });

  it('never shows a month with nothing in it as a cheap one', () => {
    halfYear();
    accept();
    const state = budget.state();
    expect(state.safe).toMatchObject({ cents: null, perDayCents: null });
    expect(state.partial).toMatchObject({ complete: false, seenTo: null, nothingFrom: ['Bank'] });
    expect(state.partial.note).toContain('Nothing has been seen for Jul 2026');
  });

  it('works out what is safe to spend, with bills and yearly money kept back', () => {
    halfYear();
    accept();
    tx('2026-07-10', -100_00, FOOD);
    tx('2026-07-11', -40_00, null, 'WHO KNOWS');
    const state = budget.state();
    // 600 + 200 + 10, less 140 spent. The unpaid 1,000 of housing is not in it.
    expect(state.safe).toMatchObject({ cents: 670_00, daysLeft: 16, perDayCents: 41_87 });
    expect(state.unsorted).toEqual({ count: 1, cents: 40_00 });
    expect(state.partial.note).toContain('last payment seen was on 11 Jul 2026');
    tx('2026-07-12', -1_050_00, HOME, 'LANDLORD');
    expect(budget.state().safe.cents).toBe(620_00);
  });

  it('judges a yearly line over its year, and keeps a one-off out and named', () => {
    halfYear();
    accept();
    tx('2026-07-10', -500_00, TRIP, 'ACME AIR');
    tx('2026-07-11', -3_000_00, FOOD, 'ACME BANQUET');
    let state = budget.state();
    expect(line(state, 'Overseas travel')).toMatchObject({ yearCents: 960_00, spentCents: 500_00, leftCents: 460_00 });
    expect(state.oneOffs).toEqual([{ name: 'Acme Banquet', month: '2026-07', cents: 3_000_00 }]);
    expect(line(state, 'Food').spentCents).toBe(0);
    expect(state.safe.cents).toBe(810_00);
    now = at('2026-08-20');
    state = budget.state();
    expect(line(state, 'Overseas travel')).toMatchObject({ spentCents: 0, leftCents: 460_00 });
    now = at('2027-07-20');
    expect(line(budget.state(), 'Overseas travel').leftCents).toBe(960_00);
  });

  it('offers one move for an overspend, for this month only', () => {
    halfYear();
    accept();
    tx('2026-07-10', -250_00, FUN);
    const { move } = budget.state();
    expect(move).toMatchObject({ cents: 50_00, title: 'Move S$50 from Food to Entertainment' });
    budget.moveMoney(move!.fromId, move!.toId, move!.cents);
    let state = budget.state();
    expect(state.move).toBeNull();
    expect([line(state, 'Food').plannedCents, line(state, 'Entertainment').leftCents]).toEqual([550_00, 0]);
    expect(() => budget.moveMoney(move!.fromId, move!.toId, 551_00)).toThrow('does not have that much left');
    now = at('2026-08-05');
    state = budget.state();
    expect([line(state, 'Food').plannedCents, line(state, 'Entertainment').plannedCents]).toEqual([600_00, 200_00]);
  });

  it('offers no move when no line has room', () => {
    halfYear();
    accept();
    tx('2026-07-10', -250_00, FUN);
    tx('2026-07-10', -590_00, FOOD);
    expect(budget.state().move).toBeNull();
  });

  it('keeps an assistant proposal inert until a person accepts it', () => {
    halfYear();
    accept({ Food: 650_00 });
    const food = line(budget.state(), 'Food');
    expect(food.plannedCents).toBe(650_00);
    budget.propose('helper', 'First idea', [{ id: food.id, monthlyCents: 1_00 }]);
    const id = budget.propose('helper', 'Food has been lower', [{ id: food.id, monthlyCents: 500_00 }]);
    let state = budget.state();
    expect(line(state, 'Food').plannedCents).toBe(650_00);
    expect(state.proposals).toMatchObject([{ id, from: 'helper', lines: [{ name: 'Food', wasCents: 650_00, monthlyCents: 500_00 }] }]);
    budget.decide(id, true);
    state = budget.state();
    expect(line(state, 'Food').plannedCents).toBe(500_00);
    expect(state.proposals).toEqual([]);
    expect(() => budget.decide(id, true)).toThrow('no longer open');
  });

  it('refuses an acceptance of something other than what is proposed', () => {
    halfYear();
    expect(() => budget.start({ Food: 1_00 })).toThrow('has changed');
    accept();
    accept({ Food: 700_00 });
    expect(budget.state().lines).toHaveLength(5);
    expect(line(budget.state(), 'Food').plannedCents).toBe(700_00);
  });
});
