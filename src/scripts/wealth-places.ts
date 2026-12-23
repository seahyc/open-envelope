#!/usr/bin/env node
/**
 * Lists the places money sits, from JSON on stdin: [{ "name", "kind", "lastNoticeAt"?: "YYYY-MM-DD" }].
 * Safe to run again: a place is matched by name and only its newest notice date moves on.
 */
import { CfoService, WEALTH_KINDS, type WealthKind } from '../server/services/cfo-service.js';
import { openConfiguredDatabase } from './open-db.js';

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
const rows = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Array<{ name: string; kind: WealthKind; lastNoticeAt?: string }>;
const db = openConfiguredDatabase();
const cfo = new CfoService(db);
db.transaction(() => {
  for (const row of rows) {
    if (!row.name || !WEALTH_KINDS.includes(row.kind)) throw new Error(`Bad place: ${JSON.stringify(row)}`);
    cfo.savePlace({ name: row.name, kind: row.kind, lastNoticeAt: row.lastNoticeAt ? Date.parse(row.lastNoticeAt) : null });
  }
})();
console.log(JSON.stringify({ listed: rows.length }));
db.close();
