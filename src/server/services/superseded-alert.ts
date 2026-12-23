import type Database from 'better-sqlite3';
import { LedgerLog } from './ledger-log.js';
import { SettlementService } from './settlement-service.js';

export function isRedacted(emailText: string): boolean {
  return emailText.includes('[redacted code]');
}

/**
 * Retires what was read from a document, because a better copy of it is about to be read. The document
 * and its observations stay; they just stop standing for a transaction.
 */
export function supersedeAlert(db: Database.Database, documentHash: string, log = new LedgerLog(db, 'supersede')): void {
  const cause = 'masked copy replaced';
  const settlement = new SettlementService(db);
  db.transaction(() => {
    const observations = db.prepare("SELECT id, adapter_name FROM observations WHERE document_hash = ? AND is_statement = 0 AND adapter_name NOT LIKE 'superseded:%'")
      .all(documentHash) as Array<{ id: string; adapter_name: string }>;
    for (const observation of observations) {
      const holders = db.prepare('SELECT id, observation_ids FROM transactions WHERE EXISTS (SELECT 1 FROM json_each(observation_ids) WHERE value = ?)')
        .all(observation.id) as Array<{ id: string; observation_ids: string }>;
      for (const holder of holders) {
        const rest = (JSON.parse(holder.observation_ids) as string[]).filter((id) => id !== observation.id);
        if (rest.length > 0) log.update('transactions', holder.id, { observation_ids: JSON.stringify(rest) }, cause);
        else settlement.drop(holder.id, log, cause);
      }
      log.update('observations', observation.id, { adapter_name: `superseded:${observation.adapter_name}`, account_hint: 'superseded' }, cause);
    }
    const reviews = db.prepare(`
      SELECT id FROM review_queue WHERE resolved = 0
        AND (document_hash = ? OR observation_id IN (SELECT id FROM observations WHERE document_hash = ?))
    `).all(documentHash, documentHash) as Array<{ id: string }>;
    for (const review of reviews) log.update('review_queue', review.id, { resolved: 1, resolved_at: Date.now() }, cause);
  })();
}
