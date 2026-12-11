#!/usr/bin/env node
/**
 * Draft, verify and run parsers for senders OE has no adapter for.
 *
 *   sender-parsers status
 *   sender-parsers draft [--sender s] [--concurrency n]       draft, verify, activate (all in place)
 *
 * The drafting model is SENDER_PARSER_MODEL: codex (default) or claude (the claude CLI).
 *   sender-parsers export-samples <file>                      queued mail as decoded text, for drafting elsewhere
 *   sender-parsers draft-file <samples> <out> [--sender s]    draft from an exported file (no DB)
 *   sender-parsers import <drafts>                            verify drafted specs against the queue and activate
 *   sender-parsers rerun [--dry-run]                          run the review queue through active parsers
 *   sender-parsers rematch                                    match receipts not yet on a transaction again
 *
 * Output never contains amounts: counts, sender keys and field names only.
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { parse as parseYaml } from 'yaml';
import { openConfiguredDatabase } from './open-db.js';
import { LocalDocumentStore } from '../server/storage/document-store.js';
import { PipelineService } from '../server/services/pipeline-service.js';
import { runWithHouseholdAsync } from '../server/lib/tenancy.js';
import { SenderParserService, type QueuedSample } from '../server/services/sender-parsers/service.js';
import { draftModelFromEnv, draftSenderParser, type DraftResult } from '../server/services/sender-parsers/drafter.js';
import type { MailText } from '../server/services/sender-parsers/mail-text.js';

interface ExportedSample {
  documentHash: string;
  sender: string;
  mail: MailText;
}

const args = process.argv.slice(2);
const command = args[0];
function flag(name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}
const dryRun = args.includes('--dry-run');
const onlySender = flag('sender');
const concurrency = Math.max(1, Number(flag('concurrency') || '3'));

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  }));
  return results;
}

async function draftAll(groups: Array<[string, ExportedSample[]]>): Promise<DraftResult[]> {
  const model = draftModelFromEnv();
  return mapLimit(groups, concurrency, async ([sender, samples]) => {
    const result = await draftSenderParser(model, sender, samples);
    console.error(`drafted ${sender}: ${samples.length} samples, ${result.attempts} attempts, ${result.failures.length ? `failing ${result.failures.length}` : 'all reproduced'}`);
    return result;
  });
}

function loadAccountMappings(): never[] {
  const path = process.env.ACCOUNTS_CONFIG || 'accounts.yaml';
  if (!existsSync(path)) return [];
  const parsed = parseYaml(readFileSync(path, 'utf-8')) as { accounts?: never[] };
  return parsed?.accounts || [];
}

async function main(): Promise<void> {
  if (command === 'draft-file') {
    const [samplesPath, outPath] = [args[1], args[2]];
    if (!samplesPath || !outPath) throw new Error('usage: draft-file <samples> <out>');
    const samples = JSON.parse(readFileSync(samplesPath, 'utf-8')) as ExportedSample[];
    const groups = new Map<string, ExportedSample[]>();
    for (const s of samples) {
      if (onlySender && s.sender !== onlySender) continue;
      groups.set(s.sender, [...(groups.get(s.sender) ?? []), s]);
    }
    const drafts = await draftAll([...groups]);
    writeFileSync(outPath, JSON.stringify(drafts), { mode: 0o600 });
    console.log(JSON.stringify({ senders: drafts.length, reproducedAll: drafts.filter((d) => d.spec && d.failures.length === 0).length }));
    return;
  }

  const db = openConfiguredDatabase();
  const store = new LocalDocumentStore(process.env.OBJECT_STORAGE_LOCAL_PATH || './data/documents');
  const service = new SenderParserService(db, async (hash) => store.retrieve(hash).catch(() => null));
  const households = (db.prepare(`SELECT DISTINCT household_id FROM review_queue WHERE reason = 'unparsed_alert'`).all() as Array<{ household_id: string }>)
    .map((r) => r.household_id);
  if (households.length === 0) households.push('hh-1');

  for (const household of households) {
    await runWithHouseholdAsync(household, async () => {
      const queued = await service.queuedSamples();
      const picked = [...queued].filter(([sender]) => !onlySender || sender === onlySender);

      if (command === 'status') {
        const parsers = service.list();
        console.log(JSON.stringify({
          household,
          queuedSenders: queued.size,
          queuedMails: [...queued.values()].reduce((n, l) => n + l.length, 0),
          parsers: parsers.map((p) => ({ sender: p.sender, status: p.status, passed: `${p.samplesPassed}/${p.samplesTotal}`, failures: p.failures.slice(0, 5) })),
        }, null, 2));
      } else if (command === 'export-samples') {
        const out = args[1];
        if (!out) throw new Error('usage: export-samples <file>');
        const rows: ExportedSample[] = picked.flatMap(([sender, list]) =>
          list.map((s) => ({ documentHash: s.documentHash, sender, mail: s.mail })));
        writeFileSync(out, JSON.stringify(rows), { mode: 0o600 });
        console.log(JSON.stringify({ household, senders: picked.length, mails: rows.length }));
      } else if (command === 'draft' || command === 'import') {
        let drafts: DraftResult[];
        if (command === 'draft') {
          drafts = await draftAll(picked.map(([sender, list]) => [sender, list.map((s) => ({ documentHash: s.documentHash, sender, mail: s.mail }))]));
        } else {
          if (!args[1]) throw new Error('usage: import <drafts>');
          drafts = (JSON.parse(readFileSync(args[1], 'utf-8')) as DraftResult[])
            .filter((d) => !onlySender || d.sender === onlySender);
        }
        const draftedBy = command === 'draft' ? draftModelFromEnv().name : (flag('drafted-by') || 'import');
        const outcomes = drafts.map((d) => {
          const samples: QueuedSample[] = queued.get(d.sender) ?? [];
          if (!d.spec) {
            return { sender: d.sender, status: 'no draft', passed: `0/${samples.length}`, failures: d.failures.slice(0, 5) };
          }
          const outcome = service.verifyAndStore(d.spec, d.expectations, samples, draftedBy);
          return { sender: d.sender, status: outcome.status, passed: `${outcome.samplesPassed}/${outcome.samplesTotal}`, failures: outcome.failures.slice(0, 5) };
        });
        console.log(JSON.stringify({
          household,
          active: outcomes.filter((o) => o.status === 'active').length,
          rejected: outcomes.filter((o) => o.status !== 'active').length,
          outcomes,
        }, null, 2));
      } else if (command === 'rerun') {
        const pipeline = dryRun ? null : new PipelineService(db, null, loadAccountMappings(), store);
        const counts = await service.rerunQueue(pipeline, { dryRun });
        console.log(JSON.stringify({ household, dryRun, ...counts }, null, 2));
      } else if (command === 'rematch') {
        const pipeline = new PipelineService(db, null, loadAccountMappings(), store);
        const docs = db.prepare(`
          SELECT DISTINCT o.document_hash FROM observations o
          WHERE o.household_id = ? AND o.parse_method = 'sender-parser'
            AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.household_id = o.household_id AND t.observation_ids LIKE '%"' || o.id || '"%')
            -- A receipt on a card OE has no account for is already in review; matching it again would queue it twice.
            AND NOT EXISTS (SELECT 1 FROM review_queue r WHERE r.observation_id = o.id AND r.reason = 'unmatched_account' AND r.resolved = 0)
        `).all(household) as Array<{ document_hash: string }>;
        for (const doc of docs) await pipeline.processDocument(doc.document_hash, { skipLlmFallback: true });
        const attached = db.prepare(`
          SELECT COUNT(*) AS n FROM observations o WHERE o.household_id = ? AND o.parse_method = 'sender-parser'
            AND EXISTS (SELECT 1 FROM transactions t WHERE t.household_id = o.household_id AND t.observation_ids LIKE '%"' || o.id || '"%')
        `).get(household) as { n: number };
        console.log(JSON.stringify({ household, documents: docs.length, receiptsOnTransactions: attached.n }));
      } else {
        throw new Error(`unknown command ${command ?? ''}`);
      }
    });
  }
  db.close();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
