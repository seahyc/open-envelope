import type Database from 'better-sqlite3';
import { logger } from '../lib/logger.js';
import type { LLMProvider } from '../lib/llm-provider.js';
import { assertNotLLMSourced } from '../lib/llm-guards.js';
import crypto from 'crypto';
import { MerchantNormalizationService } from './merchant-normalization-service.js';
import { LLMFallbackParser } from './llm-fallback-parser.js';
import { resolveAccountId } from '../lib/account-resolve.js';
import { PipelineRecorder, timedStage } from '../pipeline/recorder.js';
import { defineStage, runStages } from '../pipeline/runner.js';
import type { Stage } from '../pipeline/stage.js';
import { stageResult } from '../pipeline/stage.js';
import { LINEAR_STAGES } from '../pipeline/definition.js';
import { hh } from '../lib/tenancy.js';
import { CategoriserService } from '../categoriser/service.js';
import { createCategoriserProvider, providerConfigFromEnv } from '../categoriser/providers.js';
import { ReconciliationService } from './reconciliation-service.js';
import { SettlementService } from './settlement-service.js';
import { TransferService } from './transfer-service.js';
import {
  enrichmentServiceFromEnv,
  hasMemoryOrRuleMatch,
  type MerchantEnrichmentService,
} from './merchant-enrichment-service.js';
import { parsePayeeAndUen } from './payee-parse.js';
import { contextFlag } from '../lib/context-flags.js';
import { merchantsCompatible, normalizeMerchantForMatch } from '../lib/merchant-compat.js';
import { TriangulateService } from './context/triangulate.js';
import { OrderMatchService } from './context/order-match.js';
import type { ShopChargeEvent } from './context/order-sync-trigger.js';

type ObservationRow = {
  id: string;
  account_hint: string;
  adapter_name: string;
  timestamp: number;
  amount_cents: number;
  merchant_text: string;
  kind: string;
  currency: string;
  fx_currency: string | null;
  is_statement: number;
};

type DocumentState = {
  documentHash: string;
  observations: ObservationRow[];
  result: PipelineResult;
  matchedTxIds: string[];
};

function stageMeta(id: string): { name: string; version: string; description: string } {
  const node = LINEAR_STAGES.find((stage) => stage.id === id);
  return {
    name: node?.name ?? id,
    version: node?.version ?? '1.0.0',
    description: node?.description ?? id,
  };
}

/** A bank can report one charge by email and by SMS; the two alerts land within minutes. */
export const CROSS_CHANNEL_ALERT_WINDOW_MS = 15 * 60 * 1000;

/**
 * A merchant's own receipt (a drafted sender parser, adapter "sender:<domain>") for a charge the bank
 * also reports. It corroborates the bank's line and never creates one by itself: the bank's alert or
 * statement owns the account. Within RECEIPT_MATCH_WINDOW_MS the merchant wording is ignored (a card
 * wrapper renames it); up to RECEIPT_MERCHANT_WINDOW_MS the names must be compatible (a ride app's
 * receipt and the bank's capture can be most of a day apart).
 */
export const RECEIPT_MATCH_WINDOW_MS = 30 * 60 * 1000;
export const RECEIPT_MERCHANT_WINDOW_MS = 24 * 60 * 60 * 1000;

function receiptFits(gapMs: number, receiptMerchant: string, bankMerchant: string): boolean {
  if (gapMs <= RECEIPT_MATCH_WINDOW_MS) return true;
  return gapMs <= RECEIPT_MERCHANT_WINDOW_MS && receiptNamesBank(receiptMerchant, bankMerchant);
}

/** A receipt names the brand ("Grab"); the bank line wraps it ("GRAB*A-8XYZ SINGAPORE", "AMAZE* GRAB SG"). */
export function receiptNamesBank(receiptMerchant: string, bankMerchant: string): boolean {
  const brand = normalizeMerchantForMatch(receiptMerchant);
  const bank = normalizeMerchantForMatch(bankMerchant);
  if (brand.length >= 4 && bank.startsWith(brand)) return true;
  if (brand.length >= 5 && bank.includes(brand)) return true;
  return merchantsCompatible(receiptMerchant, bankMerchant);
}

export function isReceiptAdapter(adapterName: string): boolean {
  return adapterName.startsWith('sender:');
}

/** Each bus or train tap makes the bank check the card with S$0.10. The fares are billed later, as one amount. */
export function isTransitHold(merchant: string, amountCents: number): boolean {
  return amountCents === -10 && /\bBUS\s*\/\s*MRT\b/i.test(merchant);
}

function alertChannel(adapterName: string): 'sms' | 'email' {
  return adapterName.startsWith('sms-') ? 'sms' : 'email';
}

export interface PipelineResult {
  documentHash: string;
  adapterName: string;
  observationsCreated: number;
  transactionsCreated: number;
  transactionsMerged: number;
  categorized: number;
  errors: string[];
  unparsed: boolean;
}

export interface AccountMapping {
  folderPattern?: string;
  accountHint?: string;
  accountAlias: string;
  accountId?: string;
}

export class PipelineService {
  private merchantNormalizationService: MerchantNormalizationService;
  private llmFallbackParser: LLMFallbackParser;
  private documentStore: { retrieve: (hash: string) => Promise<Buffer | null> };
  readonly recorder: PipelineRecorder;
  readonly categoriser: CategoriserService;
  private reconciliationService: ReconciliationService;
  private settlement: SettlementService;
  private transferService: TransferService;
  private enrichment: MerchantEnrichmentService;
  readonly triangulate: TriangulateService;
  readonly orderMatch: OrderMatchService;
  /** Called for each fresh marketplace charge that no order explains (event-driven order sync). */
  shopChargeListener: ((event: ShopChargeEvent) => void) | null = null;

  constructor(
    private db: Database.Database,
    private llmProvider: LLMProvider | null,
    private accountMappings: AccountMapping[],
    documentStore?: { retrieve: (hash: string) => Promise<Buffer | null> }
  ) {
    this.merchantNormalizationService = new MerchantNormalizationService(db, llmProvider);
    this.llmFallbackParser = new LLMFallbackParser(db, llmProvider);
    this.documentStore = documentStore || { retrieve: async () => null };
    this.recorder = new PipelineRecorder(db);
    this.categoriser = new CategoriserService(db, {
      provider: createCategoriserProvider(process.env.CATEGORISER_PROVIDER || 'none', providerConfigFromEnv()),
    });
    this.reconciliationService = new ReconciliationService(db, accountMappings);
    this.settlement = new SettlementService(db);
    this.transferService = new TransferService(db);
    this.enrichment = enrichmentServiceFromEnv(db);
    this.triangulate = new TriangulateService(db);
    this.orderMatch = new OrderMatchService(db);
  }

  async processDocument(
    documentHash: string,
    options: { skipLlmFallback?: boolean; runId?: string } = {}
  ): Promise<PipelineResult> {
    const result: PipelineResult = {
      documentHash,
      adapterName: '',
      observationsCreated: 0,
      transactionsCreated: 0,
      transactionsMerged: 0,
      categorized: 0,
      errors: [],
      unparsed: false,
    };

    const ownsRun = !options.runId;
    const runId = options.runId ?? this.recorder.beginRun(undefined, documentHash);

    try {
      const observations = this.db
        .prepare('SELECT * FROM observations WHERE document_hash = ? AND household_id = ?')
        .all(documentHash, hh()) as Array<{
          id: string;
          account_hint: string;
          adapter_name: string;
          timestamp: number;
          amount_cents: number;
          merchant_text: string;
          kind: string;
          currency: string;
          fx_currency: string | null;
          is_statement: number;
        }>;

      if (observations.length === 0) {
        const existingPeriods = this.db.prepare(
          'SELECT id FROM statement_periods WHERE document_hash = ?'
        ).all(documentHash) as Array<{ id: string }>;

        if (existingPeriods.length > 0) {
          await timedStage(this.recorder, runId, 'reconcile', '1.0.0', async () => {
            const flagged = await this.updateStatementPeriods(documentHash);
            return stageResult(null, { inputCount: existingPeriods.length, outputCount: existingPeriods.length, flaggedCount: flagged });
          });
          await this.recordReviewStage(runId, documentHash);
          if (ownsRun) this.recorder.finishRun(runId, 'success', { documentHash, flaggedCount: existingPeriods.length });
          return result;
        }

        result.unparsed = true;
        result.errors.push('No observations created');

        if (this.llmProvider && !options.skipLlmFallback) {
          await timedStage(this.recorder, runId, 'detect-format', '1.0.0', async () => {
            await this.tryLLMFallbackParser(documentHash);
            return stageResult(null, { inputCount: 1, outputCount: 0, adapterName: 'llm-fallback' });
          });
        }

        await this.recordReviewStage(runId, documentHash);
        if (ownsRun) {
          this.recorder.finishRun(runId, 'error', { documentHash, errorCount: 1, adapterName: 'llm-fallback' });
        }
        return result;
      }

      result.adapterName = observations[0]!.adapter_name;
      result.observationsCreated = observations.length;

      const finalState = await runStages(
        this.recorder,
        runId,
        this.documentStages(),
        {
          documentHash,
          observations,
          result,
          matchedTxIds: [],
        },
        { runId, documentHash, skipLlmFallback: options.skipLlmFallback }
      );

      if (ownsRun) {
        this.recorder.finishRun(runId, finalState.result.errors.length > 0 ? 'error' : 'success', {
          documentHash,
          adapterName: finalState.result.adapterName,
          observationsCreated: finalState.result.observationsCreated,
          transactionsCreated: finalState.result.transactionsCreated,
          transactionsMerged: finalState.result.transactionsMerged,
          errorCount: finalState.result.errors.length,
          flaggedCount: this.reviewCount(documentHash),
        });
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      result.errors.push(errorMsg);
      logger.error('Pipeline processing failed', { documentHash, error: errorMsg });
      if (ownsRun) {
        this.recorder.finishRun(runId, 'error', { documentHash, errorCount: 1, adapterName: result.adapterName });
      }
    }

    return result;
  }

  private reviewCount(documentHash: string): number {
    const flagged = this.db.prepare(
      `SELECT COUNT(*) as count FROM review_queue
       WHERE household_id = ?
         AND (document_hash = ? OR observation_id IN (SELECT id FROM observations WHERE document_hash = ? AND household_id = ?))`
    ).get(hh(), documentHash, documentHash, hh()) as { count: number };
    return flagged.count;
  }

  private reviewTransactionIds(documentHash: string): string[] {
    const rows = this.db.prepare(`
      SELECT DISTINCT COALESCE(
        CASE WHEN json_valid(rq.detail) THEN json_extract(rq.detail, '$.transactionId') END,
        CASE WHEN rq.id LIKE 'cat-%' THEN substr(rq.id, 5) END
      ) as transaction_id
      FROM review_queue rq
      WHERE rq.household_id = ?
        AND rq.resolved = 0
        AND (rq.document_hash = ? OR rq.observation_id IN (
          SELECT id FROM observations WHERE document_hash = ? AND household_id = ?
        ))
    `).all(hh(), documentHash, documentHash, hh()) as Array<{ transaction_id: string | null }>;
    return rows.map((row) => row.transaction_id).filter((id): id is string => Boolean(id));
  }

  private documentStages(): Stage<DocumentState, DocumentState>[] {
    return [
      defineStage(stageMeta('resolve-account'), async (state) => {
        let resolved = 0;
        let flagged = 0;
        for (const obs of state.observations) {
          const accountId = await this.resolveAccount(obs.account_hint, state.documentHash);
          if (accountId) resolved += 1;
          else if (isReceiptAdapter(obs.adapter_name)) continue;
          else flagged += 1;
        }
        return stageResult(state, {
          inputCount: state.observations.length,
          outputCount: resolved,
          flaggedCount: flagged,
          errorCount: flagged,
          adapterName: state.result.adapterName,
        });
      }),
      defineStage(stageMeta('match'), async (state) => {
        let created = 0;
        let merged = 0;
        let unmatched = 0;
        for (const obs of state.observations) {
          const accountId = await this.resolveAccount(obs.account_hint, state.documentHash);

          if (!accountId && isReceiptAdapter(obs.adapter_name)) {
            // A shop's receipt rarely names the card, and can be for someone else's. It stays as evidence.
            continue;
          }

          if (!accountId) {
            state.result.errors.push(`Unmatched account hint: ${obs.account_hint}`);
            this.addToReviewQueue(obs.id, 'unmatched_account', obs.account_hint, state.documentHash);
            unmatched += 1;
            continue;
          }

          const txResult = await this.matchOrCreateTransaction(obs, accountId, obs.adapter_name);

          if (txResult.created) {
            state.result.transactionsCreated++;
            created += 1;
          }
          if (txResult.merged) {
            state.result.transactionsMerged++;
            merged += 1;
          }
          if (txResult.transactionId) {
            state.matchedTxIds.push(txResult.transactionId);
          }
        }
        // New card/bank lines may be the charge for a marketplace order that arrived earlier.
        // Deterministic and write-limited to orders.matched_transaction_id; runs before categorize
        // so the item titles are available as categoriser context.
        if (created + merged > 0) {
          this.orderMatch.matchHousehold();
          if (this.shopChargeListener) {
            for (const event of this.orderMatch.unexplainedShopCharges(state.matchedTxIds)) {
              try {
                this.shopChargeListener(event);
              } catch {
                // Order sync is best-effort; it must never fail ingestion.
              }
            }
          }
        }
        return stageResult(state, {
          inputCount: state.observations.length,
          outputCount: created + merged,
          flaggedCount: unmatched,
          errorCount: unmatched,
          adapterName: state.result.adapterName,
        });
      }),
      defineStage(stageMeta('reconcile'), async (state) => {
        for (const accountId of this.accountsOf(state.observations, state.documentHash)) this.settlement.settle(accountId);
        const exists = this.db.prepare('SELECT 1 FROM transactions WHERE id = ?');
        state.matchedTxIds = state.matchedTxIds.filter((id) => exists.get(id) !== undefined);
        const flagged = await this.updateStatementPeriods(state.documentHash);
        const periods = this.db.prepare(
          'SELECT COUNT(*) as count FROM statement_periods WHERE document_hash = ?'
        ).get(state.documentHash) as { count: number };
        return stageResult(state, { inputCount: periods.count, outputCount: periods.count, flaggedCount: flagged });
      }),
      defineStage(stageMeta('detect-transfers'), async (state) => {
        const flagged = await this.detectTransfers(state.documentHash);
        return stageResult(state, { inputCount: state.observations.length, flaggedCount: flagged });
      }),
      defineStage(stageMeta('enrich-merchant'), async (state) => {
        const ids = [...new Set([...state.matchedTxIds, ...this.reviewTransactionIds(state.documentHash)])];
        let output = 0;
        for (const transactionId of ids) {
          const tx = this.db.prepare(
            'SELECT merchant_text, category FROM transactions WHERE id = ? AND household_id = ?'
          ).get(transactionId, hh()) as { merchant_text: string; category: string | null } | undefined;
          if (!tx || tx.category) continue;
          if (!parsePayeeAndUen(tx.merchant_text).opaque) continue;
          if (hasMemoryOrRuleMatch(this.db, tx.merchant_text)) continue;
          const row = await this.enrichment.enrichMerchantText(tx.merchant_text);
          if (row) output += 1;
        }
        return stageResult(state, {
          inputCount: ids.length,
          outputCount: output,
        });
      }),
      defineStage({ ...stageMeta('triangulate'), enabled: contextFlag('triangulate') }, async (state) => {
        const output = this.triangulate.forTransactions(state.matchedTxIds);
        return stageResult(state, {
          inputCount: state.matchedTxIds.length,
          outputCount: output,
        });
      }),
      defineStage(stageMeta('categorize'), async (state, ctx) => {
        let memoryOut = 0;
        let providerOut = 0;
        let thresholdOut = 0;
        let flagged = 0;
        for (const transactionId of state.matchedTxIds) {
          const outcome = await this.categoriser.categorizeTransaction(transactionId, state.documentHash);
          if (outcome.source === 'memory' && outcome.applied) memoryOut += 1;
          if (outcome.source === 'provider') providerOut += 1;
          if (outcome.applied) thresholdOut += 1;
          if (outcome.review) flagged += 1;
          await this.normalizeMerchant(transactionId);
          state.result.categorized++;
        }
        this.recorder.recordStage(ctx.runId, 'categorize:memory', '1.0.0', {
          inputCount: state.matchedTxIds.length, outputCount: memoryOut, errorCount: 0, flaggedCount: 0, errors: [],
        }, 0);
        this.recorder.recordStage(ctx.runId, 'categorize:rules', '1.0.0', {
          inputCount: state.matchedTxIds.length, outputCount: state.matchedTxIds.length, errorCount: 0, flaggedCount: 0, errors: [],
        }, 0);
        this.recorder.recordStage(ctx.runId, 'categorize:provider', '1.0.0', {
          inputCount: state.matchedTxIds.length, outputCount: providerOut, errorCount: 0, flaggedCount: 0, errors: [],
        }, 0);
        this.recorder.recordStage(ctx.runId, 'categorize:threshold', '1.0.0', {
          inputCount: state.matchedTxIds.length, outputCount: thresholdOut, errorCount: 0, flaggedCount: flagged, errors: [],
        }, 0);
        return stageResult(state, {
          inputCount: state.matchedTxIds.length,
          outputCount: state.matchedTxIds.length,
          flaggedCount: flagged,
        });
      }),
      defineStage(stageMeta('flag-rules'), async (state) => {
        const flagged = this.reviewCount(state.documentHash);
        return stageResult(state, { inputCount: state.observations.length, flaggedCount: flagged });
      }),
      defineStage(stageMeta('review-queue'), async (state) => {
        const flagged = this.reviewCount(state.documentHash);
        return stageResult(state, { outputCount: flagged, flaggedCount: flagged });
      }),
    ];
  }

  private async recordReviewStage(runId: string, documentHash: string) {
    return timedStage(this.recorder, runId, 'review-queue', '1.0.0', async () => {
      const flagged = this.reviewCount(documentHash);
      return stageResult(null, { outputCount: flagged, flaggedCount: flagged });
    });
  }

  private accountsOf(observations: ObservationRow[], documentHash: string): Set<string> {
    const hints = new Set(observations.map((obs) => obs.account_hint));
    return new Set([...hints].map((hint) => this.resolveAccountForHint(hint, documentHash)).filter((id): id is string => id !== null));
  }

  resolveAccountForHint(accountHint: string, documentHash?: string): string | null {
    const accounts = this.db.prepare('SELECT id, name, aliases FROM accounts WHERE household_id = ?').all(hh()) as Array<{
      id: string;
      name: string;
      aliases: string;
    }>;
    let filename: string | undefined;
    if (documentHash) {
      const doc = this.db.prepare('SELECT filename FROM raw_documents WHERE hash = ?').get(documentHash) as
        | { filename: string }
        | undefined;
      filename = doc?.filename;
    }
    return resolveAccountId({
      hint: accountHint,
      accounts,
      filename,
      mappings: this.accountMappings,
    });
  }

  private async resolveAccount(accountHint: string, documentHash?: string): Promise<string | null> {
    return this.resolveAccountForHint(accountHint, documentHash);
  }

  private async matchOrCreateTransaction(
    obs: { id: string; account_hint: string; timestamp: number; amount_cents: number; merchant_text: string; kind: string; currency: string; fx_currency: string | null; adapter_name: string; is_statement?: number },
    accountId: string,
    adapterName: string
  ): Promise<{ transactionId: string | null; created: boolean; merged: boolean }> {
    const isStatement = obs.is_statement === 1;
    if (!isStatement && isTransitHold(obs.merchant_text, obs.amount_cents)) {
      return { transactionId: null, created: false, merged: false };
    }
    const isAlertAdapter = !isStatement && (adapterName.startsWith('email-') || adapterName.includes('alert'));
    
    if (isAlertAdapter) {
      const recentObservations = this.db.prepare(`
        SELECT id, timestamp, currency, fx_amount_cents, fx_currency, reference, kind FROM observations
        WHERE household_id = ?
          AND account_hint = ?
          AND amount_cents = ?
          AND merchant_text = ?
          AND timestamp = ?
          AND currency = ?
          AND id != ?
      `).all(
        hh(),
        obs.account_hint,
        obs.amount_cents,
        obs.merchant_text,
        obs.timestamp,
        obs.currency,
        obs.id
      ) as Array<{ id: string; timestamp: number; currency: string; fx_amount_cents: number | null; fx_currency: string | null; reference: string | null; kind: string }>;

      const identicalDuplicate = recentObservations.find(recent => {
        return recent.timestamp === obs.timestamp &&
               recent.currency === obs.currency &&
               recent.kind === obs.kind;
      });

      if (identicalDuplicate) {
        return { transactionId: null, created: false, merged: false };
      }
    }

    let windowStart: number;
    let windowEnd: number;
    
    if (isStatement) {
      windowStart = obs.timestamp - 3 * 24 * 60 * 60 * 1000;
      windowEnd = obs.timestamp + 1 * 24 * 60 * 60 * 1000;
    } else {
      windowStart = obs.timestamp - 1 * 24 * 60 * 60 * 1000;
      windowEnd = obs.timestamp + 3 * 24 * 60 * 60 * 1000;
    }
    
    const isForeignCurrency = obs.fx_currency !== null || obs.currency !== 'SGD';
    const amountTolerance = isForeignCurrency ? Math.abs(obs.amount_cents) * 0.03 : 1;
    
    const sameSign = obs.amount_cents < 0 ? 'amount_cents < 0' : 'amount_cents > 0';

    const candidates = this.db
      .prepare(`
        SELECT id, timestamp, amount_cents, merchant_text, observation_ids, state FROM transactions
        WHERE household_id = ?
          AND account_id = ?
          AND timestamp BETWEEN ? AND ?
          AND ABS(amount_cents - ?) <= ?
          AND ${sameSign}
        ORDER BY ABS(timestamp - ?) ASC
      `)
      .all(
        hh(),
        accountId,
        windowStart,
        windowEnd,
        obs.amount_cents,
        amountTolerance,
        obs.timestamp
      ) as Array<{ id: string; timestamp: number; amount_cents: number; merchant_text: string; observation_ids: string; state: string }>;

    const isReceipt = isReceiptAdapter(adapterName);
    const merchantPrefix = obs.merchant_text.substring(0, 20);
    const filteredCandidates = isReceipt ? this.receiptCandidates(obs, candidates).slice(0, 1) : candidates.filter(candidate => {
      const existingObsIds = JSON.parse(candidate.observation_ids) as string[];
      let otherChannelAlerts = 0;
      for (const existingObsId of existingObsIds) {
        const existingObs = this.db.prepare('SELECT adapter_name, is_statement FROM observations WHERE id = ?').get(existingObsId) as { adapter_name: string; is_statement: number } | undefined;
        if (existingObs) {
          const existingIsStatement = existingObs.is_statement === 1;
          const existingIsAlert = !existingIsStatement && (
            existingObs.adapter_name.startsWith('email-') || existingObs.adapter_name.includes('alert')
          );

          if (isStatement && existingIsStatement) {
            return false;
          }
          if (isAlertAdapter && existingIsAlert) {
            // Two alerts on one channel are two charges. An email alert and an SMS alert can be one.
            if (alertChannel(existingObs.adapter_name) === alertChannel(adapterName)) return false;
            otherChannelAlerts += 1;
          }
        }
      }
      if (otherChannelAlerts > 0) {
        // Same account, amount and sign, minutes apart, reported on the other channel: the same
        // charge. The two channels word the merchant differently, so the text is not compared.
        return Math.abs(candidate.timestamp - obs.timestamp) <= CROSS_CHANNEL_ALERT_WINDOW_MS;
      }
      return candidate.merchant_text.includes(merchantPrefix) || merchantsCompatible(obs.merchant_text, candidate.merchant_text);
    });

    // A statement line always counts, or its statement cannot add up. Any of the matching alerts will do.
    if (filteredCandidates.length > 1 && !isStatement) {
      this.db.prepare(`
        INSERT INTO review_queue (id, household_id, observation_id, document_hash, reason, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        crypto.randomBytes(8).toString('hex'),
        hh(),
        obs.id,
        null,
        'ambiguous_match',
        JSON.stringify({
          candidateCount: filteredCandidates.length,
          candidates: filteredCandidates.map(c => ({
            transactionId: c.id,
            timestamp: c.timestamp,
            amountCents: c.amount_cents,
            merchantText: c.merchant_text,
            daysDiff: Math.abs(c.timestamp - obs.timestamp) / (24 * 60 * 60 * 1000),
            amountDiffCents: Math.abs(c.amount_cents - obs.amount_cents),
          })),
          observationId: obs.id,
          observationTimestamp: obs.timestamp,
          observationAmount: obs.amount_cents,
        }),
        Date.now()
      );

      logger.info('Ambiguous match detected, sent to review queue', {
        observationId: obs.id,
        candidateCount: filteredCandidates.length,
      });

      return { transactionId: null, created: false, merged: false };
    }

    const existingTx = filteredCandidates[0];

    if (existingTx) {
      const observationIds = JSON.parse(existingTx.observation_ids) as string[];
      if (!observationIds.includes(obs.id)) {
        observationIds.push(obs.id);
        
        const wasFromAlert = existingTx.state === 'pending';
        const newState = (isStatement && wasFromAlert) ? 'posted' : existingTx.state;
        
        // Guard: state transitions require non-LLM source
        assertNotLLMSourced({ adapterName }, 'transaction merge and state update');
        
        this.db
          .prepare(`
            UPDATE transactions 
            SET observation_ids = ?,
                state = ?,
                amount_cents = ?,
                updated_at = ?
            WHERE id = ? AND household_id = ?
          `)
          // The billed amount wins over the alert's, which can differ by a rounding or exchange rate.
          .run(JSON.stringify(observationIds), newState, isStatement ? obs.amount_cents : existingTx.amount_cents, Date.now(), existingTx.id, hh());

        return { transactionId: existingTx.id, created: false, merged: true };
      }
      return { transactionId: existingTx.id, created: false, merged: false };
    }

    if (isReceipt) {
      // No bank line for this charge (yet): the receipt waits, and the alert or statement picks it up.
      return { transactionId: null, created: false, merged: false };
    }

    // Guard: transaction creation requires non-LLM source
    assertNotLLMSourced({ adapterName }, 'transaction INSERT');
    
    const txId = crypto.randomBytes(8).toString('hex');
    const now = Date.now();
    const state = isStatement ? 'posted' : 'pending';

    this.db
      .prepare(`
        INSERT INTO transactions (
          id, household_id, account_id, amount_cents, currency, timestamp,
          merchant_text, state, observation_ids, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        txId,
        hh(),
        accountId,
        obs.amount_cents,
        obs.currency || 'SGD',
        obs.timestamp,
        obs.merchant_text,
        state,
        JSON.stringify([obs.id, ...this.waitingReceipts(obs, accountId)]),
        now,
        now
      );

    return { transactionId: txId, created: true, merged: false };
  }

  /** Bank lines a receipt can corroborate: same amount, minutes apart, not already holding this sender's receipt. */
  private receiptCandidates<T extends { timestamp: number; amount_cents: number; observation_ids: string; merchant_text: string }>(
    obs: { timestamp: number; amount_cents: number; adapter_name: string; merchant_text: string },
    candidates: T[],
  ): T[] {
    return candidates.filter((candidate) => {
      if (candidate.amount_cents !== obs.amount_cents) return false;
      if (!receiptFits(Math.abs(candidate.timestamp - obs.timestamp), obs.merchant_text, candidate.merchant_text)) return false;
      const ids = JSON.parse(candidate.observation_ids) as string[];
      if (ids.length === 0) return false;
      const placeholders = ids.map(() => '?').join(',');
      const sameSender = this.db.prepare(
        `SELECT COUNT(*) AS n FROM observations WHERE id IN (${placeholders}) AND adapter_name = ?`,
      ).get(...ids, obs.adapter_name) as { n: number };
      return sameSender.n === 0;
    });
  }

  /** Receipts that arrived before the bank's line for the same charge: the nearest one per sender. */
  private waitingReceipts(
    obs: { id: string; timestamp: number; amount_cents: number; merchant_text: string },
    accountId: string,
  ): string[] {
    const rows = this.db.prepare(`
      SELECT o.id, o.adapter_name, o.account_hint, o.merchant_text, o.timestamp FROM observations o
      WHERE o.household_id = ? AND o.adapter_name LIKE 'sender:%' AND o.amount_cents = ?
        AND ABS(o.timestamp - ?) <= ? AND o.id != ?
        AND NOT EXISTS (
          SELECT 1 FROM transactions t WHERE t.household_id = o.household_id AND t.observation_ids LIKE '%"' || o.id || '"%'
        )
      ORDER BY ABS(o.timestamp - ?) ASC
    `).all(hh(), obs.amount_cents, obs.timestamp, RECEIPT_MERCHANT_WINDOW_MS, obs.id, obs.timestamp) as Array<{
      id: string; adapter_name: string; account_hint: string; merchant_text: string; timestamp: number;
    }>;
    const picked = new Map<string, string>();
    for (const row of rows) {
      if (picked.has(row.adapter_name)) continue;
      if (!receiptFits(Math.abs(row.timestamp - obs.timestamp), row.merchant_text, obs.merchant_text)) continue;
      if (this.resolveAccountForHint(row.account_hint) !== accountId) continue;
      picked.set(row.adapter_name, row.id);
    }
    return [...picked.values()];
  }

  private addToReviewQueue(observationId: string, reason: string, detail: string, documentHash?: string): void {
    try {
      const asked = this.db.prepare('SELECT 1 FROM review_queue WHERE observation_id = ? AND reason = ? AND resolved = 0').get(observationId, reason);
      if (asked) return;
      const id = crypto.randomBytes(8).toString('hex');
      this.db
        .prepare(`
          INSERT OR IGNORE INTO review_queue (id, household_id, observation_id, document_hash, reason, detail, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(id, hh(), observationId, documentHash ?? null, reason, detail, Date.now());
    } catch (error) {
      logger.warn('Failed to add to review queue', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async updateStatementPeriods(documentHash: string): Promise<number> {
    return this.reconciliationService.reconcileDocument(documentHash, 'adapter');
  }

  private async normalizeMerchant(transactionId: string): Promise<void> {
    const tx = this.db
      .prepare('SELECT merchant_text, normalized_merchant FROM transactions WHERE id = ?')
      .get(transactionId) as { merchant_text: string; normalized_merchant: string | null } | undefined;

    if (!tx || tx.normalized_merchant) {
      return;
    }

    try {
      const normalized = await this.merchantNormalizationService.normalizeMerchant(tx.merchant_text);
      
      if (normalized && normalized !== tx.merchant_text) {
        const normalizationRecord = this.db.prepare(
          'SELECT source FROM merchant_normalizations WHERE household_id = ? AND raw_merchant = ?'
        ).get(hh(), tx.merchant_text) as { source: string } | undefined;
        
        const source = normalizationRecord?.source === 'user' ? 'user' : 'llm';
        assertNotLLMSourced({ source, adapterName: 'merchant-normalization' }, 'normalized_merchant UPDATE');
        
        this.db
          .prepare('UPDATE transactions SET normalized_merchant = ?, updated_at = ? WHERE id = ?')
          .run(normalized, Date.now(), transactionId);
      }
    } catch (error) {
      // Item C: Log errors with full context instead of swallowing
      logger.error('Merchant normalization failed for transaction', {
        transactionId,
        merchantText: tx.merchant_text,
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
    }
  }

  private async detectTransfers(_documentHash: string): Promise<number> {
    const result = this.transferService.detectAndLinkTransfers('rule');
    return result.reviewFlagged;
  }

  private async tryLLMFallbackParser(documentHash: string): Promise<void> {
    if (!this.llmProvider) {
      return;
    }

    const doc = this.db
      .prepare('SELECT * FROM raw_documents WHERE hash = ?')
      .get(documentHash) as { hash: string; filename: string } | undefined;

    if (!doc) {
      return;
    }

    logger.info('Attempting LLM fallback parser', { documentHash, filename: doc.filename });

    try {
      const content = await this.documentStore.retrieve(documentHash);
      if (!content) {
        logger.error('Document content not found for fallback parsing', { documentHash });
        return;
      }

      const observations = await this.llmFallbackParser.parseUnknownDocument(documentHash, content);

      logger.info('LLM fallback parser completed', {
        documentHash,
        observationCount: observations.length,
      });
    } catch (error) {
      logger.error('LLM fallback parser failed', {
        documentHash,
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
    }
  }
}

export function preventLLMBalanceWrites(): never {
  throw new Error('CODE-LEVEL GUARD: LLM output cannot write account balances');
}

export function preventLLMAmountWrites(): never {
  throw new Error('CODE-LEVEL GUARD: LLM output cannot modify posted transaction amounts');
}

export function preventLLMReconciliationWrites(): never {
  throw new Error('CODE-LEVEL GUARD: LLM output cannot modify reconciliation status');
}
