import type Database from 'better-sqlite3';

export const LOCATION_POINT_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const INBOUND_MAIL_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const HOOK_EVENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SMS_MESSAGE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export function purgeOldLocationPoints(db: Database.Database, now = Date.now()): number {
  const cutoff = now - LOCATION_POINT_TTL_MS;
  const result = db.prepare('DELETE FROM location_points WHERE recorded_at < ?').run(cutoff);
  return result.changes;
}

/**
 * Drops the mail log rows after 30 days. The stored email itself goes too, unless something still
 * relies on it as evidence: a ledger observation, a statement, an order, a review item or a parser
 * sample. Files are removed only after the database commit, so a rollback never loses one.
 */
export function purgeOldInboundMail(
  db: Database.Database,
  unlink?: (hash: string) => void,
  now = Date.now(),
): number {
  const cutoff = now - INBOUND_MAIL_TTL_MS;
  const rows = db.prepare(
    'SELECT id, document_hash FROM inbound_mail WHERE received_at < ?',
  ).all(cutoff) as Array<{ id: string; document_hash: string }>;
  if (rows.length === 0) return 0;
  const deleteMail = db.prepare('DELETE FROM inbound_mail WHERE id = ?');
  const deleteDoc = db.prepare(`
    DELETE FROM raw_documents WHERE hash = ?
      AND NOT EXISTS (SELECT 1 FROM inbound_mail WHERE document_hash = raw_documents.hash)
      AND NOT EXISTS (SELECT 1 FROM observations WHERE document_hash = raw_documents.hash)
      AND NOT EXISTS (SELECT 1 FROM statement_periods WHERE document_hash = raw_documents.hash)
      AND NOT EXISTS (SELECT 1 FROM orders WHERE source_hash = raw_documents.hash)
      AND NOT EXISTS (SELECT 1 FROM review_queue WHERE document_hash = raw_documents.hash)
      AND NOT EXISTS (SELECT 1 FROM sender_parser_samples WHERE document_hash = raw_documents.hash)
  `);
  const removed: string[] = [];
  db.transaction(() => {
    for (const row of rows) deleteMail.run(row.id);
    for (const hash of new Set(rows.map((row) => row.document_hash))) {
      if (deleteDoc.run(hash).changes > 0) removed.push(hash);
    }
  })();
  for (const hash of removed) unlink?.(hash);
  return rows.length;
}

export function purgeOldHookEvents(db: Database.Database, now = Date.now()): number {
  const cutoff = now - HOOK_EVENT_TTL_MS;
  const result = db.prepare('DELETE FROM ingest_hook_events WHERE received_at < ?').run(cutoff);
  return result.changes;
}

/** Raw SMS text is kept 90 days. Observations made from alerts stay with the ledger. */
export function purgeOldSmsMessages(db: Database.Database, now = Date.now()): number {
  const cutoff = now - SMS_MESSAGE_TTL_MS;
  const result = db.prepare('DELETE FROM sms_messages WHERE received_at < ?').run(cutoff);
  return result.changes;
}
