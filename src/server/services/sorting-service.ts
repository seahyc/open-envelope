import crypto from 'crypto';
import type Database from 'better-sqlite3';
import { EvidenceSorter, isPerson, payeeAndMemo, payeeKey } from '../categoriser/evidence.js';
import { MerchantMemory, MIN_MEMORY_COUNT } from '../categoriser/memory.js';
import { findCategory, type CategorySchema } from '../categoriser/schema.js';
import { hh } from '../lib/tenancy.js';
import { titleCaseName } from './display-name.js';
import { LedgerLog, undoLedgerRun } from './ledger-log.js';
import { categoryName } from './levels.js';

/** Enough to explain most of the money, few enough to answer in one sitting. */
export const MAX_QUESTIONS = 15;
/** Below this share of all the money in, or out, what is unsorted no longer changes the picture. */
const SMALL_SHARE = 0.01;
const CHOICES = 4;
const PAGE = 60;
const GENERIC = new Set(['RECEIVED', 'CARD', 'CREDIT', 'DEBIT', 'DEPOSIT', 'PAYMENT', 'BILL']);

interface Row {
  id: string; merchant_text: string; amount_cents: number; timestamp: number; state: string; category: string | null; account: string;
}

export interface Question {
  key: string;
  payee: string;
  person: boolean;
  count: number;
  totalCents: number;
  payments: Array<{ id: string; amountCents: number; timestamp: number; note: string; account: string }>;
  /** What the evidence points to, when the owner asked to confirm it each time. */
  suggestion: { categoryId: string; why: string } | null;
  choices: Array<{ id: string; label: string }>;
}

export interface QuestionList {
  questions: Question[];
  /** Not sorted, and not asked about: too small to matter, or the owner said later. */
  rest: { payees: number; payments: number; totalCents: number };
  /** Share of the unsorted amount these questions explain. */
  covers: number;
  unsortedPayments: number;
}

export class SortingService {
  private evidence: EvidenceSorter;
  private memory: MerchantMemory;

  constructor(private db: Database.Database, private schema: CategorySchema) {
    this.evidence = new EvidenceSorter(db, schema);
    this.memory = new MerchantMemory(db);
  }

  /** Sorts what the evidence settles and leaves the rest alone. Logged, so it can be undone. */
  settle(log = new LedgerLog(this.db, 'sort')): Record<string, number> {
    const counts: Record<string, number> = {};
    this.db.transaction(() => {
      for (const row of this.unsorted()) {
        const found = this.evidence.find(row.merchant_text, row.amount_cents);
        if (!found) continue;
        this.apply(log, row.id, found.categoryId, found.why);
        counts[found.why] = (counts[found.why] ?? 0) + 1;
      }
    })();
    return counts;
  }

  questions(limit = MAX_QUESTIONS): QuestionList {
    const rows = this.unsorted();
    const later = new Set((this.db.prepare('SELECT payee_key FROM sort_later WHERE household_id = ?').all(hh()) as Array<{ payee_key: string }>).map((r) => r.payee_key));
    const groups = new Map<string, Row[]>();
    for (const row of rows) {
      // Money in and money out of one payee are two different questions.
      const key = `${row.amount_cents > 0 ? 'in' : 'out'}:${payeeKey(row.merchant_text)}`;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const size = (list: Row[]) => list.reduce((acc, row) => acc + Math.abs(row.amount_cents), 0);
    const ordered = [...groups].sort((a, b) => size(b[1]) - size(a[1]));
    // The questions end: once what is left hardly moves the numbers, it stays marked and is not asked about.
    const small = this.smallEnough();
    const left = { in: 0, out: 0 };
    for (const [key, list] of ordered) left[sideOf(key)] += size(list);
    const asked = ordered.filter(([key, list]) => {
      const matters = left[sideOf(key)] > small[sideOf(key)];
      left[sideOf(key)] -= size(list);
      return matters && !later.has(key);
    }).slice(0, limit);
    const askedKeys = new Set(asked.map(([key]) => key));
    const rest = ordered.filter(([key]) => !askedKeys.has(key));
    const total = size(rows);
    const usual = this.usualCategories();
    return {
      questions: asked.map(([key, list]) => this.question(key, list, usual)),
      rest: { payees: rest.length, payments: rest.reduce((acc, [, list]) => acc + list.length, 0), totalCents: rest.reduce((acc, [, list]) => acc + size(list), 0) },
      covers: total > 0 ? asked.reduce((acc, [, list]) => acc + size(list), 0) / total : 1,
      unsortedPayments: rows.length,
    };
  }

  /** The owner's answer. `remember` sorts the same payee the same way from now on. */
  answer(transactionIds: string[], categoryId: string, remember: boolean): { undoId: string; changed: number } {
    if (!findCategory(this.schema, categoryId)) throw new Error('That category is not on your list.');
    const undoId = `answer-${crypto.randomBytes(9).toString('hex')}`;
    const log = new LedgerLog(this.db, undoId);
    let changed = 0;
    let remembered: string | null = null;
    this.db.transaction(() => {
      for (const id of new Set(transactionIds)) {
        const row = this.db.prepare('SELECT merchant_text FROM transactions WHERE id = ? AND household_id = ?').get(id, hh()) as { merchant_text: string } | undefined;
        if (!row) continue;
        if (this.apply(log, id, categoryId, 'your answer')) changed += 1;
        if (remember && !remembered && !this.evidence.asksFirst(row.merchant_text)) remembered = payeeKey(row.merchant_text);
      }
      if (remembered) this.memory.add(remembered, categoryId, MIN_MEMORY_COUNT);
      this.db.prepare('INSERT INTO review_undos (id, household_id, payload, created_at) VALUES (?, ?, ?, ?)')
        .run(undoId, hh(), JSON.stringify({ remembered, categoryId }), Date.now());
    })();
    return { undoId, changed };
  }

  undo(undoId: string): number {
    const row = this.db.prepare('SELECT payload FROM review_undos WHERE id = ? AND household_id = ?').get(undoId, hh()) as { payload: string } | undefined;
    if (!row || !undoId.startsWith('answer-')) throw new Error('There is nothing to undo.');
    const { remembered, categoryId } = JSON.parse(row.payload) as { remembered: string | null; categoryId: string };
    const restored = undoLedgerRun(this.db, undoId);
    if (remembered) {
      this.db.prepare('UPDATE merchant_memory SET count = count - ? WHERE household_id = ? AND merchant_key = ? AND category_id = ?').run(MIN_MEMORY_COUNT, hh(), remembered, categoryId);
      this.db.prepare('DELETE FROM merchant_memory WHERE household_id = ? AND merchant_key = ? AND count <= 0').run(hh(), remembered);
    }
    this.db.prepare('DELETE FROM review_undos WHERE id = ?').run(undoId);
    return restored;
  }

  /** Not now. It stays marked as unsorted, and is not asked about again until the owner looks for it. */
  later(key: string): void {
    this.db.prepare('INSERT OR IGNORE INTO sort_later (household_id, payee_key, created_at) VALUES (?, ?, ?)').run(hh(), key, Date.now());
  }

  askAgain(): void {
    this.db.prepare('DELETE FROM sort_later WHERE household_id = ?').run(hh());
  }

  categories(): Array<{ id: string; label: string; group: string }> {
    return this.schema.categories.map((node) => ({ id: node.id, label: node.path[node.path.length - 1]!, group: node.path.slice(0, -1).join(', ') || node.path[0]! }));
  }

  /** The ledger, newest first. `before` is where the last page ended. */
  activity(input: { search?: string; filter?: string; before?: string } = {}): { rows: ActivityRow[]; next: string | null } {
    const where = ['t.household_id = ?'];
    const args: unknown[] = [hh()];
    if (input.filter === 'unsorted') where.push('t.category IS NULL AND t.linked_transaction_id IS NULL');
    if (input.filter === 'in') where.push('t.amount_cents > 0');
    if (input.filter === 'out') where.push('t.amount_cents < 0');
    for (const word of (input.search ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 6)) {
      const like = `%${word.replace(/[\\%_]/g, '\\$&')}%`;
      where.push("(t.merchant_text LIKE ? ESCAPE '\\' OR REPLACE(IFNULL(t.category, ''), '-', ' ') LIKE ? ESCAPE '\\' OR a.name LIKE ? ESCAPE '\\' OR CAST(ABS(t.amount_cents) / 100 AS TEXT) = ?)");
      args.push(like, like, like, word.replace(/[$,]/g, '').split('.')[0]!);
    }
    const cursor = /^(\d+):(.+)$/.exec(input.before ?? '');
    if (cursor) {
      where.push('(t.timestamp < ? OR (t.timestamp = ? AND t.id < ?))');
      args.push(Number(cursor[1]), Number(cursor[1]), cursor[2]);
    }
    const rows = this.db.prepare(`
      SELECT t.id, t.merchant_text, t.amount_cents, t.currency, t.timestamp, t.state, t.category, t.linked_transaction_id AS linked, a.name AS account
      FROM transactions t LEFT JOIN accounts a ON a.id = t.account_id
      WHERE ${where.join(' AND ')} ORDER BY t.timestamp DESC, t.id DESC LIMIT ${PAGE + 1}
    `).all(...args) as Array<Row & { currency: string; linked: string | null }>;
    const page = rows.slice(0, PAGE);
    const last = page[page.length - 1];
    return {
      rows: page.map((row) => ({
        id: row.id,
        payee: this.payeeLabel(row.merchant_text),
        raw: row.merchant_text,
        amountCents: row.amount_cents,
        timestamp: row.timestamp,
        account: row.account,
        categoryId: row.category,
        category: row.category ? findCategory(this.schema, row.category)?.path.slice(-1)[0] ?? categoryName(row.category) : null,
        ownTransfer: row.linked !== null,
        // Seen in an alert only. The next statement confirms it.
        confirmed: row.state !== 'pending',
      })),
      next: rows.length > PAGE && last ? `${last.timestamp}:${last.id}` : null,
    };
  }

  private question(key: string, list: Row[], usual: Record<'in' | 'out', string[]>): Question {
    const first = list[0]!;
    const incoming = first.amount_cents > 0;
    const hints = list.map((row) => this.evidence.suggest(row.merchant_text, row.amount_cents));
    const agreed = hints[0] && hints.every((hint) => !hint || hint.categoryId === hints[0]!.categoryId) ? hints[0] : null;
    const ids = [...new Set([...(agreed ? [agreed.categoryId] : []), ...usual[incoming ? 'in' : 'out']])].slice(0, CHOICES);
    return {
      key,
      payee: this.payeeLabel(first.merchant_text),
      person: isPerson(first.merchant_text),
      count: list.length,
      totalCents: list.reduce((acc, row) => acc + row.amount_cents, 0),
      payments: list.map((row) => ({
        id: row.id, amountCents: row.amount_cents, timestamp: row.timestamp, note: sentence(payeeAndMemo(row.merchant_text).memo), account: row.account,
      })).sort((a, b) => b.timestamp - a.timestamp),
      suggestion: agreed,
      choices: ids.map((id) => ({ id, label: findCategory(this.schema, id)?.path.slice(-1)[0] ?? categoryName(id) })),
    };
  }

  private payeeLabel(merchant: string): string {
    let key = payeeKey(merchant);
    // "PAYMENT RECEIVED" loses its first word to the key. A label needs the whole phrase.
    if (GENERIC.has(key)) key = merchant.replace(/[^A-Za-z]+/g, ' ').trim().toUpperCase();
    // The bank hides the end of people's names with Xs.
    const shown = isPerson(merchant) ? key.replace(/\b([A-Z]+?)X+\b/g, '$1…') : key;
    return titleCaseName(shown) || merchant;
  }

  /** What this household sorts money into most, so the likely answers come first. Bank interest names itself and is not asked about. */
  private usualCategories(): Record<'in' | 'out', string[]> {
    const rows = this.db.prepare(`
      SELECT category, amount_cents > 0 AS incoming, SUM(ABS(amount_cents)) AS cents FROM transactions
      WHERE household_id = ? AND category IS NOT NULL GROUP BY 1, 2 ORDER BY 3 DESC
    `).all(hh()) as Array<{ category: string; incoming: number }>;
    const pick = (incoming: number) => rows
      .filter((row) => row.incoming === incoming)
      .map((row) => findCategory(this.schema, row.category))
      .filter((node) => node && (incoming ? node.kind !== 'expense' && node.kind !== 'interest' && !/cash-accounts/.test(node.id) : node.kind !== 'income' && node.kind !== 'interest'))
      .map((node) => node!.id);
    const transfer = this.schema.categories.find((node) => /^(?:transfer|xfer\.own)$/.test(node.id))?.id;
    const withTransfer = (ids: string[]) => {
      const others = ids.filter((id) => id !== transfer);
      return transfer ? [...others.slice(0, CHOICES - 1), transfer] : others;
    };
    return { in: withTransfer(pick(1)), out: withTransfer(pick(0)) };
  }

  private smallEnough(): Record<'in' | 'out', number> {
    const row = this.db.prepare(`
      SELECT SUM(MAX(amount_cents, 0)) AS incoming, SUM(MAX(-amount_cents, 0)) AS outgoing FROM transactions
      WHERE household_id = ? AND linked_transaction_id IS NULL
    `).get(hh()) as { incoming: number | null; outgoing: number | null };
    return { in: (row.incoming ?? 0) * SMALL_SHARE, out: (row.outgoing ?? 0) * SMALL_SHARE };
  }

  private unsorted(): Row[] {
    return this.db.prepare(`
      SELECT t.id, t.merchant_text, t.amount_cents, t.timestamp, t.state, t.category, a.name AS account
      FROM transactions t LEFT JOIN accounts a ON a.id = t.account_id
      WHERE t.household_id = ? AND t.category IS NULL AND t.linked_transaction_id IS NULL
    `).all(hh()) as Row[];
  }

  private apply(log: LedgerLog, transactionId: string, categoryId: string, cause: string): boolean {
    const changed = log.update('transactions', transactionId, { category: categoryId, updated_at: Date.now() }, cause);
    log.update('review_queue', `cat-${transactionId}`, { resolved: 1, resolved_at: Date.now() }, cause);
    return changed;
  }
}

function sideOf(key: string): 'in' | 'out' {
  return key.startsWith('in:') ? 'in' : 'out';
}

export interface ActivityRow {
  id: string;
  payee: string;
  raw: string;
  amountCents: number;
  timestamp: number;
  account: string;
  categoryId: string | null;
  category: string | null;
  ownTransfer: boolean;
  confirmed: boolean;
}

function sentence(text: string): string {
  const lower = text.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}
