import type Database from 'better-sqlite3';
import type { DocumentStore } from '../storage/document-store.js';
import type { ImportResult } from '../../shared/types.js';
import type { AdapterRegistry } from '../adapters/registry.js';
import type { PipelineService } from './pipeline-service.js';
import type { ParsedObservation, StatementPeriod } from '../adapters/adapter.js';
import { extractPdfText, isLockedPdf, isPdfBuffer } from '../lib/pdf-text-extractor.js';
import { StatementGuard } from './statement-guard.js';
import { keepPaper, readPaper, settlePayslips } from './household-papers.js';
import { loadCategorySchema } from '../categoriser/schema.js';
import crypto from 'crypto';
import { PipelineRecorder, timedStage } from '../pipeline/recorder.js';
import { defineStage } from '../pipeline/runner.js';
import { stageResult } from '../pipeline/stage.js';
import { LINEAR_STAGES } from '../pipeline/definition.js';
import { hh } from '../lib/tenancy.js';

function stageMeta(id: string): { name: string; version: string; description: string } {
  const node = LINEAR_STAGES.find((stage) => stage.id === id);
  return {
    name: node?.name ?? id,
    version: node?.version ?? '1.0.0',
    description: node?.description ?? id,
  };
}

export class ImportService {
  private recorder: PipelineRecorder;

  constructor(
    private db: Database.Database,
    private documentStore: DocumentStore,
    private registry: AdapterRegistry,
    private pipelineService: PipelineService
  ) {
    this.recorder = new PipelineRecorder(db);
  }

  /**
   * `hold` is for imports nobody is watching: a file that cannot be read, whose lines do not lead from
   * its opening balance to its closing one, or whose account is not here, changes nothing at all.
   */
  async import(filename: string, content: Buffer, { hold = false }: { hold?: boolean } = {}): Promise<ImportResult> {
    const result = await this.read(filename, content, hold);
    // A statement can bring the deposit an earlier payslip explains, so this runs after either.
    if (result.outcome === undefined || result.outcome === 'added') settlePayslips(this.db, loadCategorySchema());
    return result;
  }

  private async read(filename: string, content: Buffer, hold: boolean): Promise<ImportResult> {
    if (await isLockedPdf(content)) {
      // Not kept: nothing in it can be read, and the unlocked copy is a different file.
      return {
        documentHash: '', observationsCreated: 0, observationsDuplicate: 0, transactionsCreated: 0, transactionsMerged: 0,
        errors: ['This PDF is locked with a password.'], outcome: 'locked',
      };
    }
    const nothing = { documentHash: '', observationsCreated: 0, observationsDuplicate: 0, transactionsCreated: 0, transactionsMerged: 0 };
    const paper = isPdfBuffer(content) ? readPaper(content, await extractPdfText(content)) : null;
    if (paper) {
      if (!paper.addsUp) return { ...nothing, errors: ['The figures in this file do not add up.'], adapterName: paper.kind, outcome: 'unbalanced' };
      return { ...nothing, errors: [], adapterName: paper.kind, outcome: keepPaper(this.db, paper) ? 'added' : 'already-had' };
    }
    const held = hold ? await this.reasonToHold(filename, content) : null;
    if (held) return { ...nothing, errors: [], ...held };

    const doc = await this.documentStore.store(filename, content);
    
    const existingDoc = this.db.prepare(
      'SELECT hash FROM raw_documents WHERE hash = ? AND household_id = ?'
    ).get(doc.hash, hh()) as { hash: string } | undefined;

    // A file nobody could read before is tried again: the reader may have learnt its format since.
    const wasRead = existingDoc && this.db.prepare(`
      SELECT 1 FROM observations WHERE document_hash = ? UNION SELECT 1 FROM statement_periods WHERE document_hash = ?
      UNION SELECT 1 FROM review_queue WHERE document_hash = ? AND reason = 'statement_conflict' LIMIT 1
    `).get(doc.hash, doc.hash, doc.hash);
    if (existingDoc && wasRead) {
      return {
        alreadyHad: true,
        outcome: 'already-had',
        documentHash: doc.hash,
        observationsCreated: 0,
        observationsDuplicate: 0,
        transactionsCreated: 0,
        transactionsMerged: 0,
        errors: [],
      };
    }

    const runId = this.recorder.beginRun(filename, doc.hash);

    const ctx = { runId, documentHash: doc.hash, filename };
    const ingest = defineStage(stageMeta('ingest'), async () => {
      this.db.prepare(`
        INSERT OR IGNORE INTO raw_documents (hash, household_id, filename, mime_type, uploaded_at, size_bytes)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(doc.hash, hh(), doc.filename, doc.mimeType, doc.uploadedAt, doc.sizeBytes);
      return stageResult(doc.hash, { inputCount: 1, outputCount: 1 });
    });
    await timedStage(this.recorder, runId, ingest.name, ingest.version, () => ingest.run(null, ctx));

    const bestMatch = await this.registry.findBestAdapter(content, filename, doc.mimeType);
    const detect = defineStage(stageMeta('detect-format'), async () => {
      return stageResult(bestMatch?.adapter.name ?? null, {
        inputCount: 1,
        outputCount: bestMatch ? 1 : 0,
        adapterName: bestMatch?.adapter.name,
        errorCount: bestMatch ? 0 : 1,
        errors: bestMatch ? [] : ['No adapter found'],
      });
    });
    await timedStage(this.recorder, runId, detect.name, detect.version, () => detect.run(null, ctx));
    
    if (!bestMatch) {
      const pipelineResult = await this.pipelineService.processDocument(doc.hash, { runId });
      this.recorder.finishRun(runId, 'error', {
        documentHash: doc.hash,
        errorCount: 1,
        transactionsCreated: pipelineResult.transactionsCreated,
        transactionsMerged: pipelineResult.transactionsMerged,
      });
      return {
        documentHash: doc.hash,
        observationsCreated: 0,
        observationsDuplicate: 0,
        transactionsCreated: pipelineResult.transactionsCreated,
        transactionsMerged: pipelineResult.transactionsMerged,
        errors: ['No adapter found'],
        outcome: 'unreadable',
      };
    }

    const adapter = bestMatch.adapter;
    
    if (!adapter) {
      return {
        documentHash: doc.hash,
        observationsCreated: 0,
        observationsDuplicate: 0,
        transactionsCreated: 0,
        transactionsMerged: 0,
        errors: [`No adapter found for MIME type: ${doc.mimeType}`],
      };
    }

    try {
      const parse = defineStage(stageMeta('parse'), async () => {
        const parseResult = await adapter.parse(content, doc.hash);
        const observations = Array.isArray(parseResult) ? parseResult : parseResult.observations;
        const parsedPeriods: StatementPeriod[] = [];
        if (!Array.isArray(parseResult)) {
          if (parseResult.statementPeriods) {
            parsedPeriods.push(...parseResult.statementPeriods);
          } else if (parseResult.statementPeriod) {
            parsedPeriods.push(parseResult.statementPeriod);
          }
        }
        return stageResult({ observations, periods: parsedPeriods }, {
          inputCount: 1,
          outputCount: observations.length,
          adapterName: adapter.name,
        });
      });
      const parseOutcome = await timedStage(this.recorder, runId, parse.name, parse.version, () => parse.run(null, ctx));
      const checked = this.withoutRepeats(doc.hash, parseOutcome.output.observations, parseOutcome.output.periods);
      const parsedObservations = checked.observations;
      const periods = checked.periods;
      
      let created = 0;
      let duplicate = parseOutcome.output.observations.length - parsedObservations.length;

      const errors: string[] = [];
      for (const conflict of checked.conflicts) {
        const message = `A different statement for ${conflict.account} ending ${conflict.ends} is already here, so this one was not added.`;
        errors.push(message);
        this.db.prepare(`
          INSERT INTO review_queue (id, household_id, observation_id, document_hash, reason, detail, created_at)
          VALUES (?, ?, NULL, ?, 'statement_conflict', ?, ?)
        `).run(crypto.randomBytes(8).toString('hex'), hh(), doc.hash, message, Date.now());
      }
      if (checked.repeated && parsedObservations.length === 0 && periods.length === 0) {
        this.recorder.finishRun(runId, errors.length > 0 ? 'error' : 'success', { documentHash: doc.hash, adapterName: adapter.name });
        return {
          documentHash: doc.hash, observationsCreated: 0, observationsDuplicate: duplicate, transactionsCreated: 0, transactionsMerged: 0,
          errors, adapterName: adapter.name, alreadyHad: errors.length === 0, outcome: errors.length > 0 ? 'conflict' : 'already-had',
        };
      }

      for (const statementPeriod of periods) {
        const hint = statementPeriod.accountHint || parsedObservations[0]?.accountHint || '';
        const accountId = this.pipelineService.resolveAccountForHint(hint, doc.hash);
        
        const dated = statementPeriod.startDate > 0 && statementPeriod.endDate > 0;
        if (!dated) errors.push('statement has no date, so its period was not recorded');

        if (accountId && dated) {
          const periodId = crypto.randomBytes(8).toString('hex');
          this.db.prepare(`
            INSERT INTO statement_periods (
              id, account_id, start_date, end_date,
              opening_balance_cents, closing_balance_cents,
              document_hash, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            periodId,
            accountId,
            statementPeriod.startDate,
            statementPeriod.endDate,
            statementPeriod.openingBalanceCents,
            statementPeriod.closingBalanceCents,
            doc.hash,
            'balanced',
            Date.now()
          );
        }

        if (
          parsedObservations.length === 0 &&
          statementPeriod.openingBalanceCents !== statementPeriod.closingBalanceCents
        ) {
          const message = 'adapter matched but parsed 0 lines while balances differ';
          errors.push(message);
          this.db.prepare(`
            INSERT INTO review_queue (id, observation_id, document_hash, reason, detail, created_at)
            VALUES (?, NULL, ?, ?, ?, ?)
          `).run(
            crypto.randomBytes(8).toString('hex'),
            doc.hash,
            'adapter_zero_lines_balance_mismatch',
            message,
            Date.now()
          );
        }
      }

      const insertObservation = this.db.prepare(`
        INSERT INTO observations (
          id, document_hash, account_hint, amount_cents, currency,
          fx_amount_cents, fx_currency, timestamp, merchant_text,
          reference, kind, adapter_name, is_statement, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const isCpf = adapter.name === 'cpf';
      if (isCpf) {
        this.db.prepare('BEGIN').run();
      }

      try {
        for (const obs of parsedObservations) {
          const id = this.createObservationId(
            doc.hash,
            obs.accountHint,
            obs.timestamp,
            obs.amountCents,
            obs.merchantText,
            obs.lineOrdinal
          );

          const existing = this.db.prepare(
            'SELECT id FROM observations WHERE id = ?'
          ).get(id) as { id: string } | undefined;

          if (existing) {
            duplicate++;
            continue;
          }

          insertObservation.run(
            id,
            doc.hash,
            obs.accountHint,
            obs.amountCents,
            obs.currency,
            obs.fxAmountCents ?? null,
            obs.fxCurrency ?? null,
            obs.timestamp,
            obs.merchantText,
            obs.reference ?? null,
            obs.kind,
            obs.adapterName,
            obs.isStatement ? 1 : 0,
            Date.now()
          );

          created++;
        }
        
        if (isCpf) {
          this.db.prepare('COMMIT').run();
        }
      } catch (txError) {
        if (isCpf) {
          this.db.prepare('ROLLBACK').run();
        }
        throw txError;
      }

      const upsert = defineStage(stageMeta('upsert'), async () => {
        return stageResult(null, {
          inputCount: parsedObservations.length,
          outputCount: created,
          adapterName: adapter.name,
        });
      });
      await timedStage(this.recorder, runId, upsert.name, upsert.version, () => upsert.run(null, ctx));

      const pipelineResult = await this.pipelineService.processDocument(doc.hash, {
        skipLlmFallback: periods.length > 0,
        runId,
      });

      this.recorder.finishRun(runId, errors.length > 0 ? 'error' : 'success', {
        documentHash: doc.hash,
        adapterName: adapter.name,
        observationsCreated: created,
        transactionsCreated: pipelineResult.transactionsCreated,
        transactionsMerged: pipelineResult.transactionsMerged,
        errorCount: errors.length,
        flaggedCount: errors.length,
      });

      return {
        documentHash: doc.hash,
        observationsCreated: created,
        observationsDuplicate: duplicate,
        transactionsCreated: pipelineResult.transactionsCreated,
        transactionsMerged: pipelineResult.transactionsMerged,
        errors,
        adapterName: adapter.name,
        hasStatementPeriod: periods.length > 0,
        outcome: checked.conflicts.length > 0 ? 'conflict' : created + duplicate + periods.length === 0 ? 'unreadable' : 'added',
      };
    } catch (error) {
      this.recorder.finishRun(runId, 'error', {
        documentHash: doc.hash,
        adapterName: adapter.name,
        errorCount: 1,
      });
      return {
        documentHash: doc.hash,
        observationsCreated: 0,
        observationsDuplicate: 0,
        transactionsCreated: 0,
        transactionsMerged: 0,
        errors: [error instanceof Error ? error.message : String(error)],
      };
    }
  }

  /** Leaves out the parts of a file that are already here in another file, and the parts that contradict it. */
  /** Reads the file without writing anything, and says why it should not go in. Null when it can. */
  private async reasonToHold(filename: string, content: Buffer): Promise<Pick<ImportResult, 'outcome' | 'adapterName'> | null> {
    const mimeType = isPdfBuffer(content) ? 'application/pdf' : 'text/plain';
    const adapter = (await this.registry.findBestAdapter(content, filename, mimeType))?.adapter;
    if (!adapter) return { outcome: 'unreadable' };
    const hash = crypto.createHash('sha256').update(content).digest('hex');
    const parsed = await adapter.parse(content, hash);
    const lines = Array.isArray(parsed) ? parsed : parsed.observations;
    const periods = Array.isArray(parsed) ? [] : parsed.statementPeriods ?? (parsed.statementPeriod ? [parsed.statementPeriod] : []);
    const dated = periods.length > 0 && periods.every((period) => period.startDate > 0 && period.endDate > 0);
    if (!dated) return { outcome: 'unreadable', adapterName: adapter.name };
    const hints = periods.map((period) => period.accountHint || lines[0]?.accountHint || '');
    if ([...hints, ...lines.map((line) => line.accountHint)].some((hint) => !this.pipelineService.resolveAccountForHint(hint, hash))) {
      return { outcome: 'no-account', adapterName: adapter.name };
    }
    const balanced = periods.every((period, i) => {
      const own = periods.length === 1 ? lines : lines.filter((line) => line.accountHint === hints[i]);
      return period.openingBalanceCents + own.reduce((sum, line) => sum + line.amountCents, 0) === period.closingBalanceCents;
    });
    return balanced ? null : { outcome: 'unbalanced', adapterName: adapter.name };
  }

  private withoutRepeats(documentHash: string, observations: ParsedObservation[], periods: StatementPeriod[]): {
    observations: ParsedObservation[]; periods: StatementPeriod[]; repeated: boolean; conflicts: Array<{ account: string; ends: string }>;
  } {
    const accountOf = (hint: string, hash: string) => this.pipelineService.resolveAccountForHint(hint, hash);
    const guard = new StatementGuard(this.db, accountOf);
    const accounts = new Map([...new Set(observations.map((line) => line.accountHint))].map((hint) => [hint, accountOf(hint, documentHash)]));
    const dropped = new Set<ParsedObservation>();
    const kept: StatementPeriod[] = [];
    const conflicts: Array<{ account: string; ends: string }> = [];
    const periodAccount = (period: StatementPeriod) => accountOf(period.accountHint || observations[0]?.accountHint || '', documentHash);
    for (const period of periods) {
      const accountId = periodAccount(period);
      if (!accountId || period.startDate <= 0 || period.endDate <= 0) { kept.push(period); continue; }
      const only = periods.filter((other) => periodAccount(other) === accountId).length === 1;
      const lines = observations.filter((line) => line.isStatement && accounts.get(line.accountHint) === accountId
        && (only || (line.timestamp >= period.startDate && line.timestamp < period.endDate + 86_400_000)));
      const verdict = guard.check(accountId, documentHash, period, lines);
      if (verdict === 'new') { kept.push(period); continue; }
      for (const line of lines) dropped.add(line);
      if (verdict === 'different') {
        const name = (this.db.prepare('SELECT name FROM accounts WHERE id = ?').get(accountId) as { name: string }).name;
        conflicts.push({ account: name, ends: new Date(period.endDate).toLocaleDateString('en-SG', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Singapore' }) });
      }
    }
    if (periods.length === 0) {
      for (const accountId of new Set([...accounts.values()].filter((id): id is string => id !== null))) {
        const lines = observations.filter((line) => line.isStatement && accounts.get(line.accountHint) === accountId);
        if (guard.allKnown(accountId, documentHash, lines)) for (const line of lines) dropped.add(line);
      }
    }
    return {
      observations: observations.filter((line) => !dropped.has(line)), periods: kept,
      repeated: dropped.size > 0 || kept.length < periods.length, conflicts,
    };
  }

  private createObservationId(
    documentHash: string,
    accountHint: string,
    timestamp: number,
    amountCents: number,
    merchantText: string,
    lineOrdinal?: number
  ): string {
    const ordinal = lineOrdinal !== undefined ? `${lineOrdinal}:` : '';
    const data = `${documentHash}:${ordinal}${accountHint}:${timestamp}:${amountCents}:${merchantText}`;
    return crypto.createHash('sha256').update(data).digest('hex').substring(0, 16);
  }
}
