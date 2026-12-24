#!/usr/bin/env node
/**
 * Adds statements sent by the folder job. Reads JSON lines on stdin, one file each:
 * { "name": "…", "data": "<base64>" }. A file that cannot be read, does not add up, or belongs to
 * an account that is not here changes nothing and is reported as held back.
 *
 *   import-statements                what would be added (works on a copy, writes nothing)
 *   import-statements --apply        add them; undo with repair-ledger --undo <run id>
 *   import-statements --checked '<json>'  note that the folder was read, with what is held back
 *
 * Prints file names, outcomes and counts only, never amounts, payees or account numbers.
 */
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { defaultRegistry } from '../server/adapters/registry.js';
import { loadAccountMappings } from '../server/lib/account-mappings.js';
import { loadConfig } from '../server/lib/config.js';
import { hh } from '../server/lib/tenancy.js';
import { ImportService } from '../server/services/import-service.js';
import { LedgerLog, logChanges, snapshotLedger } from '../server/services/ledger-log.js';
import { PipelineService } from '../server/services/pipeline-service.js';
import { LocalDocumentStore } from '../server/storage/document-store.js';
import { onCopy, openConfiguredDatabase } from './open-db.js';

process.env.CATEGORISER_PROVIDER = 'none';
const args = process.argv.slice(2);
const config = loadConfig();

if (args.includes('--checked')) {
  const held = JSON.parse(args[args.indexOf('--checked') + 1] ?? '[]') as Array<{ name: string; reason: string }>;
  const db = openConfiguredDatabase({ quiet: true });
  db.prepare(`INSERT INTO folder_checks (household_id, checked_at, held) VALUES (?, ?, ?)
    ON CONFLICT (household_id) DO UPDATE SET checked_at = excluded.checked_at, held = excluded.held`)
    .run(hh(), Date.now(), JSON.stringify(held.map(({ name, reason }) => ({ name: String(name), reason: String(reason) }))));
  db.close();
} else if (args.includes('--apply')) {
  const db = openConfiguredDatabase({ quiet: true });
  const runId = `folder-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`;
  const before = snapshotLedger(db);
  try {
    await importAll(db, config.objectStorageLocalPath);
  } finally {
    // Logged even when a later file fails, so what went in can still be taken out.
    console.log(JSON.stringify({ runId, rowsChanged: logChanges(db, new LedgerLog(db, runId), before, () => 'statement folder') }));
    db.close();
  }
} else {
  await onCopy(config.databasePath, (db, folder) => importAll(db, join(folder, 'documents')));
}

async function importAll(db: Database.Database, documents: string): Promise<void> {
  const store = new LocalDocumentStore(documents);
  const service = new ImportService(db, store, defaultRegistry, new PipelineService(db, null, loadAccountMappings(), store));
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    const { name, data } = JSON.parse(line) as { name: string; data: string };
    try {
      const result = await service.import(name, Buffer.from(data, 'base64'), { hold: true });
      console.log(JSON.stringify({ name, outcome: result.outcome ?? 'error', kind: result.adapterName ?? null, lines: result.observationsCreated, added: result.transactionsCreated, matched: result.transactionsMerged }));
    } catch {
      console.log(JSON.stringify({ name, outcome: 'error' }));
    }
  }
}
