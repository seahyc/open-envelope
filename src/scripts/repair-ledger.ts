#!/usr/bin/env node
/**
 * Reads the stored documents again with the current parsers and rules, and corrects the rows that
 * came from older ones. Documents are never changed or removed. Every changed row is kept as it was
 * and as it became in ledger_repairs, so a run can be undone.
 *
 *   repair-ledger                  what would change, by cause (works on a copy, writes nothing)
 *   repair-ledger --apply          correct the rows; prints the run id
 *   repair-ledger --undo <run id>  put the rows of a run back
 *   repair-ledger --sort           sort what known businesses and earlier answers settle (add --apply to write)
 *   repair-ledger --refetch-mail N have the mail poller read the last N days again, for masked copies
 *
 * Prints counts and causes only, never amounts, names or account numbers.
 */
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { extractBankAlert, extractionToObservation, hintForDomain, senderDomain } from '../server/adapters/singapore/bank-alert-extract.js';
import { defaultRegistry } from '../server/adapters/registry.js';
import { meaningfulTokens, normalizeMerchantKey } from '../server/categoriser/normalize.js';
import { loadCategorySchema } from '../server/categoriser/schema.js';
import { runMigrations } from '../server/db/migrations.js';
import { loadAccountMappings } from '../server/lib/account-mappings.js';
import { loadConfig } from '../server/lib/config.js';
import { hh, runWithHousehold, runWithHouseholdAsync } from '../server/lib/tenancy.js';
import { resolveEmailAlert } from '../server/services/email-alert-ingest.js';
import { LedgerLog, undoLedgerRun, type LoggedTable } from '../server/services/ledger-log.js';
import { isTransitHold, PipelineService } from '../server/services/pipeline-service.js';
import { ReconciliationService } from '../server/services/reconciliation-service.js';
import { senderKey } from '../server/services/sender-parsers/mail-text.js';
import { SettlementService } from '../server/services/settlement-service.js';
import { SortingService } from '../server/services/sorting-service.js';
import { guardCategoryDirection } from '../server/services/ssic-guess.js';
import { isRedacted } from '../server/services/superseded-alert.js';
import { LocalDocumentStore } from '../server/storage/document-store.js';

type Row = Record<string, unknown>;
interface Observation {
  id: string; document_hash: string; account_hint: string; amount_cents: number; timestamp: number;
  merchant_text: string; kind: string; adapter_name: string; parse_method: string | null; currency: string;
}

const TABLES: LoggedTable[] = ['transactions', 'observations', 'statement_periods', 'review_queue', 'orders', 'context_links', 'spent_attributions'];
/** Set by reading or checking a row, so a difference in these alone is not a repair. */
const BOOKKEEPING = new Set(['updated_at', 'reconciled_at']);

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => args[args.indexOf(name) + 1];
const path = process.env.DATABASE_PATH || './data/openenvelope.db';
const apply = flag('--apply');

process.env.CATEGORISER_PROVIDER = 'none';

if (flag('--undo')) {
  const db = open(path);
  console.log(JSON.stringify({ undone: undoLedgerRun(db, value('--undo') ?? '') }));
  db.close();
} else if (flag('--refetch-mail')) {
  const days = Number(value('--refetch-mail'));
  if (!(days >= 1 && days <= 60)) throw new Error('Give a number of days, 1 to 60');
  const since = Date.now() - days * 86_400_000;
  const db = open(path);
  const cleared = db.prepare("DELETE FROM mail_poll_seen WHERE status = 'duplicate' AND updated_at >= ?").run(since).changes;
  db.prepare('UPDATE mail_poll_state SET last_success_at = MIN(last_success_at, ?)').run(since);
  console.log(JSON.stringify({ willReadAgain: cleared }));
  db.close();
} else if (flag('--sort')) {
  const runId = `sort-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`;
  const sort = (db: Database.Database) => Object.fromEntries((db.prepare('SELECT DISTINCT household_id AS id FROM accounts').all() as Array<{ id: string }>).map(({ id }) => [id, runWithHousehold(id, () => {
    const sorting = new SortingService(db, loadCategorySchema());
    const settled = sorting.settle(new LedgerLog(db, runId));
    const { questions, rest, covers, unsortedPayments } = sorting.questions();
    return { settled, unsortedPayments, questions: questions.length, covers, rest: { payees: rest.payees, payments: rest.payments } };
  })]));
  if (apply) {
    const db = open(path);
    console.log(JSON.stringify({ runId, households: sort(db) }, null, 2));
    db.close();
  } else {
    console.log(JSON.stringify({ dryRun: true, households: await onCopy(sort) }, null, 2));
  }
} else if (apply) {
  const db = open(path);
  console.log(JSON.stringify(await repair(db), null, 2));
  db.close();
} else {
  console.log(JSON.stringify({ dryRun: true, ...(await onCopy(repair)) }, null, 2));
}

/** Runs against a copy of the database, which is then thrown away. */
async function onCopy<T>(work: (db: Database.Database) => T | Promise<T>): Promise<T> {
  const folder = mkdtempSync(join(tmpdir(), 'repair-'));
  try {
    const source = new Database(path, { readonly: true });
    const copy = join(folder, 'copy.db');
    await source.backup(copy).catch(() => copyFileSync(path, copy));
    source.close();
    const db = open(copy);
    try {
      return await work(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function open(file: string): Database.Database {
  const db = new Database(file);
  runMigrations(db, { quiet: true });
  return db;
}

async function repair(db: Database.Database): Promise<Row> {
  const households = (db.prepare('SELECT DISTINCT household_id AS id FROM accounts').all() as Array<{ id: string }>).map((row) => row.id);
  const report: Row = {};
  const runId = `repair-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`;
  const before = snapshot(db);
  const causes = new Map<string, string>();
  for (const household of households) {
    report[household] = await runWithHouseholdAsync(household, () => repairHousehold(db, causes));
  }
  // What the pipeline changed while reading again is logged with everything else, so undo is complete.
  const log = new LedgerLog(db, runId);
  let logged = 0;
  db.transaction(() => {
    for (const table of TABLES) {
      const after = read(db, table);
      const old = before.get(table)!;
      for (const key of new Set([...old.keys(), ...after.keys()])) {
        const a = old.get(key);
        const b = after.get(key);
        if (a && b && !differs(a, b)) continue;
        const cause = causes.get(key) ?? 'read again';
        if (a && b) log.noteUpdate(table, key, a, cause);
        else if (a) log.noteRemoved(table, key, a, cause);
        else log.noteInsert(table, key, cause);
        logged += 1;
      }
    }
  })();
  return { runId, rowsChanged: logged, households: report };
}

async function repairHousehold(db: Database.Database, causes: Map<string, string>): Promise<Row> {
  const config = loadConfig();
  const mappings = loadAccountMappings();
  const store = new LocalDocumentStore(config.objectStorageLocalPath);
  const pipeline = new PipelineService(db, null, mappings, store);
  const reconciliation = new ReconciliationService(db, mappings);
  const settlement = new SettlementService(db);
  const settleLog = new LedgerLog(db, 'settle');
  const counts: Record<string, number> = {};
  const count = (cause: string, key?: string, by = 1) => {
    counts[cause] = (counts[cause] ?? 0) + by;
    if (key) causes.set(key, cause);
  };
  const states = () => Object.fromEntries((db.prepare('SELECT state, COUNT(*) AS n FROM transactions WHERE household_id = ? GROUP BY state').all(hh()) as Array<{ state: string; n: number }>).map((r) => [r.state, r.n]));
  const open = () => Object.fromEntries((db.prepare('SELECT reason, COUNT(*) AS n FROM review_queue WHERE household_id = ? AND resolved = 0 GROUP BY reason').all(hh()) as Array<{ reason: string; n: number }>).map((r) => [r.reason, r.n]));
  const start = { transactions: states(), review: open() };

  // 1. Statements: labels without page footers, real period dates, periods that were never recorded.
  const statements = db.prepare(`
    SELECT hash, filename, mime_type FROM raw_documents d WHERE household_id = ?
      AND (EXISTS (SELECT 1 FROM observations o WHERE o.document_hash = d.hash AND o.is_statement = 1)
        OR EXISTS (SELECT 1 FROM statement_periods p WHERE p.document_hash = d.hash))
  `).all(hh()) as Array<{ hash: string; filename: string; mime_type: string }>;
  for (const doc of statements) {
    const content = await store.retrieve(doc.hash).catch(() => null);
    const best = content && await defaultRegistry.findBestAdapter(content, doc.filename, doc.mime_type);
    if (!content || !best) { count('statement could not be read again'); continue; }
    const parsed = await best.adapter.parse(content, doc.hash);
    const lines = Array.isArray(parsed) ? parsed : parsed.observations;
    const stored = db.prepare('SELECT * FROM observations WHERE document_hash = ? AND is_statement = 1 ORDER BY rowid').all(doc.hash) as Observation[];
    const same = stored.length === lines.length
      && stored.every((row, i) => row.amount_cents === lines[i]!.amountCents && row.timestamp === lines[i]!.timestamp);
    if (!same) { count('statement lines read differently, left alone'); continue; }
    stored.forEach((row, i) => {
      const text = lines[i]!.merchantText;
      if (row.merchant_text === text) return;
      db.prepare('UPDATE observations SET merchant_text = ? WHERE id = ?').run(text, row.id);
      const tx = holder(db, row.id);
      if (tx && tx.merchant_text === row.merchant_text) {
        db.prepare('UPDATE transactions SET merchant_text = ?, normalized_merchant = NULL WHERE id = ?').run(text, tx.id);
        causes.set(tx.id as string, 'page footer in the label');
      }
      count('page footer in the label', row.id);
    });
    if (Array.isArray(parsed)) continue;
    for (const period of parsed.statementPeriods ?? (parsed.statementPeriod ? [parsed.statementPeriod] : [])) {
      if (period.startDate <= 0 || period.endDate <= 0) continue;
      // The account the lines already went to; a statement with no lines names it only through its hint.
      const accounts = db.prepare(`
        SELECT DISTINCT t.account_id AS id FROM observations o, transactions t, json_each(t.observation_ids) j
        WHERE o.document_hash = ? AND j.value = o.id
        UNION SELECT account_id FROM statement_periods WHERE document_hash = ?
      `).all(doc.hash, doc.hash) as Array<{ id: string }>;
      const accountId = accounts.length === 1 ? accounts[0]!.id : pipeline.resolveAccountForHint(period.accountHint ?? '', doc.hash);
      if (!accountId) continue;
      const existing = db.prepare(`
        SELECT id, start_date, end_date FROM statement_periods
        WHERE document_hash = ? AND account_id = ? AND opening_balance_cents = ? AND closing_balance_cents = ?
      `).all(doc.hash, accountId, period.openingBalanceCents, period.closingBalanceCents) as Array<{ id: string; start_date: number; end_date: number }>;
      if (existing.length === 0) {
        const id = reconciliation.createStatementPeriod(accountId, period.startDate, period.endDate, period.openingBalanceCents, period.closingBalanceCents, doc.hash);
        db.prepare('UPDATE statement_periods SET household_id = ? WHERE id = ?').run(hh(), id);
        count('statement balances never recorded', id);
      } else if (existing.length === 1 && (existing[0]!.start_date !== period.startDate || existing[0]!.end_date !== period.endDate)) {
        db.prepare('UPDATE statement_periods SET start_date = ?, end_date = ? WHERE id = ?').run(period.startDate, period.endDate, existing[0]!.id);
        count('statement period dates wrong', existing[0]!.id);
      }
    }
  }
  const periods = reconciliation.reconcileAllPeriods();

  // 2. Alerts: read each stored bank email again.
  const alerts = db.prepare(`
    SELECT o.* FROM observations o WHERE o.household_id = ? AND o.is_statement = 0
      AND o.adapter_name IN ('ocbc-alert', 'dbs-alert', 'uob-alert', 'bank-alert') ORDER BY o.timestamp, o.id
  `).all(hh()) as Observation[];
  const again: string[] = [];
  for (const row of alerts) {
    const raw = await store.retrieve(row.document_hash).catch(() => null);
    const text = raw?.toString('utf-8') ?? '';
    if (!/^From:/im.test(text)) continue;
    const from = text.match(/^From:\s*(.+)$/im)?.[1] ?? '';
    const tx = holder(db, row.id);
    if (!hintForDomain(senderDomain(from))) {
      db.prepare('UPDATE observations SET adapter_name = ? WHERE id = ?').run(`sender:${senderKey(from) || 'unknown'}`, row.id);
      count("shop's receipt taken for a bank alert", row.id);
      if (tx && tx.state === 'pending' && ids(tx).length === 1) {
        settlement.drop(tx.id as string, settleLog, "shop's receipt taken for a bank alert");
        causes.set(tx.id as string, "shop's receipt taken for a bank alert");
      }
      continue;
    }
    if (isRedacted(text)) count('masked by the mail feed, needs the full copy');
    const next = extractionToObservation(extractBankAlert(text), row.adapter_name);
    if (!next) continue;
    if (next.merchantText !== row.merchant_text) count('payee misread', row.id);
    if (next.timestamp !== row.timestamp) count('date misread', row.id);
    if (Math.sign(next.amountCents) !== Math.sign(row.amount_cents)) count('money in and out swapped', row.id);
    else if (next.amountCents !== row.amount_cents) count('amount misread', row.id);
    if (next.accountHint !== row.account_hint) count('own account not recognised, or a payee taken for it', row.id);
    db.prepare('UPDATE observations SET merchant_text = ?, timestamp = ?, amount_cents = ?, account_hint = ?, kind = ?, currency = ? WHERE id = ?')
      .run(next.merchantText, next.timestamp, next.amountCents, next.accountHint, next.kind, next.currency, row.id);
    if (!tx) { again.push(row.document_hash); continue; }
    if (tx.state !== 'pending') continue;
    if (isTransitHold(next.merchantText, next.amountCents) && ids(tx).length === 1) {
      settlement.drop(tx.id as string, settleLog, 'card check on a bus or train tap');
      count('card check on a bus or train tap', tx.id as string);
      continue;
    }
    if (tx.merchant_text === row.merchant_text && tx.merchant_text !== next.merchantText) {
      // A category guessed from the wrong name goes with it; one the owner chose was for the charge and stays.
      db.prepare('UPDATE transactions SET merchant_text = ?, normalized_merchant = NULL WHERE id = ?').run(next.merchantText, tx.id);
      if (tx.category && !chosenByOwner(db, tx)) db.prepare('UPDATE transactions SET category = NULL WHERE id = ?').run(tx.id);
    }
    db.prepare('UPDATE transactions SET amount_cents = ?, timestamp = ? WHERE id = ? AND amount_cents = ? AND timestamp = ?')
      .run(next.amountCents, next.timestamp, tx.id, row.amount_cents, row.timestamp);
  }

  // 3. Lines for alerts whose account is now known, then settle what statements already cover.
  for (const hash of new Set(again)) await pipeline.processDocument(hash, { skipLlmFallback: true });
  for (const account of db.prepare('SELECT id FROM accounts WHERE household_id = ?').all(hh()) as Array<{ id: string }>) {
    const done = settlement.settle(account.id, settleLog);
    count('alert already on a statement', undefined, done.merged);
    count('alert never billed', undefined, done.dropped);
  }

  // 4. Categories the rules no longer allow.
  const schema = pipeline.categoriser.schema;
  const memory = pipeline.categoriser.memory;
  const labelled = db.prepare(`
    SELECT t.*, a.account_group FROM transactions t JOIN accounts a ON a.id = t.account_id
    WHERE t.household_id = ? AND t.category IS NOT NULL AND t.category != ''
  `).all(hh()) as Row[];
  for (const tx of labelled) {
    const merchant = tx.merchant_text as string;
    const category = tx.category as string;
    if (chosenByOwner(db, tx) || tx.linked_transaction_id) continue;
    const refund = (tx.amount_cents as number) > 0 && (tx.account_group === 'credit' || /REFUND|REVERS|CASH ?BACK|REBATE/i.test(merchant));
    const guard = guardCategoryDirection(schema, category, refund ? -Math.abs(tx.amount_cents as number) : tx.amount_cents as number, merchant);
    const short = meaningfulTokens(normalizeMerchantKey(merchant)).some((token) => token.length < 4
      && db.prepare('SELECT 1 FROM merchant_memory WHERE household_id = ? AND merchant_key = ? AND category_id = ?').get(hh(), token, category));
    const hit = memory.lookup(merchant);
    const fromShortWord = short && !(hit && hit.categoryId === category && memory.canAutoApply(hit));
    if (!guard.blocked && !fromShortWord) continue;
    db.prepare('UPDATE transactions SET category = NULL WHERE id = ?').run(tx.id);
    count(fromShortWord ? 'category guessed from a three-letter word' : guard.reason!, tx.id as string);
  }

  // 5. Questions that no longer need an answer.
  for (const review of db.prepare(`SELECT id, reason, observation_id, document_hash, detail FROM review_queue WHERE household_id = ? AND resolved = 0`).all(hh()) as Array<{
    id: string; reason: string; observation_id: string | null; document_hash: string | null; detail: string | null;
  }>) {
    const settle = (cause: string) => {
      db.prepare('UPDATE review_queue SET resolved = 1, resolved_at = ? WHERE id = ?').run(Date.now(), review.id);
      count(cause, review.id);
    };
    if (review.reason === 'unmatched_account' || review.reason === 'ambiguous_match') {
      const obs = review.observation_id && db.prepare('SELECT * FROM observations WHERE id = ?').get(review.observation_id) as Observation | undefined;
      if (!obs) settle('question about a row that is gone');
      else if (obs.adapter_name.startsWith('sender:')) settle("question about a shop's receipt");
      else if (holder(db, obs.id) || pipeline.resolveAccountForHint(obs.account_hint, obs.document_hash)) settle('question already answered');
    } else if (review.id.startsWith('cat-')) {
      const tx = db.prepare('SELECT category FROM transactions WHERE id = ?').get(review.id.slice(4)) as { category: string | null } | undefined;
      if (!tx || tx.category) settle(tx ? 'question already answered' : 'question about a row that is gone');
    } else if (review.reason === 'unparsed_alert' && review.document_hash) {
      const raw = await store.retrieve(review.document_hash).catch(() => null);
      const doc = db.prepare('SELECT filename, mime_type FROM raw_documents WHERE hash = ?').get(review.document_hash) as { filename: string; mime_type: string } | undefined;
      if (!raw || !doc) continue;
      const text = raw.toString('utf-8');
      if (!hintForDomain(senderDomain(text.match(/^From:\s*(.+)$/im)?.[1] ?? ''))) {
        db.prepare("UPDATE review_queue SET reason = 'unparsed_receipt' WHERE id = ?").run(review.id);
        count("question about a shop's receipt", review.id);
      } else if ((await resolveEmailAlert(raw, doc.filename, doc.mime_type, text, null)).reviewText === null) {
        settle('bank notice with no money in it');
      }
    }
  }
  const final = reconciliation.reconcileAllPeriods();
  return {
    causes: Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])),
    statements: { read: statements.length, periods: final.periods, balanced: final.balanced, unbalanced: final.unbalanced, balancedBeforeAlerts: periods.balanced },
    before: start,
    after: { transactions: states(), review: open() },
  };
}

function ids(tx: Row): string[] {
  return JSON.parse(tx.observation_ids as string) as string[];
}

function holder(db: Database.Database, observationId: string): Row | undefined {
  return db.prepare('SELECT t.* FROM transactions t, json_each(t.observation_ids) j WHERE j.value = ? LIMIT 1').get(observationId) as Row | undefined;
}

/** The owner's own choice of category is recorded as an example with this payee, account and amount. */
function chosenByOwner(db: Database.Database, tx: Row): boolean {
  return db.prepare(`
    SELECT 1 FROM category_exemplars WHERE source = 'user' AND category_id = ? AND amount_cents = ? AND account_id = ?
      AND merchant_key IN (?, ?)
  `).get(tx.category, tx.amount_cents, tx.account_id,
    normalizeMerchantKey(tx.merchant_text as string), normalizeMerchantKey((tx.normalized_merchant as string | null) ?? '')) !== undefined;
}

function read(db: Database.Database, table: LoggedTable): Map<string, Row> {
  const key = table === 'spent_attributions' ? 'transaction_id' : 'id';
  return new Map((db.prepare(`SELECT * FROM ${table}`).all() as Row[]).map((row) => [String(row[key]), row]));
}

function snapshot(db: Database.Database): Map<LoggedTable, Map<string, Row>> {
  return new Map(TABLES.map((table) => [table, read(db, table)]));
}

function differs(a: Row, b: Row): boolean {
  return Object.keys(b).some((column) => !BOOKKEEPING.has(column) && a[column] !== b[column]);
}
