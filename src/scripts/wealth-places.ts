#!/usr/bin/env node
/**
 * Lists the places money sits, from JSON on stdin: [{ "name", "kind", "lastNoticeAt"?: "YYYY-MM-DD" }].
 * A row may also carry a balance someone saw: "balance" in dollars, "asOf" as YYYY-MM-DD, and
 * "closed": true for a place no longer used. For an account that has statements, give
 * { "account": its name, "balance", "asOf" } instead.
 * Safe to run again: a place is matched by name, only its newest notice date moves on, and a
 * balance already there for that day is not added twice.
 */
import { CfoService, WEALTH_KINDS, type WealthKind } from '../server/services/cfo-service.js';
import { hh } from '../server/lib/tenancy.js';
import { openConfiguredDatabase } from './open-db.js';

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
interface Row { account?: string; name?: string; kind?: WealthKind; lastNoticeAt?: string; balance?: number; asOf?: string; closed?: boolean }
const rows = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Row[];
const db = openConfiguredDatabase();
const cfo = new CfoService(db);
let listed = 0;
let balances = 0;
db.transaction(() => {
  for (const [i, row] of rows.entries()) {
    const asOf = row.asOf ? Date.parse(`${row.asOf}T12:00:00+08:00`) : NaN;
    const cents = row.balance === undefined ? null : Math.round(row.balance * 100);
    // Say which row, not what is in it: this output may be logged.
    if (cents !== null && (!Number.isFinite(asOf) || !Number.isFinite(cents))) throw new Error(`Row ${i + 1}: a balance needs a number and an asOf date`);
    if (row.account) {
      const accounts = db.prepare('SELECT id FROM accounts WHERE household_id = ? AND name = ? AND closed_at IS NULL').all(hh(), row.account) as Array<{ id: string }>;
      if (accounts.length !== 1 || cents === null) throw new Error(`Row ${i + 1}: needs one matching account and a balance`);
      if (cfo.recordAccountBalance(accounts[0]!.id, cents, asOf)) balances += 1;
      continue;
    }
    if (!row.name || !row.kind || !WEALTH_KINDS.includes(row.kind)) throw new Error(`Row ${i + 1}: needs a name and a kind`);
    const id = cfo.savePlace({ name: row.name, kind: row.kind, lastNoticeAt: row.lastNoticeAt ? Date.parse(row.lastNoticeAt) : null });
    listed += 1;
    if (cents !== null && !db.prepare('SELECT 1 FROM wealth_balances WHERE place_id = ? AND as_of = ?').get(id, asOf) && cfo.recordBalance(id, cents, asOf)) balances += 1;
    if (row.closed) cfo.closePlace(id);
  }
})();
console.log(JSON.stringify({ listed, balances }));
db.close();
