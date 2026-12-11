import { executeCodex, type CodexConfig } from '../../lib/llm-provider-codex.js';
import { DEFAULT_CODEX_BIN, DEFAULT_CODEX_MODEL, parseCodexExtraConfig } from '../../lib/codex-defaults.js';
import type { MailText } from './mail-text.js';
import { applySpec, compareToExpectation, singaporeDate, validateSpec, type SampleExpectation, type SenderParserSpec } from './spec.js';

/** The two LLM calls drafting needs. Codex in production; a fake in tests. */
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
  return `--- sample ${index + 1} ---\nSubject: ${mail.subject}\nDate header: ${date}\nBody: ${mail.body.slice(0, BODY_FOR_PROMPT)}`;
}

const READ_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['is_transaction', 'amount', 'currency', 'date', 'merchant', 'last4', 'direction'],
  properties: {
    is_transaction: { type: 'boolean' },
    amount: { type: ['number', 'null'] },
    currency: { type: ['string', 'null'] },
    date: { type: ['string', 'null'] },
    merchant: { type: ['string', 'null'] },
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
  "date": {"pattern": regex, "group": n} capturing the payment date and time as written (e.g. "11 Dec 2026 4:52 PM", "Dec 11, 2026", "11/12/2026"), or "mail-date" to use the mail's Date header,
  "last4": optional {"pattern": regex, "group": n} capturing ONLY the last four digits of the card when the mail shows them; omit when it does not,
  "direction": "debit" (money out) or "credit" (money in, refunds),
  "kind": one of purchase, refund, fee, interest, transfer, giro, withdrawal, deposit
}
"group" defaults to 1. Keep regexes short and anchored on stable labels ("Total", "Amount paid"), not on values that change between mails. No nested quantifiers like (a+)+.`;

export class CodexDraftModel implements DraftModel {
  readonly name: string;

  constructor(private config: CodexConfig, private draftEffort = 'medium') {
    this.name = `codex:${config.codexModel || DEFAULT_CODEX_MODEL}`;
  }

  static fromEnv(): CodexDraftModel {
    return new CodexDraftModel({
      codexBin: process.env.CODEX_BIN || DEFAULT_CODEX_BIN,
      codexHome: process.env.CODEX_HOME,
      codexModel: process.env.CODEX_MODEL || DEFAULT_CODEX_MODEL,
      codexReasoningEffort: process.env.CODEX_REASONING_EFFORT || 'low',
      extraConfig: parseCodexExtraConfig(),
      timeout: parseInt(process.env.SENDER_PARSER_TIMEOUT || '240000', 10),
    }, process.env.SENDER_PARSER_DRAFT_EFFORT || 'medium');
  }

  async read(mail: MailText): Promise<Omit<SampleExpectation, 'documentHash'>> {
    const prompt = `Read this email and say whether it confirms that money actually moved (a payment charged, a top-up, a refund paid out, a transfer made).
An order shipped or delivered notice, a sign-in alert, marketing, or a request still pending is not a transaction.
If it is a transaction give: amount (the total actually paid or refunded, as a number), currency (ISO 4217 code), date (YYYY-MM-DD, Singapore time, of the payment), merchant (who was paid, or who refunded), last4 (only the last four digits of the card if the email shows them, else null), direction (debit for money out, credit for money in).
If it is not a transaction set every other field to null.

${mailForPrompt(mail, 0)}`;
    const out = await executeCodex<{
      is_transaction: boolean; amount: number | null; currency: string | null; date: string | null;
      merchant: string | null; last4: string | null; direction: 'debit' | 'credit' | null;
    }>(this.config, prompt, READ_SCHEMA);
    const amountCents = out.amount == null ? null : Math.round(Math.abs(out.amount) * 100);
    const last4 = out.last4?.replace(/\D/g, '').slice(-4) || null;
    return {
      isTransaction: Boolean(out.is_transaction),
      amountCents: amountCents && amountCents > 0 ? amountCents : null,
      currency: out.currency?.toUpperCase() || null,
      date: out.date && /^\d{4}-\d{2}-\d{2}$/.test(out.date) ? out.date : null,
      merchant: out.merchant || null,
      last4: last4 && last4.length === 4 ? last4 : null,
      direction: out.direction,
    };
  }

  async draft(sender: string, samples: MailText[], feedback: string | null): Promise<unknown> {
    const prompt = `Write a parser for transactional emails from the sender "${sender}".

${SPEC_FORMAT}

Every sample below must be matched by some template. Use one template per kind of mail.
${feedback ? `\nYour previous draft was wrong. Fix these:\n${feedback}\n` : ''}
${samples.slice(0, SAMPLES_IN_PROMPT).map(mailForPrompt).join('\n\n')}

Return {"spec": "<the parser JSON as a string>"}.`;
    const out = await executeCodex<{ spec: string }>(
      { ...this.config, codexReasoningEffort: this.draftEffort },
      prompt,
      DRAFT_SCHEMA,
    );
    return JSON.parse(out.spec);
  }
}

function describeExpectation(e: Omit<SampleExpectation, 'documentHash'>): string {
  if (!e.isTransaction) return 'not a transaction';
  const amount = e.amountCents == null ? '?' : (e.amountCents / 100).toFixed(2);
  return `transaction: amount ${amount} ${e.currency ?? '?'}, date ${e.date ?? '?'}, merchant ${e.merchant ?? '?'}, last4 ${e.last4 ?? 'none'}, ${e.direction ?? '?'}`;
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
        ? `amount ${(Math.abs(result.observation.amountCents) / 100).toFixed(2)} ${result.observation.currency}, date ${singaporeDate(result.observation.timestamp)}, merchant ${result.observation.merchantText}, account ${result.observation.accountHint}`
        : result.status;
      notes.push(`- sample ${index + 1} (subject "${sample.mail.subject.slice(0, 80)}"): expected ${describeExpectation(expected)}; your parser gave ${got}; wrong: ${mismatches.join(', ')}`);
    });
    if (!best.spec || failures.length < best.failures.length) best = { spec: candidate, failures };
    if (failures.length === 0) break;
    feedback = notes.join('\n') || failures.join('\n');
  }
  return { sender, spec: best.spec, expectations, attempts, failures: best.failures };
}
