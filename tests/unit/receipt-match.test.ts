import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { PipelineService } from '../../src/server/services/pipeline-service.js';
import { runMigrations } from '../../src/server/db/migrations.js';

// A merchant receipt (drafted sender parser) corroborates the bank's line; it never creates one.
describe('receipt matching', () => {
  let db: Database.Database;
  let pipeline: PipelineService;
  const base = new Date('2026-12-10T04:00:00Z').getTime();
  const minute = 60_000;

  function observe(doc: string, adapter: string, merchant: string, at: number, cents = -1840): void {
    db.prepare(`INSERT INTO raw_documents (hash, filename, mime_type, uploaded_at, size_bytes) VALUES (?, ?, 'message/rfc822', 1, 1)`)
      .run(doc, `${doc}.eml`);
    db.prepare(`
      INSERT INTO observations (id, document_hash, account_hint, amount_cents, currency, timestamp, merchant_text, kind, adapter_name, created_at)
      VALUES (?, ?, 'card-1234', ?, 'SGD', ?, ?, 'purchase', ?, 1)
    `).run(`obs-${doc}`, doc, cents, at, merchant, adapter);
  }

  const transactions = () => db.prepare('SELECT id, merchant_text, observation_ids FROM transactions ORDER BY timestamp').all() as Array<{
    id: string; merchant_text: string; observation_ids: string;
  }>;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    db.prepare(`INSERT INTO accounts (id, name, aliases, account_group, created_at) VALUES ('card', 'Card', '["card-1234"]', 'credit', 1)`).run();
    pipeline = new PipelineService(db, null, [{ accountHint: 'card-1234', accountAlias: 'card-1234', accountId: 'card' }]);
  });

  it('joins the bank alert for the same charge, whatever the merchant wording', async () => {
    observe('alert', 'ocbc-alert', 'GRAB*A-8XYZ SINGAPORE', base);
    await pipeline.processDocument('alert');
    observe('receipt', 'sender:ride.example', 'Ride Co', base + 4 * minute);
    await pipeline.processDocument('receipt');
    const txs = transactions();
    expect(txs).toHaveLength(1);
    expect(JSON.parse(txs[0]!.observation_ids)).toEqual(['obs-alert', 'obs-receipt']);
    expect(txs[0]!.merchant_text).toBe('GRAB*A-8XYZ SINGAPORE');
  });

  it('waits when it comes first, and the alert picks it up', async () => {
    observe('receipt', 'sender:ride.example', 'Ride Co', base);
    await pipeline.processDocument('receipt');
    expect(transactions()).toHaveLength(0);
    observe('alert', 'ocbc-alert', 'GRAB*A-8XYZ SINGAPORE', base + 10 * minute);
    await pipeline.processDocument('alert');
    const txs = transactions();
    expect(txs).toHaveLength(1);
    expect(JSON.parse(txs[0]!.observation_ids)).toEqual(['obs-alert', 'obs-receipt']);
  });

  it('never creates a transaction alone, and ignores lines far apart or of another amount', async () => {
    observe('alert', 'ocbc-alert', 'GRAB*A-8XYZ SINGAPORE', base);
    await pipeline.processDocument('alert');
    observe('late', 'sender:ride.example', 'Ride Co', base + 2 * 60 * minute);
    observe('other', 'sender:ride.example', 'Ride Co', base + minute, -1841);
    await pipeline.processDocument('late');
    await pipeline.processDocument('other');
    const txs = transactions();
    expect(txs).toHaveLength(1);
    expect(JSON.parse(txs[0]!.observation_ids)).toEqual(['obs-alert']);
  });

  it('puts two receipts from one sender on two charges, not one', async () => {
    observe('a1', 'ocbc-alert', 'GRAB*A-1', base);
    observe('a2', 'ocbc-alert', 'GRAB*A-2', base + 2 * minute);
    await pipeline.processDocument('a1');
    await pipeline.processDocument('a2');
    observe('r1', 'sender:ride.example', 'Ride Co', base + minute);
    observe('r2', 'sender:ride.example', 'Ride Co', base + 3 * minute);
    await pipeline.processDocument('r1');
    await pipeline.processDocument('r2');
    const ids = transactions().map((t) => JSON.parse(t.observation_ids) as string[]);
    expect(ids).toEqual([['obs-a1', 'obs-r1'], ['obs-a2', 'obs-r2']]);
  });

  it('joins a bank line hours later when the merchant names agree, and only then', async () => {
    observe('alert', 'ocbc-alert', 'GRAB*A-8XYZ SINGAPORE', base + 10 * 60 * minute);
    observe('other', 'ocbc-alert', 'COFFEE HOUSE', base + 9 * 60 * minute, -990);
    await pipeline.processDocument('alert');
    await pipeline.processDocument('other');
    observe('grab', 'sender:grab.example', 'Grab', base);
    observe('cafe', 'sender:cafe.example', 'Bean Counter', base + 60 * minute, -990);
    await pipeline.processDocument('grab');
    await pipeline.processDocument('cafe');
    const ids = transactions().map((t) => JSON.parse(t.observation_ids) as string[]);
    expect(ids).toEqual([['obs-other'], ['obs-alert', 'obs-grab']]);
  });

  it('a later alert picks up a compatible receipt from hours before', async () => {
    observe('grab', 'sender:grab.example', 'Grab', base);
    await pipeline.processDocument('grab');
    observe('alert', 'ocbc-alert', 'GRAB*A-8XYZ SINGAPORE', base + 12 * 60 * minute);
    await pipeline.processDocument('alert');
    expect(transactions().map((t) => JSON.parse(t.observation_ids))).toEqual([['obs-alert', 'obs-grab']]);
  });
});
