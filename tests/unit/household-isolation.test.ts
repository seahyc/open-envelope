import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../src/server/db/migrations.js';
import { DEFAULT_HOUSEHOLD_ID, runWithHousehold } from '../../src/server/lib/tenancy.js';
import { OnboardingService } from '../../src/server/services/onboarding-service.js';
import { BudgetService } from '../../src/server/services/budget-service.js';
import { CfoService, monthOf } from '../../src/server/services/cfo-service.js';
import { resolveCurrentMember } from '../../src/server/lib/member-identity.js';
import { MerchantMemory } from '../../src/server/categoriser/memory.js';
import { ReviewService } from '../../src/server/services/review-service.js';
import { CategoriserService } from '../../src/server/categoriser/service.js';

function insertAccount(db: Database.Database, householdId: string, id: string, name: string): void {
  db.prepare(`
    INSERT INTO accounts (id, household_id, name, aliases, account_group, created_at)
    VALUES (?, ?, ?, '[]', 'budget', ?)
  `).run(id, householdId, name, Date.now());
}

function insertTx(
  db: Database.Database,
  householdId: string,
  id: string,
  accountId: string,
  amount: number,
  merchant: string,
  category?: string,
): void {
  const now = Date.now();
  db.prepare(`
    INSERT INTO transactions (
      id, household_id, account_id, amount_cents, currency, timestamp, merchant_text,
      state, category, observation_ids, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'SGD', ?, ?, 'posted', ?, '[]', ?, ?)
  `).run(id, householdId, accountId, amount, now, merchant, category ?? null, now, now);
}

describe('household query isolation', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    const now = Date.now();
    db.prepare(
      "INSERT INTO households (id, name, currency, onboarding_step, created_at, updated_at) VALUES ('hh-2', 'Other couple', 'USD', 'complete', ?, ?)"
    ).run(now, now);

    insertAccount(db, DEFAULT_HOUSEHOLD_ID, 'acc-1', 'Alex Checking');
    insertAccount(db, 'hh-2', 'acc-2', 'Other Checking');
    insertTx(db, DEFAULT_HOUSEHOLD_ID, 'tx-1', 'acc-1', 600_000, 'PAYROLL', 'income');
    insertTx(db, 'hh-2', 'tx-2', 'acc-2', 9_999_999, 'SECRET PAY', 'income');
    db.prepare(
      "INSERT INTO household_members (id, household_id, name, email, created_at) VALUES ('m-alex', 'hh-1', 'Alex', 'alex@example.test', ?)"
    ).run(now);
    db.prepare(
      "INSERT INTO household_members (id, household_id, name, email, created_at) VALUES ('m-other', 'hh-2', 'Alex', 'other@example.test', ?)"
    ).run(now);
    db.prepare(
      "INSERT INTO envelopes (id, household_id, name, owner, created_at) VALUES ('env-1', 'hh-1', 'Groceries', 'shared', ?)"
    ).run(now);
    db.prepare(
      "INSERT INTO envelopes (id, household_id, name, owner, created_at) VALUES ('env-2', 'hh-2', 'Hidden', 'shared', ?)"
    ).run(now);
    // The budget is for the month in Singapore, whatever month that is when this runs.
    const month = monthOf(now);
    db.prepare(
      "INSERT INTO budget_allocations (id, household_id, envelope_id, month, allocated_cents, created_at) VALUES ('ba-1', 'hh-1', 'env-1', ?, 10000, ?)"
    ).run(month, now);
    db.prepare(
      "INSERT INTO budget_allocations (id, household_id, envelope_id, month, allocated_cents, created_at) VALUES ('ba-2', 'hh-2', 'env-2', ?, 888888, ?)"
    ).run(month, now);
  });

  it('onboarding counts only the current household', () => {
    const service = new OnboardingService(db);
    expect(service.accountCount()).toBe(1);
    expect(service.transactionCount()).toBe(1);
    expect(service.listMembers()).toEqual([{ name: 'Alex', email: 'alex@example.test' }]);

    runWithHousehold('hh-2', () => {
      expect(service.accountCount()).toBe(1);
      expect(service.transactionCount()).toBe(1);
      expect(service.listMembers()).toEqual([{ name: 'Alex', email: 'other@example.test' }]);
    });
  });

  it('the budget does not show or change the other household lines', () => {
    db.prepare(`UPDATE envelopes SET budget = '{"kind":"everyday","categories":[],"since":"2026-01","position":0}'`).run();
    const budget = new BudgetService(db);
    expect(budget.state().lines).toMatchObject([{ name: 'Groceries', plannedCents: 10_000 }]);
    runWithHousehold('hh-2', () => {
      expect(budget.state().lines).toMatchObject([{ name: 'Hidden', plannedCents: 888_888 }]);
      expect(() => budget.setAmount('env-1', 1)).toThrow('not in the budget');
      expect(() => budget.propose('helper', 'x', [{ id: 'env-1', monthlyCents: 1 }])).toThrow('not in the budget');
    });
  });

  it('the CFO snapshot does not list the other couple accounts or pay', () => {
    const cfo = new CfoService(db);
    cfo.savePlace({ name: 'Broker', kind: 'invested' });
    expect(cfo.snapshot().places.map((p) => p.name)).toContain('Broker');
    expect(cfo.snapshot().places.map((p) => p.id)).not.toContain('acc-2');

    const other = runWithHousehold('hh-2', () => cfo.snapshot());
    expect(other.places.map((p) => p.id)).toEqual(['acc-2']);
  });

  it('member identity stays inside the household', () => {
    const current = resolveCurrentMember(db, 'alex');
    expect(current?.email).toBe('alex@example.test');
    const other = runWithHousehold('hh-2', () => resolveCurrentMember(db, 'alex'));
    expect(other?.email).toBe('other@example.test');
  });

  it('review queue does not list the other couple', () => {
    db.prepare(`
      INSERT INTO review_queue (id, household_id, observation_id, document_hash, reason, detail, created_at)
      VALUES ('rev-1', 'hh-1', NULL, NULL, 'low_confidence_category', ?, ?)
    `).run(JSON.stringify({ transactionId: 'tx-1' }), Date.now());
    db.prepare(`
      INSERT INTO review_queue (id, household_id, observation_id, document_hash, reason, detail, created_at)
      VALUES ('rev-2', 'hh-2', NULL, NULL, 'low_confidence_category', ?, ?)
    `).run(JSON.stringify({ transactionId: 'tx-2' }), Date.now());
    const review = new ReviewService(db, new CategoriserService(db));
    expect(review.list().items.map((item) => item.id)).toEqual(['rev-1']);
    const other = runWithHousehold('hh-2', () => review.list());
    expect(other.items.map((item) => item.id)).toEqual(['rev-2']);
  });

  it('merchant memory does not leak rules across households', () => {
    const memory = new MerchantMemory(db);
    memory.add('Kopi Corner', 'food.hawker', 5);
    expect(memory.lookup('Kopi Corner')?.categoryId).toBe('food.hawker');
    const leaked = runWithHousehold('hh-2', () => memory.lookup('Kopi Corner'));
    expect(leaked).toBeNull();
  });
});
