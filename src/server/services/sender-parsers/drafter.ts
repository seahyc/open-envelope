import { execFile } from 'child_process';
import { executeCodex, type CodexConfig } from '../../lib/llm-provider-codex.js';
import { DEFAULT_CODEX_BIN, DEFAULT_CODEX_MODEL, parseCodexExtraConfig } from '../../lib/codex-defaults.js';
import type { MailText } from './mail-text.js';
import { applySpec, compareToExpectation, singaporeDate, validateSpec, type SampleExpectation, type SenderParserSpec } from './spec.js';

/** The two LLM calls drafting needs: Codex or the claude CLI (draftModelFromEnv); a fake in tests. */
export interface DraftModel {
  readonly name: string;
  /** Read one mail on its own, without any parser in view. */
  read(mail: MailText): Promise<Omit<SampleExpectation, 'documentHash'>>;
  /** Draft a spec for a sender from its sample mails; feedback lists what the last draft got wrong. */
  draft(sender: string, samples: MailText[], feedback: string | null): Promise<unknown>;
}

export interface DraftSample {
  documentHash: string;
  mail: MailText;
}

export interface DraftResult {
  sender: string;
  spec: SenderParserSpec | null;
  expectations: SampleExpectation[];
  attempts: number;
  /** Sample failures of the last attempt, field names only. */
  failures: string[];
}

const BODY_FOR_PROMPT = 3500;
const SAMPLES_IN_PROMPT = 8;

function mailForPrompt(mail: MailText, index: number): string {
  const date = mail.date != null ? new Date(mail.date).toISOString() : 'unknown';
  const fromName = mail.from.replace(/<[^>]*>/, '').replace(/"/g, '').trim() || mail.from;
  return `--- sample ${index + 1} ---\nFrom: ${fromName}\nSubject: ${mail.subject}\nDate header: ${date}\nBody: ${mail.body.slice(0, BODY_FOR_PROMPT)}`;
}

const READ_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['is_transaction', 'amount', 'currency', 'date', 'merchant', 'note', 'last4', 'direction'],
  properties: {
    is_transaction: { type: 'boolean' },
    amount: { type: ['number', 'null'] },
    currency: { type: ['string', 'null'] },
    date: { type: ['string', 'null'] },
    merchant: { type: ['string', 'null'] },
    note: { type: ['string', 'null'] },
    last4: { type: ['string', 'null'] },
    direction: { type: ['string', 'null'], enum: ['debit', 'credit', null] },
  },
};

const DRAFT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['spec'],
  properties: { spec: { type: 'string' } },
};

/**
 * Whose name is the merchant. Read and draft share it, so a parser is checked against the same rule it was written to.
 */
export const MERCHANT_RULE = `Merchant: the business that was paid or that refunded. When the email names no other business, the sender's brand name.
- A marketplace or platform order (a shop selling through Lazada, Shopee, Amazon and the like): the merchant is the marketplace brand, not the seller; give the seller as the note.
- A bank transfer or PayNow payment: the merchant is the payee or recipient the email names.
- A card transaction alert from a bank: the merchant is the one the card was charged by, not the bank.
Note: a secondary name the email gives besides the merchant (the marketplace seller), else null.`;

export const SPEC_FORMAT = `A sender parser is JSON: {"sender": string, "templates": [Template, ...]}.
Each mail is matched to the FIRST template whose "subject" regex matches its Subject (and whose optional "body" regex matches the body).
Regexes are JavaScript regex source, applied case-insensitively. The body is one line: decoded text, HTML removed, all whitespace collapsed to single spaces.
Template:
{
  "id": short slug,
  "subject": regex,
  "body": optional regex,
  "transaction": true if this kind of mail confirms money actually moved (a charge, payment, top-up, refund paid out, transfer); false for order shipped/delivered, sign-in, marketing, pending requests,
  // only when transaction is true:
  "amount": {"pattern": regex, "group": n, "decimal": "." or ","}   // captures the total actually paid or refunded, e.g. "1,234.50"
  "currency": "SGD" (fixed ISO code) or {"pattern": regex, "group": n} capturing a code or symbol (S$, RM, US$, Rp),
  "merchant": "Fixed Name" or {"pattern": regex, "group": n},
  "note": optional {"pattern": regex, "group": n} capturing the secondary name (the marketplace seller) when the mail gives one; omit otherwise,
  "date": {"pattern": regex, "group": n} capturing the payment date and time as written (e.g. "11 Dec 2026 4:52 PM", "Dec 11, 2026", "11/12/2026"), or "mail-date" to use the mail's Date header,
  "last4": optional {"pattern": regex, "group": n} capturing ONLY the last four digits of the card when the mail shows them; omit when it does not,
  "direction": "debit" (money out) or "credit" (money in, refunds),
  "kind": one of purchase, refund, fee, interest, transfer, giro, withdrawal, deposit
}
"group" defaults to 1. Keep regexes short and anchored on stable labels ("Total", "Amount paid"), not on values that change between mails. No nested quantifiers like (a+)+.`;

type Ask = <T>(prompt: string, schema: Record<string, unknown>, purpose: 'read' | 'draft') => Promise<T>;

interface ReadOutput {
  is_transaction: boolean; amount: number | null; currency: string | null; date: string | null;
  merchant: string | null; note?: string | null; last4: string | null; direction: 'debit' | 'credit' | null;
}

/** The read and draft prompts, over any model that answers a prompt with JSON matching a schema. */
export class PromptDraftModel implements DraftModel {
  constructor(readonly name: string, private ask: Ask) {}

  async read(mail: MailText): Promise<Omit<SampleExpectation, 'documentHash'>> {
    const prompt = `Read this email and say whether it confirms that money actually moved (a payment charged, a top-up, a refund paid out, a transfer made).
An order shipped or delivered notice, a sign-in alert, marketing, or a request still pending is not a transaction.
If it is a transaction give: amount (the total actually paid or refunded, as a number), currency (ISO 4217 code), date (YYYY-MM-DD, Singapore time, of the payment), merchant and note (rules below), last4 (only the last four digits of the card if the email shows them, else null), direction (debit for money out, credit for money in).
If it is not a transaction set every other field to null.

${MERCHANT_RULE}

${mailForPrompt(mail, 0)}`;
    const out = await this.ask<ReadOutput>(prompt, READ_SCHEMA, 'read');
    const amountCents = out.amount == null ? null : Math.round(Math.abs(out.amount) * 100);
    const last4 = out.last4?.replace(/\D/g, '').slice(-4) || null;
    return {
      isTransaction: Boolean(out.is_transaction),
      amountCents: amountCents && amountCents > 0 ? amountCents : null,
      currency: out.currency?.toUpperCase() || null,
      date: out.date && /^\d{4}-\d{2}-\d{2}$/.test(out.date) ? out.date : null,
      merchant: out.merchant || null,
      note: out.note?.trim() || null,
      last4: last4 && last4.length === 4 ? last4 : null,
      direction: out.direction === 'debit' || out.direction === 'credit' ? out.direction : null,
    };
  }

  async draft(sender: string, samples: MailText[], feedback: string | null): Promise<unknown> {
    const prompt = `Write a parser for transactional emails from the sender "${sender}".

${SPEC_FORMAT}

${MERCHANT_RULE}

Every sample below must be matched by some template. Use one template per kind of mail.
When a kind of mail names a seller or shop besides the merchant, capture it with "note".
${feedback ? `\nYour previous draft was wrong. Fix these:\n${feedback}\n` : ''}
${samples.slice(0, SAMPLES_IN_PROMPT).map(mailForPrompt).join('\n\n')}

Return {"spec": "<the parser JSON as a string>"}.`;
    const out = await this.ask<{ spec: string }>(prompt, DRAFT_SCHEMA, 'draft');
    return JSON.parse(out.spec);
  }
}

/** Codex, signed in with the app's own CODEX_HOME. */
export function codexDraftModel(config: CodexConfig, draftEffort = 'medium'): PromptDraftModel {
  return new PromptDraftModel(`codex:${config.codexModel || DEFAULT_CODEX_MODEL}`, (prompt, schema, purpose) =>
    executeCodex(purpose === 'draft' ? { ...config, codexReasoningEffort: draftEffort } : config, prompt, schema));
}

/**
 * Claude Code in print mode with no tools and no MCP servers: one prompt in, structured JSON out.
 * Uses whatever sign-in the claude CLI has on this machine.
 */
export function claudeCliDraftModel(options: {
  bin?: string; readModel?: string; draftModel?: string; timeout?: number;
} = {}): PromptDraftModel {
  const bin = options.bin || 'claude';
  const readModel = options.readModel || 'claude-haiku-5-5';
  const draftModel = options.draftModel || 'claude-sonnet-5-5';
  const timeout = options.timeout ?? 240_000;
  return new PromptDraftModel(`claude:${draftModel}`, (prompt, schema, purpose) => new Promise((resolve, reject) => {
    const child = execFile(bin, [
      '-p', '--output-format', 'json', '--no-session-persistence', '--strict-mcp-config', '--tools', '',
      '--model', purpose === 'draft' ? draftModel : readModel, '--json-schema', JSON.stringify(schema),
    ], { timeout, maxBuffer: 10 * 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(new Error('CLAUDE_EXEC_FAILED'));
      try {
        const out = JSON.parse(stdout) as { is_error?: boolean; structured_output?: unknown };
        if (out.is_error || out.structured_output == null) return reject(new Error('CLAUDE_NO_OUTPUT'));
        resolve(out.structured_output as never);
      } catch {
        reject(new Error('CLAUDE_PARSE_FAILED'));
      }
    });
    child.stdin?.end(prompt);
  }));
}

/** SENDER_PARSER_MODEL=codex (default, the app's Codex sign-in) or claude (the claude CLI). */
export function draftModelFromEnv(): PromptDraftModel {
  const timeout = parseInt(process.env.SENDER_PARSER_TIMEOUT || '240000', 10);
  if ((process.env.SENDER_PARSER_MODEL || 'codex') === 'claude') {
    return claudeCliDraftModel({
      bin: process.env.CLAUDE_BIN,
      readModel: process.env.SENDER_PARSER_READ_MODEL,
      draftModel: process.env.SENDER_PARSER_DRAFT_MODEL,
      timeout,
    });
  }
  return codexDraftModel({
    codexBin: process.env.CODEX_BIN || DEFAULT_CODEX_BIN,
    codexHome: process.env.CODEX_HOME,
    codexModel: process.env.CODEX_MODEL || DEFAULT_CODEX_MODEL,
    codexReasoningEffort: process.env.CODEX_REASONING_EFFORT || 'low',
    extraConfig: parseCodexExtraConfig(),
    timeout,
  }, process.env.SENDER_PARSER_DRAFT_EFFORT || 'medium');
}

function describeExpectation(e: Omit<SampleExpectation, 'documentHash'>): string {
  if (!e.isTransaction) return 'not a transaction';
  const amount = e.amountCents == null ? '?' : (e.amountCents / 100).toFixed(2);
  return `transaction: amount ${amount} ${e.currency ?? '?'}, date ${e.date ?? '?'}, merchant ${e.merchant ?? '?'}, note ${e.note ?? 'none'}, last4 ${e.last4 ?? 'none'}, ${e.direction ?? '?'}`;
}

/**
 * Draft a parser for one sender: read every sample independently, draft, test the draft against
 * those reads, and redraft with the differences until it reproduces all samples or attempts run out.
 * The result is only a candidate: SenderParserService.verifyAndStore decides activation.
 */
export async function draftSenderParser(
  model: DraftModel,
  sender: string,
  samples: DraftSample[],
  options: { maxAttempts?: number } = {},
): Promise<DraftResult> {
  const expectations: SampleExpectation[] = [];
  for (const sample of samples) {
    try {
      expectations.push({ ...(await model.read(sample.mail)), documentHash: sample.documentHash });
    } catch {
      // A sample without an independent read can never pass, so the draft cannot go active.
    }
  }
  // Senders whose mail never moves money are drafted too: their templates say transaction false,
  // so those mails stop landing in the review queue.
  const byHash = new Map(expectations.map((e) => [e.documentHash, e]));
  const maxAttempts = options.maxAttempts ?? 3;
  let feedback: string | null = null;
  let best: { spec: SenderParserSpec | null; failures: string[] } = { spec: null, failures: ['no draft'] };
  let attempts = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attempts = attempt;
    let candidate: SenderParserSpec;
    try {
      candidate = { ...(await model.draft(sender, samples.map((s) => s.mail), feedback) as SenderParserSpec), sender };
    } catch {
      feedback = 'Return valid JSON in the format described.';
      continue;
    }
    const errors = validateSpec(candidate);
    if (errors.length > 0) {
      feedback = errors.map((e) => `- ${e}`).join('\n');
      if (!best.spec) best = { spec: null, failures: errors };
      continue;
    }
    const failures: string[] = [];
    const notes: string[] = [];
    samples.forEach((sample, index) => {
      const expected = byHash.get(sample.documentHash);
      if (!expected) {
        failures.push(`sample ${index + 1}: no independent read`);
        return;
      }
      const result = applySpec(candidate, sample.mail);
      const mismatches = compareToExpectation(result, expected);
      if (mismatches.length === 0) return;
      failures.push(`sample ${index + 1}: ${mismatches.join(', ')}`);
      const got = result.status === 'parsed'
        ? `amount ${(Math.abs(result.observation.amountCents) / 100).toFixed(2)} ${result.observation.currency}, date ${singaporeDate(result.observation.timestamp)}, merchant ${result.observation.merchantText}, note ${result.observation.reference ?? 'none'}, account ${result.observation.accountHint}`
        : result.status;
      notes.push(`- sample ${index + 1} (subject "${sample.mail.subject.slice(0, 80)}"): expected ${describeExpectation(expected)}; your parser gave ${got}; wrong: ${mismatches.join(', ')}`);
    });
    if (!best.spec || failures.length < best.failures.length) best = { spec: candidate, failures };
    if (failures.length === 0) break;
    feedback = notes.join('\n') || failures.join('\n');
  }
  return { sender, spec: best.spec, expectations, attempts, failures: best.failures };
}
