import crypto from 'crypto';
import type Database from 'better-sqlite3';
import type { ParsedObservation } from '../../adapters/adapter.js';
import { hh } from '../../lib/tenancy.js';
import { mailText, senderKey, type MailText } from './mail-text.js';
import {
  applySpec,
  compareToExpectation,
  validateSpec,
  type SampleExpectation,
  type SenderParserSpec,
  type SpecResult,
} from './spec.js';

export interface SenderParserRow {
  id: string;
  sender: string;
  status: 'draft' | 'active' | 'rejected' | 'retired';
  samplesTotal: number;
  samplesPassed: number;
  failures: string[];
  createdAt: number;
  activatedAt: number | null;
}

export interface QueuedSample {
  reviewId: string;
  documentHash: string;
  sender: string;
  mail: MailText;
}

export interface RerunCounts {
  queued: number;
  parsed: number;
  notTransaction: number;
  /** A template matched but a field was missing; the mail stays queued. */
  failed: number;
  /** No active parser, or no template for this kind of mail. */
  untouched: number;
  bySender: Record<string, { parsed: number; notTransaction: number; failed: number; untouched: number }>;
}

export interface VerifyOutcome {
  parserId: string;
  sender: string;
  status: 'active' | 'rejected';
  samplesTotal: number;
  samplesPassed: number;
  /** "sample 3: amount, date" — field names only. */
  failures: string[];
}

/**
 * Stores sender parsers, activates one only when it reproduces every queued sample of its sender,
 * and runs the active one on new mail.
 */
export class SenderParserService {
  constructor(
    private db: Database.Database,
    private loadRaw: (documentHash: string) => Promise<Buffer | null>,
    private now: () => number = () => Date.now(),
  ) {}

  /** Unresolved unparsed mail in the review queue, decoded and grouped by sender. */
  async queuedSamples(): Promise<Map<string, QueuedSample[]>> {
    const rows = this.db.prepare(`
      SELECT id, document_hash FROM review_queue
      WHERE household_id = ? AND reason IN ('unparsed_alert', 'unparsed_receipt') AND resolved = 0 AND document_hash IS NOT NULL
      ORDER BY created_at, rowid
    `).all(hh()) as Array<{ id: string; document_hash: string }>;
    const bySender = new Map<string, QueuedSample[]>();
    for (const row of rows) {
      const raw = await this.loadRaw(row.document_hash);
      if (!raw) continue;
      const mail = mailText(raw.toString('utf-8'));
      const sender = senderKey(mail.from);
      if (!sender) continue;
      const list = bySender.get(sender) ?? [];
      list.push({ reviewId: row.id, documentHash: row.document_hash, sender, mail });
      bySender.set(sender, list);
    }
    return bySender;
  }

  /**
   * Record a drafted spec and check it against every queued sample of its sender.
   * It goes active only if each sample has an independent read and the spec agrees with all of them.
   */
  verifyAndStore(
    spec: SenderParserSpec,
    expectations: SampleExpectation[],
    samples: QueuedSample[],
    draftedBy: string,
  ): VerifyOutcome {
    const id = crypto.randomBytes(8).toString('hex');
    const failures: string[] = [];
    const errors = validateSpec(spec);
    if (errors.length > 0) failures.push(...errors.map((e) => `spec: ${e}`));
    if (samples.length === 0) failures.push('no samples');
    const byHash = new Map(expectations.map((e) => [e.documentHash, e]));
    const checked: Array<{ hash: string; expectation: SampleExpectation | null; mismatches: string[] }> = [];
    samples.forEach((sample, index) => {
      const expectation = byHash.get(sample.documentHash) ?? null;
      let mismatches: string[];
      if (!expectation) mismatches = ['no independent read'];
      else if (errors.length > 0) mismatches = ['spec invalid'];
      else mismatches = compareToExpectation(applySpec(spec, sample.mail), expectation);
      if (mismatches.length > 0) failures.push(`sample ${index + 1}: ${mismatches.join(', ')}`);
      checked.push({ hash: sample.documentHash, expectation, mismatches });
    });
    const passed = checked.filter((c) => c.mismatches.length === 0).length;
    const status: 'active' | 'rejected' = failures.length === 0 ? 'active' : 'rejected';
    const at = this.now();

    this.db.transaction(() => {
      if (status === 'active') {
        this.db.prepare(`UPDATE sender_parsers SET status = 'retired' WHERE household_id = ? AND sender = ? AND status = 'active'`)
          .run(hh(), spec.sender);
      }
      this.db.prepare(`
        INSERT INTO sender_parsers (id, household_id, sender, spec, status, drafted_by, samples_total, samples_passed,
          failures, created_at, activated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, hh(), spec.sender, JSON.stringify(spec), status, draftedBy, samples.length, passed,
        failures.length ? JSON.stringify(failures) : null, at, status === 'active' ? at : null);
      const insert = this.db.prepare(`
        INSERT INTO sender_parser_samples (parser_id, document_hash, expectation, passed, mismatches) VALUES (?, ?, ?, ?, ?)
      `);
      for (const c of checked) {
        insert.run(id, c.hash, JSON.stringify(c.expectation), c.mismatches.length === 0 ? 1 : 0,
          c.mismatches.length ? JSON.stringify(c.mismatches) : null);
      }
    })();

    return { parserId: id, sender: spec.sender, status, samplesTotal: samples.length, samplesPassed: passed, failures };
  }

  activeSpec(sender: string): SenderParserSpec | null {
    const row = this.db.prepare(`SELECT spec FROM sender_parsers WHERE household_id = ? AND sender = ? AND status = 'active'`)
      .get(hh(), sender) as { spec: string } | undefined;
    return row ? JSON.parse(row.spec) as SenderParserSpec : null;
  }

  /** Run the sender's active parser on a mail; null when there is none or no template fits. */
  parse(emailText: string): SpecResult | null {
    const mail = mailText(emailText);
    const sender = senderKey(mail.from);
    if (!sender) return null;
    const spec = this.activeSpec(sender);
    if (!spec) return null;
    const result = applySpec(spec, mail);
    return result.status === 'no_template' ? null : result;
  }

  list(): SenderParserRow[] {
    const rows = this.db.prepare(`
      SELECT id, sender, status, samples_total, samples_passed, failures, created_at, activated_at
      FROM sender_parsers WHERE household_id = ? ORDER BY sender, created_at, rowid
    `).all(hh()) as Array<{ id: string; sender: string; status: SenderParserRow['status']; samples_total: number;
      samples_passed: number; failures: string | null; created_at: number; activated_at: number | null }>;
    return rows.map((r) => ({
      id: r.id,
      sender: r.sender,
      status: r.status,
      samplesTotal: r.samples_total,
      samplesPassed: r.samples_passed,
      failures: r.failures ? JSON.parse(r.failures) as string[] : [],
      createdAt: r.created_at,
      activatedAt: r.activated_at,
    }));
  }

  /**
   * Run the unresolved unparsed mail in the review queue through the active parsers.
   * Parsed mail becomes an observation (then the normal match and categorise pipeline);
   * mail a parser marks as no transaction is resolved; anything else stays queued.
   */
  async rerunQueue(
    pipeline: { processDocument: (hash: string, options: { skipLlmFallback?: boolean }) => Promise<unknown> } | null,
    options: { dryRun?: boolean } = {},
  ): Promise<RerunCounts> {
    const counts: RerunCounts = { queued: 0, parsed: 0, notTransaction: 0, failed: 0, untouched: 0, bySender: {} };
    const queued = await this.queuedSamples();
    for (const [sender, samples] of queued) {
      const tally = counts.bySender[sender] ?? { parsed: 0, notTransaction: 0, failed: 0, untouched: 0 };
      counts.bySender[sender] = tally;
      const spec = this.activeSpec(sender);
      for (const sample of samples) {
        counts.queued += 1;
        const result = spec ? applySpec(spec, sample.mail) : null;
        if (!result || result.status === 'no_template') {
          counts.untouched += 1;
          tally.untouched += 1;
          continue;
        }
        if (result.status === 'failed') {
          counts.failed += 1;
          tally.failed += 1;
          continue;
        }
        if (result.status === 'not_transaction') {
          counts.notTransaction += 1;
          tally.notTransaction += 1;
          if (!options.dryRun) this.resolveReview(sample.reviewId, `sender-parser: not a transaction (${result.templateId})`);
          continue;
        }
        counts.parsed += 1;
        tally.parsed += 1;
        if (options.dryRun) continue;
        const existing = this.db.prepare('SELECT COUNT(*) AS n FROM observations WHERE document_hash = ? AND household_id = ?')
          .get(sample.documentHash, hh()) as { n: number };
        if (existing.n === 0) insertObservation(this.db, sample.documentHash, result.observation, this.now());
        this.resolveReview(sample.reviewId, `sender-parser: parsed (${result.templateId})`);
        if (pipeline) await pipeline.processDocument(sample.documentHash, { skipLlmFallback: true });
      }
    }
    return counts;
  }

  private resolveReview(reviewId: string, resolution: string): void {
    this.db.prepare(`
      UPDATE review_queue SET resolved = 1, resolved_at = ?, detail = json_set(COALESCE(detail, '{}'), '$.resolution', ?)
      WHERE id = ? AND household_id = ?
    `).run(this.now(), resolution, reviewId, hh());
  }
}

export function insertObservation(
  db: Database.Database,
  documentHash: string,
  obs: ParsedObservation,
  createdAt: number,
): string {
  const id = crypto.randomBytes(8).toString('hex');
  db.prepare(`
    INSERT INTO observations (
      id, household_id, document_hash, account_hint, amount_cents, currency,
      fx_amount_cents, fx_currency, timestamp, merchant_text,
      reference, kind, adapter_name, created_at, parse_confidence, parse_method
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, hh(), documentHash, obs.accountHint, obs.amountCents, obs.currency,
    obs.fxAmountCents || null, obs.fxCurrency || null, obs.timestamp, obs.merchantText,
    obs.reference || null, obs.kind, obs.adapterName, createdAt,
    obs.parseConfidence ?? null, obs.parseMethod ?? null,
  );
  return id;
}
