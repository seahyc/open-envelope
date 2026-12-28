import crypto from 'crypto';
import type Database from 'better-sqlite3';
import { assertNotLLMSourced, type LLMSourcedData } from '../lib/llm-guards.js';
import { ownerOfHousehold } from '../lib/privacy.js';
import { hh } from '../lib/tenancy.js';
import { addMonths, CfoService, dayName, monthName, monthOf, monthsBetween, monthStart, type Cost } from './cfo-service.js';
import { titleCaseName } from './display-name.js';
import { categoryName } from './levels.js';

/**
 * The household's budget. A line is an envelope with a monthly amount; what was spent comes from the
 * CFO's own reading of the ledger, so home and budget never disagree. Nothing is planned until a
 * person accepts it, and an assistant can only propose.
 */

/** `bill`: kept back whether paid or not. `everyday`: what is safe to spend. `yearly`: set aside each month, judged over the year. */
export type LineKind = 'bill' | 'everyday' | 'yearly';

export interface BudgetLine {
  id: string;
  name: string;
  kind: LineKind;
  plannedCents: number;
  spentCents: number;
  /** For a yearly line, what is left of the year's amount. */
  leftCents: number;
  yearCents: number | null;
}
export interface ProposedLine { id: string | null; name: string; kind: LineKind; monthlyCents: number; wasCents: number | null; why: string }
export interface Proposal {
  /** `history` for the one worked out here. */
  id: string;
  from: string;
  reason: string;
  lines: ProposedLine[];
  /** Only for the one from history. */
  basis: {
    months: string[];
    averageCents: number;
    /** Share of that spending with no category. It is planned for, but not under its right name. */
    unsortedShare: number;
    /** Pay in the middle month; null when no pay is recorded. */
    incomeCents: number | null;
    oneOffs: Array<{ name: string; month: string; cents: number }>;
  } | null;
}
export interface BudgetState {
  month: string;
  started: boolean;
  lines: BudgetLine[];
  totals: { plannedCents: number; spentCents: number; leftCents: number };
  /** The most that is safe to spend. Null when nothing has been seen this month: that is not a cheap month. */
  safe: { cents: number | null; perDayCents: number | null; daysLeft: number; assumes: string[] };
  /** A month in progress is never complete. */
  partial: { complete: false; seenTo: number | null; nothingFrom: string[]; note: string };
  unsorted: { count: number; cents: number };
  /** Large payments this month that are not in any line. */
  oneOffs: Array<{ name: string; month: string; cents: number }>;
  move: { fromId: string; toId: string; cents: number; title: string; evidence: string } | null;
  proposals: Proposal[];
  /** Why there is no proposal from history, when there is none. */
  waiting: string | null;
}

interface LineMeta { kind: LineKind; categories: string[]; since: string; position: number }
interface StoredLine extends LineMeta { id: string; name: string; plannedCents: number }
interface Draft { name: string; kind: LineKind; categories: string[]; monthlyCents: number; why: string }

const REST = 'Everything else';
const MIN_MONTHS = 3;
const MAX_LINES = 8;
/** Smaller lines than this are folded into the rest. */
const MIN_SHARE = 0.02;
/** Seen in this share of months, or in each of the last three, a cost is monthly. Otherwise it is set aside for. */
const REGULAR_SHARE = 2 / 3;
const BILL = /housing|utilit|phone|insurance|parents|loan|(?:^|[.-])rent(?:$|[.-])/;
/** Moving less than this is not worth a tap. */
const MIN_MOVE = 10_00;
const DAY_MS = 86_400_000;

const total = (rows: Array<{ cents: number }>) => rows.reduce((acc, row) => acc + row.cents, 0);
const dollars = (cents: number) => `S$${Math.round(cents / 100).toLocaleString('en-SG')}`;
const toTen = (cents: number) => Math.max(10_00, Math.round(cents / 10_00) * 10_00);

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length === 0 ? 0 : sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export class BudgetError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) { super(message); }
}

export class BudgetService {
  private cfo: CfoService;

  constructor(private db: Database.Database, private now: () => number = Date.now) {
    this.cfo = new CfoService(db, now);
  }

  /** `again` also works out a fresh proposal from history when a budget is already running. */
  state(again = false): BudgetState {
    const now = this.now();
    const month = monthOf(now);
    const stored = this.stored(month);
    // A yearly line runs for twelve months from when it started, then begins again.
    const yearStart = (line: StoredLine) => addMonths(line.since, Math.floor((monthsBetween(line.since, month).length - 1) / 12) * 12);
    const from = stored.map(yearStart).sort()[0] ?? month;
    const history = this.cfo.spending(from);
    const lineOf = this.sorter(stored);
    // A yearly line is there for large payments, and a bill from someone paid most months is not a surprise.
    const usualPayee = (payee: string) => new Set(history.past.filter((cost) => cost.payee === payee).map((cost) => cost.month)).size >= MIN_MONTHS;
    const oneOff = (cost: Cost) => {
      const kind = lineOf(cost)?.kind;
      return history.isOneOff(cost) && kind !== 'yearly' && !(kind === 'bill' && usualPayee(cost.payee));
    };
    const thisMonth = history.recent.filter((cost) => cost.month === month);
    const counted = thisMonth.filter((cost) => !oneOff(cost));

    const lines = stored.map((line): BudgetLine => {
      const mine = (costs: Cost[]) => total(costs.filter((cost) => lineOf(cost) === line));
      const yearly = line.kind === 'yearly';
      const spent = mine(counted);
      const year = line.plannedCents * 12;
      return {
        id: line.id, name: line.name, kind: line.kind, plannedCents: line.plannedCents, spentCents: spent,
        leftCents: yearly ? year - mine(history.recent.filter((cost) => cost.month >= yearStart(line))) : line.plannedCents - spent,
        yearCents: yearly ? year : null,
      };
    });
    const started = lines.length > 0;
    const daysLeft = Math.round((monthStart(addMonths(month, 1)) - monthStart(month)) / DAY_MS) - new Date(now + 8 * 3_600_000).getUTCDate() + 1;
    const everyday = lines.filter((line) => line.kind === 'everyday').reduce((acc, line) => acc + line.leftCents, 0);
    // Bills and yearly costs take from it only once they go past their own amount.
    const over = lines.filter((line) => line.kind !== 'everyday').reduce((acc, line) => acc + Math.min(Math.max(0, -line.leftCents), Math.max(0, line.spentCents)), 0);
    const safe = started && thisMonth.length > 0 ? Math.max(0, everyday - over) : null;
    const sum = (pick: (line: BudgetLine) => number) => lines.reduce((acc, line) => acc + pick(line), 0);
    const unsorted = counted.filter((cost) => !cost.category);
    const plan = started && !again ? null : this.fromHistory(history.months.map((row) => row.month), history, stored);

    return {
      month,
      started,
      lines,
      totals: { plannedCents: sum((l) => l.plannedCents), spentCents: sum((l) => l.spentCents), leftCents: sum((l) => l.plannedCents - l.spentCents) },
      safe: {
        cents: safe,
        perDayCents: safe === null ? null : Math.floor(safe / daysLeft),
        daysLeft,
        assumes: [
          'Your bills and the money set aside for yearly costs are kept back, paid or not.',
          'Only payments seen so far are counted. Any not seen yet make it smaller.',
          'It does not look at your bank balance, or check that this month’s pay came in.',
        ],
      },
      partial: this.partial(month, history.accounts, thisMonth.length > 0),
      unsorted: { count: unsorted.length, cents: total(unsorted) },
      oneOffs: thisMonth.filter(oneOff).map(named),
      move: this.move(lines, daysLeft / new Date(monthStart(addMonths(month, 1)) - 1 + 8 * 3_600_000).getUTCDate()),
      proposals: [...(plan ? [plan.proposal] : []), ...this.asked(stored)],
      waiting: started || plan ? null
        : `A budget needs ${MIN_MONTHS} full months of statements to start from. There ${history.months.length === 1 ? 'is' : 'are'} ${history.months.length} so far.`,
    };
  }

  /** The person accepts the proposal from history, with any amounts they changed on the way. */
  start(amounts: Record<string, number>, source: LLMSourcedData['source'] = 'user'): void {
    assertNotLLMSourced({ source }, 'budget allocation INSERT/UPDATE');
    const month = monthOf(this.now());
    const before = this.stored(month);
    const history = this.cfo.spending(month);
    const plan = this.fromHistory(history.months.map((row) => row.month), history, before);
    if (!plan) throw new BudgetError(409, 'There are not enough full months to start from.');
    if (plan.drafts.length !== Object.keys(amounts).length || plan.drafts.some((line) => amounts[line.name] === undefined)) {
      throw new BudgetError(409, 'The proposal has changed since you opened it. Look again before you accept.');
    }
    const owner = ownerOfHousehold(this.db, hh())?.name.toLowerCase() ?? 'owner';
    this.db.transaction(() => {
      this.db.prepare('UPDATE envelopes SET budget = NULL WHERE household_id = ?').run(hh());
      this.db.prepare('DELETE FROM budget_allocations WHERE household_id = ? AND month = ?').run(hh(), month);
      plan.drafts.forEach((line, position) => {
        const old = before.find((row) => row.name === line.name);
        const meta: LineMeta = { kind: line.kind, categories: line.categories, since: old?.since ?? month, position };
        if (old) {
          this.db.prepare('UPDATE envelopes SET budget = ?, monthly_target_cents = ? WHERE id = ?').run(JSON.stringify(meta), amounts[line.name], old.id);
        } else {
          this.db.prepare('INSERT INTO envelopes (id, household_id, name, owner, monthly_target_cents, budget, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(crypto.randomBytes(8).toString('hex'), hh(), line.name, owner, amounts[line.name], JSON.stringify(meta), this.now());
        }
      });
      // An assistant's idea was about the old plan.
      this.db.prepare("UPDATE budget_proposals SET status = 'dismissed', decided_at = ? WHERE household_id = ? AND status = 'open'").run(this.now(), hh());
    })();
  }

  /** From now on, this line gets this much a month. */
  setAmount(id: string, cents: number, source: LLMSourcedData['source'] = 'user'): void {
    assertNotLLMSourced({ source }, 'budget allocation INSERT/UPDATE');
    this.line(id);
    this.db.transaction(() => {
      this.db.prepare('UPDATE envelopes SET monthly_target_cents = ? WHERE id = ? AND household_id = ?').run(cents, id, hh());
      this.db.prepare('DELETE FROM budget_allocations WHERE envelope_id = ? AND household_id = ? AND month = ?').run(id, hh(), monthOf(this.now()));
    })();
  }

  /** This month only: takes from one line to cover another. */
  moveMoney(fromId: string, toId: string, cents: number, source: LLMSourcedData['source'] = 'user'): void {
    assertNotLLMSourced({ source }, 'budget allocation INSERT/UPDATE');
    const from = this.line(fromId);
    const to = this.line(toId);
    const left = this.state().lines.find((line) => line.id === fromId)!.leftCents;
    if (from.id === to.id || from.kind !== 'everyday' || to.kind === 'yearly' || cents > left) throw new BudgetError(409, `${from.name} does not have that much left.`);
    const month = monthOf(this.now());
    const write = this.db.prepare(`
      INSERT INTO budget_allocations (id, household_id, envelope_id, month, allocated_cents, created_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (envelope_id, month) DO UPDATE SET allocated_cents = excluded.allocated_cents
    `);
    this.db.transaction(() => {
      write.run(crypto.randomBytes(8).toString('hex'), hh(), from.id, month, from.plannedCents - cents, this.now());
      write.run(crypto.randomBytes(8).toString('hex'), hh(), to.id, month, to.plannedCents + cents, this.now());
    })();
  }

  /** An assistant's idea. It changes nothing until a person accepts it, and replaces that assistant's last one. */
  propose(by: string, reason: string, changes: Array<{ id: string; monthlyCents: number }>): string {
    for (const change of changes) this.line(change.id);
    const id = crypto.randomBytes(8).toString('hex');
    this.db.transaction(() => {
      this.db.prepare("UPDATE budget_proposals SET status = 'replaced', decided_at = ? WHERE household_id = ? AND proposed_by = ? AND status = 'open'").run(this.now(), hh(), by);
      this.db.prepare("INSERT INTO budget_proposals (id, household_id, proposed_by, reason, changes, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)")
        .run(id, hh(), by, reason, JSON.stringify(changes), this.now());
    })();
    return id;
  }

  decide(id: string, accept: boolean): void {
    const row = this.db.prepare("SELECT changes FROM budget_proposals WHERE id = ? AND household_id = ? AND status = 'open'").get(id, hh()) as { changes: string } | undefined;
    if (!row) throw new BudgetError(404, 'That proposal is no longer open.');
    this.db.transaction(() => {
      if (accept) for (const change of JSON.parse(row.changes) as Array<{ id: string; monthlyCents: number }>) this.setAmount(change.id, change.monthlyCents);
      this.db.prepare('UPDATE budget_proposals SET status = ?, decided_at = ? WHERE id = ?').run(accept ? 'accepted' : 'dismissed', this.now(), id);
    })();
  }

  // ---- working it out ---------------------------------------------------------------------------

  private stored(month: string): StoredLine[] {
    const rows = this.db.prepare(`
      SELECT e.id, e.name, e.budget, COALESCE(a.allocated_cents, e.monthly_target_cents, 0) AS planned FROM envelopes e
      LEFT JOIN budget_allocations a ON a.envelope_id = e.id AND a.month = ?
      WHERE e.household_id = ? AND e.budget IS NOT NULL
    `).all(month, hh()) as Array<{ id: string; name: string; budget: string; planned: number }>;
    return rows.map((row) => ({ ...(JSON.parse(row.budget) as LineMeta), id: row.id, name: row.name, plannedCents: row.planned }))
      .sort((a, b) => a.position - b.position);
  }

  private line(id: string): StoredLine {
    const line = this.stored(monthOf(this.now())).find((row) => row.id === id);
    if (!line) throw new BudgetError(404, 'That line is not in the budget.');
    return line;
  }

  /** Every cost has a line: what fits no other, or has no category yet, is in the rest. */
  private sorter(lines: StoredLine[]): (cost: Cost) => StoredLine | undefined {
    const byCategory = new Map(lines.flatMap((line) => line.categories.map((category) => [category, line] as const)));
    const rest = lines.find((line) => line.categories.length === 0);
    return (cost) => (cost.category ? byCategory.get(cost.category) : undefined) ?? rest;
  }

  /** The middle month for what comes back each month, and a twelfth of the year for what does not. */
  private fromHistory(months: string[], history: ReturnType<CfoService['spending']>, now: StoredLine[]): { proposal: Proposal; drafts: Draft[] } | null {
    if (months.length < MIN_MONTHS) return null;
    const costs = history.past.filter((cost) => !history.isOneOff(cost));
    const perMonth = (rows: Cost[]) => months.map((month) => Math.max(0, total(rows.filter((cost) => cost.month === month))));
    const groups = new Map<string, Cost[]>();
    for (const cost of costs) if (cost.category) groups.set(categoryName(cost.category), [...(groups.get(categoryName(cost.category)) ?? []), cost]);

    const average = total(costs) / months.length;
    const drafts = [...groups].map(([name, rows]): Draft => {
      const values = perMonth(rows);
      const seen = values.filter((value) => value > 0).length;
      const regular = seen >= months.length * REGULAR_SHARE || values.slice(-3).every((value) => value > 0);
      const categories = [...new Set(rows.map((cost) => cost.category!))];
      if (regular) {
        const since = values.slice(values.findIndex((value) => value > 0));
        return { name, categories, kind: BILL.test(categories.join(' ')) ? 'bill' : 'everyday', monthlyCents: median(since), why: `The middle of ${since.length} months` };
      }
      // Seen once, it is taken for a yearly cost however short the history is.
      const over = seen === 1 ? Math.max(12, months.length) : months.length;
      return { name, categories, kind: 'yearly', monthlyCents: values.reduce((a, b) => a + b, 0) / over, why: `Came up in ${seen} of ${months.length} months, so a part is set aside each month` };
    }).filter((line) => line.monthlyCents >= average * MIN_SHARE).sort((a, b) => b.monthlyCents - a.monthlyCents).slice(0, MAX_LINES);

    const placed = new Set(drafts.flatMap((line) => line.categories));
    const rest = perMonth(costs.filter((cost) => !cost.category || !placed.has(cost.category)));
    const order: LineKind[] = ['everyday', 'bill', 'yearly'];
    drafts.push({ name: REST, categories: [], kind: 'everyday', monthlyCents: median(rest), why: 'Small categories, and payments with no category yet' });
    drafts.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
    for (const line of drafts) line.monthlyCents = toTen(line.monthlyCents);

    const unsorted = total(costs.filter((cost) => !cost.category));
    const income = median(history.months.map((row) => row.inCents));
    return {
      drafts,
      proposal: {
        id: 'history',
        from: 'Your own history',
        reason: `From ${months.length} full months, ${monthName(months[0]!)} to ${monthName(months[months.length - 1]!)}.`,
        lines: drafts.map((line) => {
          const old = now.find((row) => row.name === line.name);
          return { id: old?.id ?? null, name: line.name, kind: line.kind, monthlyCents: line.monthlyCents, wasCents: old?.plannedCents ?? null, why: line.why };
        }),
        basis: {
          months,
          averageCents: Math.round(average),
          unsortedShare: total(costs) > 0 ? unsorted / total(costs) : 0,
          incomeCents: income > 0 ? Math.round(income) : null,
          oneOffs: history.past.filter(history.isOneOff).sort((a, b) => Math.abs(b.cents) - Math.abs(a.cents)).map(named),
        },
      },
    };
  }

  /** Open ideas from assistants, against today's amounts. */
  private asked(lines: StoredLine[]): Proposal[] {
    const rows = this.db.prepare("SELECT id, proposed_by, reason, changes FROM budget_proposals WHERE household_id = ? AND status = 'open' ORDER BY created_at DESC").all(hh()) as Array<{ id: string; proposed_by: string; reason: string; changes: string }>;
    return rows.map((row) => ({
      id: row.id,
      from: row.proposed_by,
      reason: row.reason,
      basis: null,
      lines: (JSON.parse(row.changes) as Array<{ id: string; monthlyCents: number }>).flatMap((change) => {
        const line = lines.find((l) => l.id === change.id);
        return line ? [{ id: line.id, name: line.name, kind: line.kind, monthlyCents: change.monthlyCents, wasCents: line.plannedCents, why: '' }] : [];
      }),
    }));
  }

  private partial(month: string, accounts: ReturnType<CfoService['spending']>['accounts'], seen: boolean): BudgetState['partial'] {
    const start = monthStart(month);
    const nothingFrom = accounts.filter((place) => (place.latestTransactionAt ?? 0) < start).map((place) => place.name);
    const seenTo = seen ? Math.max(...accounts.map((place) => place.latestTransactionAt ?? 0)) : null;
    const name = monthName(month);
    return {
      complete: false,
      seenTo,
      nothingFrom,
      note: seenTo === null
        ? `Nothing has been seen for ${name} yet, so it is too early to say what is left.`
        : `${name} is not complete: the last payment seen was on ${dayName(seenTo)}.${nothingFrom.length > 0 ? ` Nothing yet from ${nothingFrom.join(', ')}.` : ''} Real spending may be higher.`,
    };
  }

  /** The largest overspend, covered from the line with the most to spare at its usual pace. */
  private move(lines: BudgetLine[], monthLeft: number): BudgetState['move'] {
    const over = lines.filter((line) => line.kind !== 'yearly' && line.leftCents < 0).sort((a, b) => a.leftCents - b.leftCents)[0];
    if (!over) return null;
    const spare = (line: BudgetLine) => line.leftCents - line.plannedCents * monthLeft;
    const from = lines.filter((line) => line.kind === 'everyday' && line !== over).sort((a, b) => spare(b) - spare(a))[0];
    const cents = from ? Math.floor(Math.min(-over.leftCents, spare(from)) / 100) * 100 : 0;
    if (!from || cents < MIN_MOVE) return null;
    return {
      fromId: from.id, toId: over.id, cents,
      title: `Move ${dollars(cents)} from ${from.name} to ${over.name}`,
      evidence: `${over.name} is ${dollars(-over.leftCents)} over. ${from.name} has ${dollars(from.leftCents)} left, more than it usually needs for the rest of the month. This changes this month only.`,
    };
  }
}

function named(cost: Cost): { name: string; month: string; cents: number } {
  return { name: titleCaseName(cost.payee) || cost.payee, month: cost.month, cents: cost.cents };
}
