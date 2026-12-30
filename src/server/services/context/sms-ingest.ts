import crypto from 'crypto';
import type Database from 'better-sqlite3';
import {
  extractBankAlert,
  extractionToObservation,
  hintForSmsBody,
  hintForSmsSender,
} from '../../adapters/singapore/bank-alert-extract.js';
import { contextFlag } from '../../lib/context-flags.js';
import { parseBearerSecret } from '../../lib/hook-hmac.js';
import { logger } from '../../lib/logger.js';
import { householdIdForMember } from '../../lib/member-identity.js';
import { hashSecret, verifySecret } from '../../lib/sealed-secret.js';
import { DEFAULT_HOUSEHOLD_ID, runWithHouseholdAsync } from '../../lib/tenancy.js';
import { ALERT_CONFIDENCE_THRESHOLD } from '../email-alert-ingest.js';
import { looksLikeOneTimeCode } from './sms-otp.js';

export const SMS_MAX_BYTES = 16 * 1024;
export const SMS_BODY_MAX_CHARS = 4000;
export const SMS_SENDER_MAX_CHARS = 128;
/** Authenticated posts per feed per minute. */
export const SMS_RATE_MAX = 30;
/** The same sender and text arriving again inside this window is one message. */
export const SMS_DEDUPE_WINDOW_MS = 60_000;
export const SMS_MIN_SECRET_CHARS = 24;
/** Observations from this adapter are provisional alerts, like the email alert adapters. */
export const SMS_ALERT_ADAPTER = 'sms-alert';

const RATE_WINDOW_MS = 60_000;
/** Wrong secrets checked (scrypt) per feed per minute; further tries are refused unchecked. */
const AUTH_FAILURE_MAX = 10;
const FEED_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const FUTURE_SLACK_MS = 5 * 60_000;
/** A forwarder that holds texts back during an outage delivers them late, with their own time. */
const CLIENT_TIME_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
const ALERT_TIME_MAX_DRIFT_MS = 3 * 24 * 60 * 60_000;
const SGT_OFFSET_MS = 8 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export type SmsKind = 'alert' | 'raw';

export interface SmsIngestResult {
  status: number;
  body: Record<string, unknown> | null;
}

export interface SmsFeedStatus {
  id: string;
  memberId: string;
  lastReceivedAt: number | null;
  received: number;
  duplicates: number;
  otpDropped: number;
  stored: number;
  alerts: number;
}

interface FeedRow {
  id: string;
  household_id: string;
  member_id: string;
  secret_salt: string;
  secret_hash: string;
}

/** Runs the document pipeline for one alert. Callers get the feed's household context. */
export type ProcessSmsAlert = (documentHash: string) => Promise<unknown>;

export class SmsIngestService {
  rateLimitMax = SMS_RATE_MAX;
  private hits = new Map<string, number[]>();
  private authFailures = new Map<string, number[]>();
  /** SHA-256 of each feed's real token, so its posts skip the slow check. */
  private verified = new Map<string, Buffer>();
  /** Feeds provisioned in this process. A feed dropped from SMS_FEEDS stops working on restart. */
  private active = new Set<string>();

  constructor(
    private db: Database.Database,
    private processAlert: ProcessSmsAlert = async () => undefined,
    private now: () => number = () => Date.now(),
  ) {}

  /** `SMS_FEEDS=feedId:memberSlug:secret`, comma-separated. Secrets are stored hashed. */
  bootstrapFromEnv(env: NodeJS.ProcessEnv = process.env): void {
    const raw = env.SMS_FEEDS || '';
    for (const part of raw.split(',').map((item) => item.trim()).filter(Boolean)) {
      const [feedId, memberSlug, secret] = part.split(':');
      if (!feedId || !memberSlug || !secret || !FEED_ID.test(feedId)) {
        logger.warn('SMS feed skipped: expected feedId:memberSlug:secret');
        continue;
      }
      if (secret.length < SMS_MIN_SECRET_CHARS || secret.includes('.')) {
        logger.warn('SMS feed skipped: secret too short or contains a dot', { feedId });
        continue;
      }
      const member = this.db.prepare(
        'SELECT id FROM household_members WHERE id = ? OR lower(name) = lower(?)',
      ).get(memberSlug, memberSlug) as { id: string } | undefined;
      if (!member) {
        logger.warn('SMS feed skipped: unknown household member', { feedId });
        continue;
      }
      this.upsertFeed(feedId, member.id, secret);
    }
  }

  upsertFeed(feedId: string, memberId: string, secret: string): void {
    const hashed = hashSecret(secret);
    const householdId = householdIdForMember(this.db, memberId) ?? DEFAULT_HOUSEHOLD_ID;
    const existing = this.db.prepare('SELECT id FROM sms_feeds WHERE id = ?').get(feedId) as
      | { id: string }
      | undefined;
    if (existing) {
      this.db.prepare(
        'UPDATE sms_feeds SET household_id = ?, member_id = ?, secret_salt = ?, secret_hash = ? WHERE id = ?',
      ).run(householdId, memberId, hashed.salt, hashed.hash, feedId);
    } else {
      this.db.prepare(`
        INSERT INTO sms_feeds (id, household_id, member_id, secret_salt, secret_hash, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(feedId, householdId, memberId, hashed.salt, hashed.hash, this.now());
    }
    // The secret is in hand here, so remember the real token's digest now. The real phone then
    // never depends on the slow check, and wrong guesses cannot lock it out after a restart.
    this.verified.set(feedId, crypto.createHash('sha256').update(`sms.${feedId}.${secret}`).digest());
    this.active.add(feedId);
  }

  async ingest(headers: { authorization?: string | null }, raw: Buffer): Promise<SmsIngestResult> {
    if (!contextFlag('sms')) return { status: 404, body: null };
    if (raw.length > SMS_MAX_BYTES) return { status: 413, body: null };
    const feed = this.authenticate(headers.authorization);
    if (!feed) return { status: 401, body: null };
    if (this.overLimit(feed.id)) return { status: 429, body: null };

    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return { status: 400, body: { error: 'JSON body required' } };
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { status: 400, body: { error: 'Expected {"sender": string, "body": string, "received_at"?: ISO 8601 or epoch}' } };
    }
    const fields = payload as Record<string, unknown>;
    const sender = cleanSender(firstString(fields.sender, fields.from));
    const body = cleanBody(firstString(fields.body, fields.text, fields.message, fields.content));
    // The sender may be empty: a phone automation cannot always read a bank's sender name.
    if (!body) {
      return { status: 400, body: { error: 'body is required' } };
    }
    if (body.length > SMS_BODY_MAX_CHARS) return { status: 413, body: null };

    const ingestedAt = this.now();
    const receivedAt = this.clientTime(fields.received_at ?? fields.receivedAt, ingestedAt);
    this.db.prepare(
      'UPDATE sms_feeds SET last_received_at = ?, received_count = received_count + 1 WHERE id = ?',
    ).run(ingestedAt, feed.id);

    if (looksLikeOneTimeCode(body)) {
      // Never stored and never logged: only the counter moves.
      this.db.prepare(
        'UPDATE sms_feeds SET otp_dropped_count = otp_dropped_count + 1, last_otp_dropped_at = ? WHERE id = ?',
      ).run(ingestedAt, feed.id);
      return { status: 200, body: { stored: false, dropped: 'otp' } };
    }

    const dedupeKey = crypto
      .createHash('sha256')
      .update(`${feed.id}\n${sender.toLowerCase()}\n${body}`)
      .digest('hex');
    const duplicate = this.db.prepare(`
      SELECT id FROM sms_messages
      WHERE feed_id = ? AND dedupe_key = ? AND received_at BETWEEN ? AND ?
      LIMIT 1
    `).get(feed.id, dedupeKey, receivedAt - SMS_DEDUPE_WINDOW_MS, receivedAt + SMS_DEDUPE_WINDOW_MS) as
      | { id: string }
      | undefined;
    if (duplicate) {
      this.db.prepare('UPDATE sms_feeds SET duplicate_count = duplicate_count + 1 WHERE id = ?').run(feed.id);
      return { status: 200, body: { stored: false, duplicate: true, id: duplicate.id } };
    }

    const id = crypto.randomBytes(8).toString('hex');
    this.db.prepare(`
      INSERT INTO sms_messages (
        id, household_id, feed_id, member_id, sender, body, received_at, ingested_at, dedupe_key, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'raw')
    `).run(id, feed.household_id, feed.id, feed.member_id, sender, body, receivedAt, ingestedAt, dedupeKey);

    const kind = await this.routeAlert(feed, { id, sender, body, receivedAt });
    return { status: 200, body: { stored: true, id, kind } };
  }

  /** Counts for one household. Message text never leaves through here. */
  status(householdId: string): { enabled: boolean; feeds: SmsFeedStatus[] } {
    const rows = this.db.prepare(`
      SELECT f.id, f.member_id, f.last_received_at, f.received_count, f.duplicate_count, f.otp_dropped_count,
             (SELECT COUNT(*) FROM sms_messages m WHERE m.feed_id = f.id) AS stored,
             (SELECT COUNT(*) FROM sms_messages m WHERE m.feed_id = f.id AND m.status = 'alert') AS alerts
      FROM sms_feeds f WHERE f.household_id = ? ORDER BY f.created_at
    `).all(householdId) as Array<{
      id: string;
      member_id: string;
      last_received_at: number | null;
      received_count: number;
      duplicate_count: number;
      otp_dropped_count: number;
      stored: number;
      alerts: number;
    }>;
    return {
      enabled: contextFlag('sms'),
      feeds: rows.map((row) => ({
        id: row.id,
        memberId: row.member_id,
        lastReceivedAt: row.last_received_at,
        received: row.received_count,
        duplicates: row.duplicate_count,
        otpDropped: row.otp_dropped_count,
        stored: row.stored,
        alerts: row.alerts,
      })),
    };
  }

  /**
   * A text from a recognised bank that parses as a complete alert naming a card or account
   * becomes a provisional observation and runs the same pipeline as an email alert.
   * Everything else stays a raw row in `sms_messages`.
   */
  private async routeAlert(
    feed: FeedRow,
    message: { id: string; sender: string; body: string; receivedAt: number },
  ): Promise<SmsKind> {
    // With no sender at all, a bank named in the text will do. A sender that is present but
    // not a known bank (a phone number, another name) is never treated as one.
    const hint = message.sender ? hintForSmsSender(message.sender) : hintForSmsBody(message.body);
    if (!hint || /<adv>/i.test(message.body)) return 'raw';

    // The extractor reads RFC822-shaped text; a sender line and a date line are enough.
    const text = `From: ${message.sender || 'unknown'}\nDate: ${new Date(message.receivedAt).toUTCString()}\n\n${message.body}`;
    const extracted = extractBankAlert(text, { hint });
    this.db.prepare(
      'UPDATE sms_messages SET parse_method = ?, parse_confidence = ? WHERE id = ?',
    ).run(extracted.method, extracted.confidence, message.id);

    const observation = extractionToObservation(extracted, SMS_ALERT_ADAPTER);
    if (
      !observation
      || !extracted.complete
      || extracted.confidence < ALERT_CONFIDENCE_THRESHOLD
      || extracted.accountHint === 'unknown'
    ) {
      return 'raw';
    }

    const timestamp = alertTimestamp(extracted.timestamp, message.receivedAt);
    const merchantText = smsMerchant(observation.merchantText);
    if (!merchantText) return 'raw';
    const documentHash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ type: 'sms', feed: feed.id, sender: message.sender, body: message.body, received_at: message.receivedAt }))
      .digest('hex');
    const observationId = crypto.randomBytes(8).toString('hex');
    const write = this.db.transaction(() => {
      this.db.prepare(`
        INSERT OR IGNORE INTO raw_documents (hash, household_id, filename, mime_type, uploaded_at, size_bytes)
        VALUES (?, ?, ?, 'text/plain', ?, ?)
      `).run(documentHash, feed.household_id, `sms-${documentHash.slice(0, 8)}.txt`, this.now(), Buffer.byteLength(message.body));
      this.db.prepare(`
        INSERT INTO observations (
          id, household_id, document_hash, account_hint, amount_cents, currency,
          fx_amount_cents, fx_currency, timestamp, merchant_text,
          reference, kind, adapter_name, created_at, parse_confidence, parse_method
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, ?, ?, ?, ?, ?)
      `).run(
        observationId, feed.household_id, documentHash, observation.accountHint, observation.amountCents,
        observation.currency, timestamp, merchantText, observation.kind, SMS_ALERT_ADAPTER,
        this.now(), observation.parseConfidence, observation.parseMethod,
      );
      this.db.prepare(
        "UPDATE sms_messages SET status = 'alert', document_hash = ?, observation_id = ? WHERE id = ?",
      ).run(documentHash, observationId, message.id);
    });
    write();

    try {
      await runWithHouseholdAsync(feed.household_id, () => this.processAlert(documentHash));
    } catch (error) {
      logger.warn('SMS alert pipeline failed', { error: error instanceof Error ? error.message : String(error) });
    }
    return 'alert';
  }

  private authenticate(authorization: string | null | undefined): FeedRow | null {
    const token = parseBearerSecret(authorization);
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'sms' || !parts[1] || !parts[2]) return null;
    if (!this.active.has(parts[1])) return null;
    const feed = this.db.prepare(
      'SELECT id, household_id, member_id, secret_salt, secret_hash FROM sms_feeds WHERE id = ?',
    ).get(parts[1]) as FeedRow | undefined;
    if (!feed) return null;

    const digest = crypto.createHash('sha256').update(token).digest();
    const known = this.verified.get(feed.id);
    if (known && crypto.timingSafeEqual(known, digest)) return feed;

    const now = this.now();
    const failures = (this.authFailures.get(feed.id) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
    if (failures.length >= AUTH_FAILURE_MAX) {
      this.authFailures.set(feed.id, failures);
      return null;
    }
    if (!verifySecret(parts[2], feed.secret_salt, feed.secret_hash)) {
      failures.push(now);
      this.authFailures.set(feed.id, failures);
      return null;
    }
    this.verified.set(feed.id, digest);
    return feed;
  }

  private overLimit(feedId: string): boolean {
    const now = this.now();
    const hits = (this.hits.get(feedId) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
    if (hits.length >= this.rateLimitMax) {
      this.hits.set(feedId, hits);
      return true;
    }
    hits.push(now);
    this.hits.set(feedId, hits);
    return false;
  }

  /**
   * The phone's own receive time, when it sends one we can trust: an epoch number or an
   * ISO 8601 string, no later than now and no older than two days. Anything else (a
   * locale-formatted date, a clock that is far off) falls back to the server's time.
   */
  private clientTime(value: unknown, now: number): number {
    let ms: number | null = null;
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      ms = value < 1e12 ? value * 1000 : value;
    } else if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value.trim())) {
      const parsed = Date.parse(value.trim());
      ms = Number.isFinite(parsed) ? parsed : null;
    }
    if (ms == null || ms > now + FUTURE_SLACK_MS || ms < now - CLIENT_TIME_MAX_AGE_MS) return now;
    return Math.round(ms);
  }
}

/**
 * When the alert happened. A date parsed from the text wins only when it is near the
 * receive time (a text with no year can parse into the wrong one). A date with no clock
 * time parses to midnight; the receive time is the better estimate for that day.
 */
export function alertTimestamp(parsed: number | null, receivedAt: number): number {
  if (parsed == null || Math.abs(parsed - receivedAt) > ALERT_TIME_MAX_DRIFT_MS) return receivedAt;
  const midnightSgt = (parsed + SGT_OFFSET_MS) % DAY_MS === 0;
  if (midnightSgt && receivedAt >= parsed && receivedAt - parsed < DAY_MS + 12 * 60 * 60_000) return receivedAt;
  return parsed;
}

/** SMS wording puts the card after the merchant ("at SHOP with your card ending 1234"). */
function smsMerchant(text: string): string {
  return text
    .replace(/\s+(?:with|using|via)\s+(?:your\s+)?(?:[\w/]+\s+){0,3}(?:card|account|acct|a\/c)\b.*$/i, '')
    .trim();
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

function cleanSender(value: string): string {
  // Control characters (including line breaks) never belong in a sender.
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, SMS_SENDER_MAX_CHARS);
}

function cleanBody(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(/\u0000/g, '').trim();
}
