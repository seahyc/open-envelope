import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../src/server/db/migrations.js';
import { EvidenceSorter, isPerson, payeeAndMemo, payeeKey } from '../../src/server/categoriser/evidence.js';
import type { CategorySchema } from '../../src/server/categoriser/schema.js';
import { MAX_QUESTIONS, SortingService } from '../../src/server/services/sorting-service.js';

const node = (id: string, kind: string, name: string) => ({ id, kind, path: [name] });
const schema = { categories: [
  node('expenses.personal-expenses.food', 'expense', 'Food'),
  node('expenses.personal-expenses.housing', 'expense', 'Housing'),
  node('expenses.personal-expenses.retail', 'expense', 'Retail'),
  node('expenses.personal-expenses.medical', 'expense', 'Medical'),
  node('income.active-income.work-salary', 'income', 'Work salary'),
  node('transfer', 'transfer', 'Transfer'),
] } as unknown as CategorySchema;

describe('sorting by evidence', () => {
  let db: Database.Database;
  let sorting: SortingService;
  let n = 0;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    db.prepare("INSERT INTO accounts (id, name, aliases, account_group, created_at) VALUES ('bank', 'Bank', '[]', 'budget', 0)").run();
    sorting = new SortingService(db, schema);
  });
  afterEach(() => db.close());

  const pay = (merchant: string, cents: number) => {
    const id = `t${String(n++).padStart(3, '0')}`;
    db.prepare("INSERT INTO transactions (id, account_id, timestamp, amount_cents, currency, merchant_text, state, category, observation_ids, created_at, updated_at) VALUES (?, 'bank', ?, ?, 'SGD', ?, 'posted', NULL, '[]', 0, 0)")
      .run(id, Date.UTC(2026, 5, 1) + n, cents, merchant);
    return id;
  };
  const category = (id: string) => (db.prepare('SELECT category FROM transactions WHERE id = ?').get(id) as { category: string | null }).category;
  const remember = (key: string, categoryId: string, flag = 0) =>
    db.prepare('INSERT INTO merchant_memory (merchant_key, category_id, count, flag_ask) VALUES (?, ?, 3, ?)').run(key, categoryId, flag);

  it('gives one payee one key', () => {
    expect(payeeKey('ACME CAFE OTHR lunch')).toBe('ACME CAFE');
    expect(payeeAndMemo('ACME CAFE OTHR lunch')).toEqual({ payee: 'ACME CAFE', memo: 'LUNCH' });
    expect(payeeKey('GRAB A 1ABC2DEF')).toBe('GRAB');
    expect(isPerson('ABXX CDXX OTHR gift')).toBe(true);
  });

  it('knows more well-known businesses, but leaves a masked name alone', () => {
    const online = pay('PINDUODUO', -20_00);
    const noodles = pay('ACME UDON HOUSE', -10_00);
    const person = pay('ACME UDXX OTHR', -30_00);
    sorting.settle();
    expect(category(online)).toMatch(/retail/);
    expect(category(noodles)).toMatch(/food/);
    expect(category(person)).toBeNull();
  });

  it('settles a known business and leaves an unknown one unsorted', () => {
    const known = pay('LAZADA SINGAPORE', -20_00);
    const unknown = pay('JOLLY JOINERY', -900_00);
    expect(sorting.settle()).toEqual({ 'known business': 1 });
    expect(category(known)).toBe('expenses.personal-expenses.retail');
    expect(category(unknown)).toBeNull();
  });

  it('follows an earlier answer only when it was always the same', () => {
    const evidence = new EvidenceSorter(db, schema);
    remember('JOLLY JOINERY', 'expenses.personal-expenses.housing');
    expect(evidence.find('JOLLY JOINERY', -5_00)).toMatchObject({ categoryId: 'expenses.personal-expenses.housing', why: 'your earlier answer' });
    expect(evidence.find('JOLLY JOINERY', 5_00)).toBeNull();
    remember('JOLLY JOINERY', 'expenses.personal-expenses.food');
    expect(evidence.find('JOLLY JOINERY', -5_00)).toBeNull();
  });

  it('never settles a payee marked always ask, but passes on what it found', () => {
    remember('LAZADA', 'expenses.personal-expenses.food', 1);
    const id = pay('LAZADA', -20_00);
    expect(sorting.settle()).toEqual({});
    expect(category(id)).toBeNull();
    expect(sorting.questions().questions[0]).toMatchObject({ suggestion: { categoryId: 'expenses.personal-expenses.retail' } });
  });

  it('does not take a person for a business that shares the name', () => {
    expect(new EvidenceSorter(db, schema).find('CLINXX KOXX', -5_00)).toBeNull();
  });

  it('asks about the most money first and never more than the limit', () => {
    for (let i = 0; i < 20; i += 1) pay(`PAYEE ${'ABCDEFGHIJKLMNOPQRST'[i]}${'ABCDEFGHIJKLMNOPQRST'[i]}`, -(i + 1) * 100);
    pay('PAYEE TT', -50_00);
    const list = sorting.questions();
    expect(list.questions).toHaveLength(MAX_QUESTIONS);
    expect(list.questions[0]).toMatchObject({ count: 2, totalCents: -70_00 });
    expect(list.rest).toMatchObject({ payees: 5, payments: 5, totalCents: 15_00 });
    expect(list.covers).toBeCloseTo(245 / 260);
  });

  it('stops asking once what is left hardly matters', () => {
    pay('JOLLY JOINERY', -1_000_00);
    pay('TINY TREATS', -5_00);
    const { questions, rest } = sorting.questions();
    expect(questions).toHaveLength(1);
    expect(rest).toMatchObject({ payees: 1, totalCents: 5_00 });
  });

  it('answers a group, remembers it, and undoes both', () => {
    const ids = [pay('JOLLY JOINERY', -900_00), pay('JOLLY JOINERY', -100_00)];
    const { undoId, changed } = sorting.answer(ids, 'expenses.personal-expenses.housing', true);
    expect(changed).toBe(2);
    expect(category(ids[0]!)).toBe('expenses.personal-expenses.housing');
    const next = pay('JOLLY JOINERY', -5_00);
    sorting.settle();
    expect(category(next)).toBe('expenses.personal-expenses.housing');

    expect(sorting.undo(undoId)).toBe(2);
    expect(category(ids[0]!)).toBeNull();
    const after = pay('JOLLY JOINERY', -6_00);
    sorting.settle();
    expect(category(after)).toBeNull();
    expect(() => sorting.undo(undoId)).toThrow();
    expect(() => sorting.answer(ids, 'made-up', false)).toThrow();
  });

  it('puts a question away and brings it back', () => {
    pay('JOLLY JOINERY', -900_00);
    sorting.later(sorting.questions().questions[0]!.key);
    expect(sorting.questions()).toMatchObject({ questions: [], unsortedPayments: 1 });
    sorting.askAgain();
    expect(sorting.questions().questions).toHaveLength(1);
  });

  it('pages, filters and searches the ledger', () => {
    for (let i = 0; i < 70; i += 1) pay('ACME CAFE', -1_00);
    pay('JOLLY JOINERY', 12_00);
    const first = sorting.activity();
    const second = sorting.activity({ before: first.next! });
    expect(new Set([...first.rows, ...second.rows].map((row) => row.id)).size).toBe(71);
    expect(second.next).toBeNull();
    expect(sorting.activity({ filter: 'in' }).rows).toHaveLength(1);
    expect(sorting.activity({ search: 'jolly' }).rows).toHaveLength(1);
    expect(sorting.activity({ search: '100%' }).rows).toHaveLength(0);
  });
});
