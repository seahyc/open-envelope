import type { ParsedObservation } from '../../adapters/adapter.js';
import type { ObservationKind } from '../../../shared/types.js';
import { parseSingaporeDateTime, singaporeWallTimeToUtcMs } from '../../adapters/singapore/bank-alert-extract.js';
import type { MailText } from './mail-text.js';

/**
 * A sender parser is data, not code: per mail template, a subject regex and one regex per field.
 * An LLM drafts it; OE only activates it once it reproduces every queued sample from that sender.
 */
export interface FieldRule {
  /** JavaScript regex source, matched case-insensitively against the single-line body. */
  pattern: string;
  /** Capture group holding the value. Default 1. */
  group?: number;
}

export interface AmountRule extends FieldRule {
  /** Decimal separator of the captured number: "." (1,234.50) or "," (1.234,50). Default ".". */
  decimal?: '.' | ',';
}

export interface TemplateSpec {
  id: string;
  /** Regex the subject must match for this template to apply. */
  subject: string;
  /** Optional regex the body must also match. */
  body?: string;
  /** false: this kind of mail never confirms money moving (shipping notice, sign-in alert). */
  transaction: boolean;
  amount?: AmountRule;
  /** ISO 4217 code, or a rule capturing a code or symbol (S$, RM, US$...). */
  currency?: string | FieldRule;
  /** Fixed merchant name, or a rule capturing it. */
  merchant?: string | FieldRule;
  /** Optional secondary name (a marketplace seller), kept as the observation's reference, never the merchant. */
  note?: FieldRule;
  /** Rule capturing the transaction date (and time), or "mail-date" to use the Date header. */
  date?: FieldRule | 'mail-date';
  /** Rule capturing the card's last four digits, when the mail shows them. */
  last4?: FieldRule;
  direction?: 'debit' | 'credit';
  kind?: ObservationKind;
}

export interface SenderParserSpec {
  sender: string;
  templates: TemplateSpec[];
}

export type SpecResult =
  | { status: 'no_template' }
  | { status: 'not_transaction'; templateId: string }
  | { status: 'failed'; templateId: string; missing: string[] }
  | { status: 'parsed'; templateId: string; observation: ParsedObservation };

/** What an independent read of one sample mail says is in it. */
export interface SampleExpectation {
  documentHash: string;
  isTransaction: boolean;
  amountCents: number | null;
  currency: string | null;
  /** YYYY-MM-DD in Singapore time. */
  date: string | null;
  merchant: string | null;
  /** Secondary name the mail gives (a marketplace seller), when there is one. Older reads lack it. */
  note?: string | null;
  last4: string | null;
  direction: 'debit' | 'credit' | null;
}

const KINDS: ObservationKind[] = ['purchase', 'refund', 'fee', 'interest', 'transfer', 'giro', 'withdrawal', 'deposit'];
const MAX_PATTERN = 400;
const MAX_TEMPLATES = 16;
// Crude guard against catastrophic backtracking: a quantified group that itself ends in a quantifier.
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*}]\)[+*{]/;
const DAY_MS = 86_400_000;
/** A mail about a payment more than this far from the mail's own date is not trusted. */
const MAX_DATE_DRIFT_MS = 62 * DAY_MS;

const SYMBOLS: Array<[RegExp, string]> = [
  [/^S\$$/i, 'SGD'], [/^SG\$$/i, 'SGD'], [/^US\$$/i, 'USD'], [/^A\$$/i, 'AUD'], [/^AU\$$/i, 'AUD'],
  [/^HK\$$/i, 'HKD'], [/^NZ\$$/i, 'NZD'], [/^C\$$/i, 'CAD'], [/^RM$/i, 'MYR'], [/^Rp\.?$/i, 'IDR'],
  [/^€$/, 'EUR'], [/^£$/, 'GBP'], [/^₹$/, 'INR'], [/^฿$/, 'THB'], [/^₱$/, 'PHP'], [/^₫$/, 'VND'], [/^₩$/, 'KRW'],
];

function compile(pattern: string, label: string, errors: string[]): RegExp | null {
  if (typeof pattern !== 'string' || !pattern) {
    errors.push(`${label}: empty pattern`);
    return null;
  }
  if (pattern.length > MAX_PATTERN) {
    errors.push(`${label}: pattern longer than ${MAX_PATTERN}`);
    return null;
  }
  if (NESTED_QUANTIFIER.test(pattern)) {
    errors.push(`${label}: nested quantifier`);
    return null;
  }
  try {
    return new RegExp(pattern, 'i');
  } catch {
    errors.push(`${label}: invalid regex`);
    return null;
  }
}

function checkRule(rule: unknown, label: string, errors: string[]): void {
  if (!rule || typeof rule !== 'object') {
    errors.push(`${label}: missing`);
    return;
  }
  const r = rule as FieldRule;
  const re = compile(r.pattern, label, errors);
  const group = r.group ?? 1;
  if (re && (!Number.isInteger(group) || group < 0 || group > 9)) errors.push(`${label}: bad group`);
}

/** Problems with a spec, or [] when it is safe to run. */
export function validateSpec(spec: SenderParserSpec): string[] {
  const errors: string[] = [];
  if (!spec || typeof spec.sender !== 'string' || !spec.sender) return ['sender missing'];
  if (!Array.isArray(spec.templates) || spec.templates.length === 0) return ['no templates'];
  if (spec.templates.length > MAX_TEMPLATES) return [`more than ${MAX_TEMPLATES} templates`];
  spec.templates.forEach((t, i) => {
    const label = `templates[${i}]`;
    if (!t.id) errors.push(`${label}.id missing`);
    compile(t.subject, `${label}.subject`, errors);
    if (t.body !== undefined) compile(t.body, `${label}.body`, errors);
    if (typeof t.transaction !== 'boolean') errors.push(`${label}.transaction must be true or false`);
    if (!t.transaction) return;
    checkRule(t.amount, `${label}.amount`, errors);
    if (t.amount?.decimal && t.amount.decimal !== '.' && t.amount.decimal !== ',') errors.push(`${label}.amount.decimal`);
    if (typeof t.currency === 'string') {
      if (!/^[A-Z]{3}$/.test(t.currency)) errors.push(`${label}.currency must be an ISO code`);
    } else checkRule(t.currency, `${label}.currency`, errors);
    if (typeof t.merchant === 'string') {
      if (!t.merchant.trim()) errors.push(`${label}.merchant empty`);
    } else checkRule(t.merchant, `${label}.merchant`, errors);
    if (t.date !== 'mail-date') checkRule(t.date, `${label}.date`, errors);
    if (t.note !== undefined) checkRule(t.note, `${label}.note`, errors);
    if (t.last4 !== undefined) checkRule(t.last4, `${label}.last4`, errors);
    if (t.direction !== 'debit' && t.direction !== 'credit') errors.push(`${label}.direction`);
    if (!t.kind || !KINDS.includes(t.kind)) errors.push(`${label}.kind`);
  });
  return errors;
}

function capture(rule: FieldRule, text: string): string | null {
  const match = new RegExp(rule.pattern, 'i').exec(text);
  const value = match?.[rule.group ?? 1];
  return value == null ? null : value.trim();
}

export function parseAmountCents(raw: string, decimal: '.' | ',' = '.'): number | null {
  let cleaned = raw.replace(/[^\d.,]/g, '');
  if (decimal === ',') cleaned = cleaned.replace(/\./g, '').replace(',', '.');
  else cleaned = cleaned.replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return null;
  const cents = Math.round(Number(cleaned) * 100);
  return Number.isFinite(cents) && cents > 0 ? cents : null;
}

export function normalizeCurrency(raw: string): string | null {
  const trimmed = raw.trim();
  for (const [re, code] of SYMBOLS) if (re.test(trimmed)) return code;
  const upper = trimmed.toUpperCase();
  return /^[A-Z]{3}$/.test(upper) ? upper : null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function wallTime(year: number, month: number, day: number, h?: string, min?: string, sec?: string, ap?: string): number {
  let hour = h ? Number(h) : 0;
  const ampm = ap?.toLowerCase().replace(/\./g, '');
  if (ampm === 'pm' && hour < 12) hour += 12;
  if (ampm === 'am' && hour === 12) hour = 0;
  return singaporeWallTimeToUtcMs(year, month, day, hour, min ? Number(min) : 0, sec ? Number(sec) : 0);
}

/** A captured date (and optional time) as Singapore wall time, in ms. */
export function parseCapturedDate(raw: string): number | null {
  // Day-first with an ordinal or a comma: "2nd Oct, 2026 12:08 AM", "10 October, 2026".
  const dayFirst = raw.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})(?:[,\s]+(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]\.?m\.?)?)?/i);
  if (dayFirst && (/(?:st|nd|rd|th)\b|,/i.test(dayFirst[0]))) {
    const month = MONTHS.indexOf(dayFirst[2]!.slice(0, 3).toLowerCase());
    if (month >= 0) return wallTime(Number(dayFirst[3]), month, Number(dayFirst[1]), dayFirst[4], dayFirst[5], dayFirst[6], dayFirst[7]);
  }
  const sg = parseSingaporeDateTime(raw);
  if (sg != null) return sg;
  // Month-first: "Dec 11, 2026", "December 11 2026 4:52 PM".
  const m = raw.match(/\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?:[,\s]+(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]\.?m\.?)?)?/i);
  if (m) {
    const month = MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase());
    if (month >= 0) return wallTime(Number(m[3]), month, Number(m[2]), m[4], m[5], m[6], m[7]);
  }
  return null;
}

/** Run a validated spec over one mail. */
export function applySpec(spec: SenderParserSpec, mail: MailText): SpecResult {
  const template = spec.templates.find((t) =>
    new RegExp(t.subject, 'i').test(mail.subject) && (!t.body || new RegExp(t.body, 'i').test(mail.body)));
  if (!template) return { status: 'no_template' };
  if (!template.transaction) return { status: 'not_transaction', templateId: template.id };

  const missing: string[] = [];
  const amountRaw = template.amount ? capture(template.amount, mail.body) : null;
  const cents = amountRaw ? parseAmountCents(amountRaw, template.amount?.decimal) : null;
  if (cents == null) missing.push('amount');

  const currencyRaw = typeof template.currency === 'string'
    ? template.currency
    : template.currency ? capture(template.currency, mail.body) : null;
  const currency = currencyRaw ? normalizeCurrency(currencyRaw) : null;
  if (!currency) missing.push('currency');

  const merchant = (typeof template.merchant === 'string'
    ? template.merchant
    : template.merchant ? capture(template.merchant, mail.body) : '')?.replace(/\s+/g, ' ').trim().slice(0, 80) || '';
  if (!merchant) missing.push('merchant');

  let timestamp: number | null;
  if (template.date === 'mail-date' || !template.date) timestamp = mail.date;
  else {
    const raw = capture(template.date, mail.body);
    timestamp = raw ? parseCapturedDate(raw) : null;
  }
  if (timestamp == null || (mail.date != null && Math.abs(timestamp - mail.date) > MAX_DATE_DRIFT_MS)) missing.push('date');

  let accountHint = 'unknown';
  if (template.last4) {
    const digits = (capture(template.last4, mail.body) || '').replace(/\D/g, '');
    // Only ever the last four digits, whatever the rule captured.
    if (digits.length >= 4) accountHint = `card-${digits.slice(-4)}`;
  }

  const note = template.note ? (capture(template.note, mail.body) || '').replace(/\s+/g, ' ').trim().slice(0, 80) : '';

  if (missing.length > 0) return { status: 'failed', templateId: template.id, missing };
  const credit = template.direction === 'credit';
  return {
    status: 'parsed',
    templateId: template.id,
    observation: {
      accountHint,
      amountCents: credit ? cents! : -cents!,
      currency: currency!,
      timestamp: timestamp!,
      merchantText: merchant,
      ...(note ? { reference: note } : {}),
      kind: template.kind!,
      adapterName: `sender:${spec.sender}`,
      parseConfidence: 0.85,
      parseMethod: 'sender-parser',
    },
  };
}

export function singaporeDate(ms: number): string {
  return new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);
}

function merchantTokens(value: string): string[] {
  return value.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((t) => t.length >= 3);
}

/** Loose merchant agreement: one name contains the other, or they share a word of three letters or more. */
export function merchantsAgree(a: string, b: string): boolean {
  const x = a.toLowerCase().replace(/[^a-z0-9]/g, '');
  const y = b.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!x || !y) return false;
  if (x.includes(y) || y.includes(x)) return true;
  const tokens = new Set(merchantTokens(a));
  return merchantTokens(b).some((t) => tokens.has(t));
}

/**
 * Fields where a spec's result disagrees with the independent read of the same mail.
 * Field names only, so the list is safe to log.
 */
export function compareToExpectation(result: SpecResult, expected: SampleExpectation): string[] {
  if (!expected.isTransaction) {
    return result.status === 'not_transaction' ? [] : [`expected not a transaction, got ${result.status}`];
  }
  if (result.status !== 'parsed') {
    return result.status === 'failed' ? result.missing.map((f) => `${f} not found`) : [`expected a transaction, got ${result.status}`];
  }
  const obs = result.observation;
  const mismatches: string[] = [];
  if (expected.amountCents == null || Math.abs(obs.amountCents) !== Math.abs(expected.amountCents)) mismatches.push('amount');
  if (!expected.currency || obs.currency !== expected.currency.toUpperCase()) mismatches.push('currency');
  if (!expected.date) mismatches.push('date');
  else {
    const drift = Math.abs(Date.parse(singaporeDate(obs.timestamp)) - Date.parse(expected.date));
    if (!(drift <= DAY_MS)) mismatches.push('date');
  }
  if (!expected.merchant || !merchantsAgree(obs.merchantText, expected.merchant)) mismatches.push('merchant');
  // A note is optional (reads disagree on what counts as one), but a note the parser keeps must be one the
  // independent read saw. Reads drafted before notes existed carry no note field and skip the check.
  if (obs.reference && expected.note !== undefined && (!expected.note || !merchantsAgree(obs.reference, expected.note))) {
    mismatches.push('note');
  }
  const parsedLast4 = obs.accountHint.startsWith('card-') ? obs.accountHint.slice(5) : null;
  const expectedLast4 = expected.last4?.replace(/\D/g, '').slice(-4) || null;
  if (parsedLast4 !== expectedLast4) mismatches.push('last4');
  const direction = obs.amountCents > 0 ? 'credit' : 'debit';
  if (expected.direction && direction !== expected.direction) mismatches.push('direction');
  return mismatches;
}
