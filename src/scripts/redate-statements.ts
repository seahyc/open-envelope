#!/usr/bin/env node
/**
 * Reads the dates of stored statements again and corrects the periods where they differ, for
 * statements imported before their layout's date was understood. Balances and transactions are never
 * touched. Prints the changes; add --apply to write them.
 */
import { defaultRegistry } from '../server/adapters/registry.js';
import { loadConfig } from '../server/lib/config.js';
import { LocalDocumentStore } from '../server/storage/document-store.js';
import { openConfiguredDatabase } from './open-db.js';

const apply = process.argv.includes('--apply');
const db = openConfiguredDatabase();
const store = new LocalDocumentStore(loadConfig().objectStorageLocalPath);
const day = (ts: number) => (ts > 0 ? new Date(ts + 8 * 3_600_000).toISOString().slice(0, 10) : 'none');
const rows = db.prepare(`
  SELECT p.id, p.start_date, p.end_date, p.opening_balance_cents, p.closing_balance_cents, d.hash, d.filename, d.mime_type
  FROM statement_periods p JOIN raw_documents d ON d.hash = p.document_hash
`).all() as Array<{ id: string; start_date: number; end_date: number; opening_balance_cents: number; closing_balance_cents: number; hash: string; filename: string; mime_type: string }>;
let changed = 0;
for (const row of rows) {
  const content = await store.retrieve(row.hash);
  const best = await defaultRegistry.findBestAdapter(content, row.filename, row.mime_type);
  if (!best?.adapter) continue;
  const parsed = await best.adapter.parse(content, row.hash);
  if (Array.isArray(parsed)) continue;
  const periods = parsed.statementPeriods ?? (parsed.statementPeriod ? [parsed.statementPeriod] : []);
  // A file can hold several accounts; the balances say which period this row is.
  const same = periods.filter((p) => p.openingBalanceCents === row.opening_balance_cents && p.closingBalanceCents === row.closing_balance_cents);
  const match = same.length === 1 ? same[0]! : null;
  if (!match || match.startDate <= 0 || match.endDate <= 0) continue;
  if (match.startDate === row.start_date && match.endDate === row.end_date) continue;
  changed += 1;
  console.log(`${row.filename}: ${day(row.start_date)}..${day(row.end_date)} -> ${day(match.startDate)}..${day(match.endDate)}`);
  if (apply) db.prepare('UPDATE statement_periods SET start_date = ?, end_date = ? WHERE id = ?').run(match.startDate, match.endDate, row.id);
}
console.log(JSON.stringify({ statements: rows.length, changed, applied: apply }));
db.close();
