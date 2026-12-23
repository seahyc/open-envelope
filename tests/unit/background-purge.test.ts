import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../src/server/db/migrations.js';
import { runBackgroundJob } from '../../src/server/lib/background-job.js';
import { purgeOldInboundMail, INBOUND_MAIL_TTL_MS } from '../../src/server/services/context/retention.js';

const now = Date.UTC(2026, 11, 23);
const old = now - INBOUND_MAIL_TTL_MS - 1000;

function setup() {
  const db = new Database(':memory:');
  runMigrations(db, { quiet: true });
  db.pragma('foreign_keys = ON');
  const mail = (id: string, hash: string, at = old) => {
    db.prepare(
      "INSERT OR IGNORE INTO raw_documents (hash, filename, mime_type, uploaded_at, size_bytes) VALUES (?, 'm.eml', 'message/rfc822', ?, 1)",
    ).run(hash, at);
    db.prepare("INSERT INTO inbound_mail (id, document_hash, kind, received_at) VALUES (?, ?, 'x', ?)").run(id, hash, at);
  };
  const docs = () => (db.prepare('SELECT hash FROM raw_documents ORDER BY hash').all() as Array<{ hash: string }>).map((r) => r.hash);
  return { db, mail, docs };
}

describe('inbound mail purge', () => {
  it('keeps emails that a transaction, statement or order still relies on', () => {
    const { db, mail, docs } = setup();
    for (const hash of ['obs', 'order', 'spare', 'statement']) mail(hash, hash);
    db.prepare("INSERT INTO accounts (id, name, aliases, account_group, created_at) VALUES ('a', 'A', '[]', 'cash', 0)").run();
    db.prepare("INSERT INTO observations (id, document_hash, account_hint, amount_cents, currency, timestamp, merchant_text, kind, adapter_name, created_at) VALUES ('o', 'obs', 'a', -1, 'SGD', 0, 'M', 'purchase', 't', 0)").run();
    db.prepare("INSERT INTO statement_periods (id, account_id, start_date, end_date, opening_balance_cents, closing_balance_cents, document_hash, created_at) VALUES ('p', 'a', 0, 1, 0, 0, 'statement', 0)").run();
    db.prepare("INSERT INTO orders (id, merchant, order_ref, source_hash, created_at) VALUES ('r', 'M', '1', 'order', 0)").run();
    const unlink = vi.fn();
    expect(purgeOldInboundMail(db, unlink, now)).toBe(4);
    expect(docs()).toEqual(['obs', 'order', 'statement']);
    expect(unlink.mock.calls).toEqual([['spare']]);
    expect(purgeOldInboundMail(db, unlink, now)).toBe(0);
  });

  it('keeps an email that arrived again recently', () => {
    const { db, mail, docs } = setup();
    mail('first', 'same');
    mail('again', 'same', now);
    expect(purgeOldInboundMail(db, undefined, now)).toBe(1);
    expect(docs()).toEqual(['same']);
  });

  it('removes no file when the database change rolls back', () => {
    const { db, mail, docs } = setup();
    mail('a', 'a');
    mail('b', 'b');
    db.exec("CREATE TRIGGER stop BEFORE DELETE ON raw_documents WHEN OLD.hash = 'b' BEGIN SELECT RAISE(ABORT, 'no'); END");
    const unlink = vi.fn();
    expect(() => purgeOldInboundMail(db, unlink, now)).toThrow('no');
    expect(unlink).not.toHaveBeenCalled();
    expect(docs()).toEqual(['a', 'b']);
  });
});

describe('background jobs', () => {
  it('logs a failure instead of throwing, sync or async', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(runBackgroundJob('sync', () => { throw new Error('boom'); })).resolves.toBeUndefined();
    await expect(runBackgroundJob('async', async () => { throw new Error('boom'); })).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });
});
