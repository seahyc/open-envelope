import crypto from 'crypto';
import type Database from 'better-sqlite3';
import { contextFlag } from '../../lib/context-flags.js';
import { parseBearerSecret } from '../../lib/hook-hmac.js';
import { logger } from '../../lib/logger.js';
import { householdIdForMember } from '../../lib/member-identity.js';
import { verifySecret } from '../../lib/sealed-secret.js';
import { DEFAULT_HOUSEHOLD_ID } from '../../lib/tenancy.js';
import { parseBasic } from '../context/location-ingest.js';
import { haversineMeters } from '../context/place-visits.js';
import { HOUSEHOLD_READER, today, type Money } from '../personal/today.js';
import { ObservationService, SAMPLES_MAX } from '../personal/observations.js';
import { FitnessService } from '../agent/fitness-service.js';
import { acceptPlan, changeSession, localDay, parseSessionChange } from '../personal/coach.js';
import { screens } from '../personal/screens.js';
import { SHARE_LEVELS, SharingService, type ShareKind, type ShareLevel } from '../personal/sharing.js';
import type { ApnsEnv, ApnsTransport } from './apns.js';
import { parsePushPublicKey, sealForDevice } from './push-crypto.js';

/**
 * The phone app's side channel to the assistants.
 *
 * Phone: authenticates as its location device (the same Basic credentials it uses for
 * OwnTracks location posts), registers a push token and a P-256 public key, reads open
 * questions, and posts answers.
 *
 * Assistants: authenticate with `Bearer agent.<name>.<secret>` from `PHONE_AGENTS`, ask a
 * question, read the answer, and read where the phone was last seen.
 *
 * Question text only reaches Apple encrypted to the phone's key (see push-crypto.ts).
 */

export const PHONE_MAX_BYTES = 16 * 1024;
export const PROMPT_BODY_MAX = 400;
export const PROMPT_TITLE_MAX = 80;
export const PROMPT_OPTION_MAX = 3;
export const PROMPT_OPTION_LABEL_MAX = 40;
export const ANSWER_TEXT_MAX = 1000;
export const DEFAULT_DAILY_BUDGET = 4;
export const DEFAULT_TZ_OFFSET_MIN = 8 * 60;
export const QUIET_PLACE_RADIUS_M = 150;
export const ZONE_RADIUS_M = 120;
/** A batch of health samples is larger than the other phone requests. */
export const HEALTH_MAX_BYTES = 256 * 1024;
/** A location point older than this does not say where he is now. */
export const CURRENT_LOCATION_MAX_AGE_MS = 30 * 60_000;
const DEFAULT_EXPIRY_MIN = 240;
/** A watch can hold sets this long before it finds a connection. */
const SET_LATE_MS = 14 * 86_400_000;
const SET_KEY = /^[A-Za-z0-9-]{8,64}$/;
const AGENT_MIN_SECRET_CHARS = 24;
const AGENT_NAME = /^[a-z][a-z0-9-]{0,23}$/;
const OPTION_ID = /^[a-z0-9_-]{1,24}$/;
const RATE_WINDOW_MS = 60_000;
const DEVICE_RATE_MAX = 120;
const AGENT_RATE_MAX = 60;
const AUTH_FAILURE_MAX = 10;

export type PromptStatus = 'pending' | 'answered' | 'dismissed' | 'expired' | 'cancelled';
export type AnswerKind = 'option' | 'text' | 'never_here' | 'dismissed';

export interface PromptOption {
  id: string;
  label: string;
}

export interface PhoneResult {
  status: number;
  body: Record<string, unknown> | null;
}

interface DeviceRow {
  id: string;
  member_id: string;
  household_id: string;
}

interface Agent {
  name: string;
  memberId: string;
  householdId: string;
  digest: Buffer;
}

interface PromptRow {
  id: string;
  household_id: string;
  member_id: string;
  device_id: string;
  agent: string;
  title: string | null;
  body: string;
  options_json: string;
  allow_text: number;
  require_unlock: number;
  priority: string;
  place_lat: number | null;
  place_lng: number | null;
  place_label: string | null;
  dedupe_key: string | null;
  status: PromptStatus;
  delivery: string | null;
  created_at: number;
  expires_at: number;
  updated_at: number;
  answered_at: number | null;
  answer_kind: AnswerKind | null;
  answer_option: string | null;
  answer_text: string | null;
}

interface PhoneDeviceRow {
  device_id: string;
  apns_token: string | null;
  apns_env: ApnsEnv | null;
  bundle_id: string | null;
  push_public_key: string | null;
  app_version: string | null;
  last_seen_at: number;
}

export interface PhoneServiceOptions {
  dailyBudget?: number;
  tzOffsetMinutes?: number;
  /** Fallback APNs topic when a device registered without a bundle id. */
  defaultTopic?: string;
}

export class PhoneService {
  private agents = new Map<string, Agent>();
  /** Digest of the credentials that last passed the slow check, tied to the stored hash it passed against. */
  private verifiedDevices = new Map<string, { digest: Buffer; secretHash: string }>();
  private authFailures = new Map<string, number[]>();
  private hits = new Map<string, number[]>();
  private sharing: SharingService;
  /** Readers of a member's data besides phone agents (the read tokens), and the home they imply. */
  readers: (memberId: string) => Array<{ name: string; scopes: string[] }> = () => [];
  homeFor: (memberId: string) => { lat: number; lng: number } | null = () => null;
  money: (householdId: string) => Money | null = () => null;
  dailyBudget: number;
  tzOffsetMinutes: number;
  defaultTopic: string | null;

  constructor(
    private db: Database.Database,
    private transport: ApnsTransport | null,
    private now: () => number = () => Date.now(),
    options: PhoneServiceOptions = {},
  ) {
    this.dailyBudget = options.dailyBudget ?? DEFAULT_DAILY_BUDGET;
    this.tzOffsetMinutes = options.tzOffsetMinutes ?? DEFAULT_TZ_OFFSET_MIN;
    this.defaultTopic = options.defaultTopic ?? null;
    this.sharing = new SharingService(db, now);
  }

  static optionsFromEnv(env: NodeJS.ProcessEnv = process.env): PhoneServiceOptions {
    const budget = Number(env.PHONE_PROMPT_DAILY_BUDGET);
    const tz = Number(env.PHONE_TZ_OFFSET_MINUTES);
    return {
      dailyBudget: Number.isInteger(budget) && budget >= 0 ? budget : undefined,
      tzOffsetMinutes: env.PHONE_TZ_OFFSET_MINUTES && Number.isInteger(tz) && Math.abs(tz) <= 14 * 60 ? tz : undefined,
      defaultTopic: env.APNS_TOPIC?.trim() || undefined,
    };
  }

  /** `PHONE_AGENTS=name:memberSlug:secret`, comma-separated. The bot sends `Bearer agent.<name>.<secret>`. */
  bootstrapFromEnv(env: NodeJS.ProcessEnv = process.env): void {
    for (const part of (env.PHONE_AGENTS || '').split(',').map((item) => item.trim()).filter(Boolean)) {
      const [name, memberSlug, secret] = part.split(':');
      if (!name || !memberSlug || !secret || !AGENT_NAME.test(name)) {
        logger.warn('Phone agent skipped: expected name:memberSlug:secret');
        continue;
      }
      if (secret.length < AGENT_MIN_SECRET_CHARS || secret.includes('.')) {
        logger.warn('Phone agent skipped: secret too short or contains a dot', { name });
        continue;
      }
      const member = this.db.prepare(
        'SELECT id FROM household_members WHERE id = ? OR lower(name) = lower(?)',
      ).get(memberSlug, memberSlug) as { id: string } | undefined;
      if (!member) {
        logger.warn('Phone agent skipped: unknown household member', { name });
        continue;
      }
      this.addAgent(name, member.id, secret);
    }
  }

  addAgent(name: string, memberId: string, secret: string): void {
    this.agents.set(name, {
      name,
      memberId,
      householdId: householdIdForMember(this.db, memberId) ?? DEFAULT_HOUSEHOLD_ID,
      digest: digest(`agent.${name}.${secret}`),
    });
  }

  // ---------------------------------------------------------------- phone side

  authenticateDevice(authorization: string | null | undefined): DeviceRow | 'throttled' | null {
    if (!contextFlag('phone')) return null;
    const basic = parseBasic(authorization);
    if (!basic) return null;
    const device = this.db.prepare(
      'SELECT id, member_id, secret_salt, secret_hash FROM location_devices WHERE id = ? AND revoked_at IS NULL',
    ).get(basic.user) as { id: string; member_id: string; secret_salt: string; secret_hash: string } | undefined;
    if (!device) return null;
    const presented = digest(`${basic.user}:${basic.pass}`);
    const known = this.verifiedDevices.get(device.id);
    // A secret re-issued through Connections changes the stored hash, which voids the cache.
    const cached = known && known.secretHash === device.secret_hash && crypto.timingSafeEqual(known.digest, presented);
    if (!cached) {
      const now = this.now();
      const failures = (this.authFailures.get(device.id) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
      if (failures.length >= AUTH_FAILURE_MAX) {
        this.authFailures.set(device.id, failures);
        return null;
      }
      if (!verifySecret(basic.pass, device.secret_salt, device.secret_hash)) {
        failures.push(now);
        this.authFailures.set(device.id, failures);
        return null;
      }
      this.verifiedDevices.set(device.id, { digest: presented, secretHash: device.secret_hash });
    }
    if (this.overLimit(`device:${device.id}`, DEVICE_RATE_MAX)) return 'throttled';
    return {
      id: device.id,
      member_id: device.member_id,
      household_id: householdIdForMember(this.db, device.member_id) ?? DEFAULT_HOUSEHOLD_ID,
    };
  }

  register(device: DeviceRow, body: unknown): PhoneResult {
    const input = asObject(body);
    if (!input) return bad('JSON object required');
    const token = typeof input.apnsToken === 'string' ? input.apnsToken.trim().toLowerCase() : '';
    if (!/^[0-9a-f]{64,200}$/.test(token)) return bad('apnsToken must be the hex device token');
    const env = input.apnsEnv === 'sandbox' ? 'sandbox' : input.apnsEnv === 'production' ? 'production' : null;
    if (!env) return bad('apnsEnv must be production or sandbox');
    const publicKey = parsePushPublicKey(input.pushPublicKey);
    if (!publicKey) return bad('pushPublicKey must be a base64 P-256 public key (X9.63)');
    const bundleId = typeof input.bundleId === 'string' && /^[A-Za-z0-9.-]{3,155}$/.test(input.bundleId)
      ? input.bundleId
      : null;
    const appVersion = typeof input.appVersion === 'string' ? input.appVersion.slice(0, 32) : null;
    const now = this.now();
    this.db.prepare(`
      INSERT INTO phone_devices (
        device_id, household_id, member_id, apns_token, apns_env, bundle_id, push_public_key,
        app_version, registered_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET
        household_id = excluded.household_id,
        member_id = excluded.member_id,
        apns_token = excluded.apns_token,
        apns_env = excluded.apns_env,
        bundle_id = excluded.bundle_id,
        push_public_key = excluded.push_public_key,
        app_version = excluded.app_version,
        registered_at = excluded.registered_at,
        last_seen_at = excluded.last_seen_at
    `).run(
      device.id, device.household_id, device.member_id, token, env, bundleId,
      publicKey.toString('base64'), appVersion, now, now,
    );
    return { status: 200, body: { registered: true, push: this.transport ? 'on' : 'off', dailyBudget: this.dailyBudget } };
  }

  openPrompts(device: DeviceRow): PhoneResult {
    this.expireDue();
    this.touch(device.id);
    const rows = this.db.prepare(`
      SELECT * FROM phone_prompts
      WHERE member_id = ? AND status = 'pending'
      ORDER BY created_at DESC LIMIT 20
    `).all(device.member_id) as PromptRow[];
    return { status: 200, body: { prompts: rows.map((row) => phoneView(row)) } };
  }

  answer(device: DeviceRow, promptId: string, body: unknown): PhoneResult {
    const input = asObject(body);
    if (!input) return bad('JSON object required');
    this.expireDue();
    const row = this.db.prepare('SELECT * FROM phone_prompts WHERE id = ? AND member_id = ?')
      .get(promptId, device.member_id) as PromptRow | undefined;
    if (!row) return { status: 404, body: { error: 'No such question' } };

    const kind = input.kind as AnswerKind;
    if (!['option', 'text', 'never_here', 'dismissed'].includes(kind)) {
      return bad('kind must be option, text, never_here or dismissed');
    }
    const options = JSON.parse(row.options_json) as PromptOption[];
    let option: string | null = null;
    let text: string | null = null;
    if (kind === 'option') {
      option = typeof input.option === 'string' ? input.option : '';
      if (!options.some((item) => item.id === option)) return bad('option is not one of the choices');
    }
    if (kind === 'text') {
      if (!row.allow_text) return bad('this question takes no typed answer');
      text = typeof input.text === 'string' ? input.text.trim().slice(0, ANSWER_TEXT_MAX) : '';
      if (!text) return bad('text is empty');
    }

    if (row.status !== 'pending' && row.status !== 'expired') {
      // The phone retries when it never saw our reply; the same answer again is fine.
      const same = row.answer_kind === kind && row.answer_option === option && (kind !== 'text' || row.answer_text === text);
      if (same) return { status: 200, body: { prompt: phoneView(row) } };
      return { status: 409, body: { error: `Already ${row.status}`, prompt: phoneView(row) } };
    }

    const now = this.now();
    const status: PromptStatus = kind === 'dismissed' ? 'dismissed' : 'answered';
    const tx = this.db.transaction(() => {
      this.db.prepare(`
        UPDATE phone_prompts
        SET status = ?, answer_kind = ?, answer_option = ?, answer_text = ?, answered_at = ?, updated_at = ?
        WHERE id = ?
      `).run(status, kind, option, text, now, now, row.id);
      if (kind === 'never_here') this.addQuietPlace(row, now);
    });
    tx();
    this.touch(device.id);
    const updated = this.db.prepare('SELECT * FROM phone_prompts WHERE id = ?').get(row.id) as PromptRow;
    return { status: 200, body: { prompt: phoneView(updated) } };
  }

  // ----------------------------------------------------------- assistant side

  authenticateAgent(authorization: string | null | undefined): Agent | 'throttled' | null {
    if (!contextFlag('phone')) return null;
    const token = parseBearerSecret(authorization);
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'agent' || !parts[1]) return null;
    const agent = this.agents.get(parts[1]);
    if (!agent) return null;
    if (!crypto.timingSafeEqual(agent.digest, digest(token))) return null;
    if (this.overLimit(`agent:${agent.name}`, AGENT_RATE_MAX)) return 'throttled';
    return agent;
  }

  async createPrompt(agent: Agent, body: unknown): Promise<PhoneResult> {
    const input = asObject(body);
    if (!input) return bad('JSON object required');
    const parsed = parsePromptInput(input);
    if (typeof parsed === 'string') return bad(parsed);
    const now = this.now();

    if (parsed.dedupeKey) {
      const existing = this.db.prepare('SELECT * FROM phone_prompts WHERE agent = ? AND dedupe_key = ?')
        .get(agent.name, parsed.dedupeKey) as PromptRow | undefined;
      if (existing) return { status: 200, body: { deduped: true, prompt: agentView(existing) } };
    }

    const device = this.targetDevice(agent.memberId, parsed.device);
    if (!device) return { status: 409, body: { error: 'no_device', detail: 'The phone app has not registered for push yet' } };

    // Check where the phone is as well as the place the assistant names, so naming somewhere
    // else cannot get a question through a quiet zone he is standing in.
    const current = this.currentPlace(agent.memberId, now);
    const place = parsed.place ?? current;
    if ([parsed.place, current].some((candidate) => candidate && this.isQuiet(agent.memberId, candidate))) {
      return { status: 409, body: { error: 'quiet_place', detail: 'He asked not to be asked here' } };
    }
    const sentToday = this.sentToday(agent.memberId, now);
    if (sentToday >= this.dailyBudget) {
      return {
        status: 429,
        body: { error: 'budget', detail: `Daily question budget of ${this.dailyBudget} is used up`, sentToday },
      };
    }

    const id = `pq_${crypto.randomBytes(9).toString('base64url')}`;
    const expiresAt = now + parsed.expiresInMinutes * 60_000;
    this.db.prepare(`
      INSERT INTO phone_prompts (
        id, household_id, member_id, device_id, agent, title, body, options_json, allow_text,
        require_unlock, priority, place_lat, place_lng, place_label, dedupe_key, status, delivery,
        created_at, expires_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?)
    `).run(
      id, agent.householdId, agent.memberId, device.device_id, agent.name, parsed.title, parsed.body,
      JSON.stringify(parsed.options), parsed.allowText ? 1 : 0, parsed.requireUnlock ? 1 : 0, parsed.priority,
      place?.lat ?? null, place?.lng ?? null, parsed.place?.label ?? null, parsed.dedupeKey,
      now, expiresAt, now,
    );
    const row = this.db.prepare('SELECT * FROM phone_prompts WHERE id = ?').get(id) as PromptRow;
    const delivery = await this.deliver(row, device);
    this.db.prepare('UPDATE phone_prompts SET delivery = ?, updated_at = ? WHERE id = ?').run(delivery, this.now(), id);
    const stored = this.db.prepare('SELECT * FROM phone_prompts WHERE id = ?').get(id) as PromptRow;
    return { status: 201, body: { prompt: agentView(stored) } };
  }

  getPrompt(agent: Agent, id: string): PhoneResult {
    this.expireDue();
    const row = this.db.prepare('SELECT * FROM phone_prompts WHERE id = ? AND agent = ?').get(id, agent.name) as
      | PromptRow
      | undefined;
    if (!row) return { status: 404, body: { error: 'No such question' } };
    return { status: 200, body: { prompt: agentView(row) } };
  }

  listPrompts(agent: Agent, since: number): PhoneResult {
    this.expireDue();
    const rows = this.db.prepare(`
      SELECT * FROM phone_prompts WHERE agent = ? AND updated_at > ?
      ORDER BY updated_at ASC LIMIT 100
    `).all(agent.name, Number.isFinite(since) ? since : 0) as PromptRow[];
    return { status: 200, body: { prompts: rows.map(agentView), now: this.now() } };
  }

  cancelPrompt(agent: Agent, id: string): PhoneResult {
    const now = this.now();
    const result = this.db.prepare(`
      UPDATE phone_prompts SET status = 'cancelled', updated_at = ?
      WHERE id = ? AND agent = ? AND status = 'pending'
    `).run(now, id, agent.name);
    if (result.changes === 0) return this.getPrompt(agent, id);
    return this.getPrompt(agent, id);
  }

  // ------------------------------------------------------- the person's own data

  /** The person's own day, for the app's first screen. */
  today(device: DeviceRow): PhoneResult {
    return {
      status: 200,
      body: today({
        db: this.db, sharing: this.sharing, now: this.now(), tzOffsetMinutes: this.tzOffsetMinutes,
        homeFor: this.homeFor, money: this.money,
      }, device.member_id, device.household_id),
    };
  }

  /** What this person's app shows, decided here so it can change without an app release. */
  screens(device: DeviceRow, query: { platform?: string; version?: string }): PhoneResult {
    const me = this.db.prepare('SELECT role FROM household_members WHERE id = ?')
      .get(device.member_id) as { role: string } | undefined;
    const others = this.db.prepare('SELECT 1 FROM household_members WHERE household_id = ? AND id != ?')
      .get(device.household_id, device.member_id);
    return {
      status: 200,
      body: screens({
        owner: me?.role === 'owner',
        household: Boolean(others),
        location: contextFlag('location'),
        questions: [...this.agents.values()].some((agent) => agent.memberId === device.member_id),
      }, query),
    };
  }

  /**
   * A set done, from the person's own phone or watch. `key` makes a retried tap count once. `at` is when it was
   * done, for one that waited for a connection; a clock that makes no sense falls back to now rather than losing the set.
   */
  logSet(device: DeviceRow, body: unknown): PhoneResult {
    const input = asObject(body);
    const key = typeof input?.key === 'string' && SET_KEY.test(input.key) ? input.key : null;
    if (!input || !key) return bad('key, exercise, weightKg and reps');
    const now = this.now();
    const claimed = typeof input.at === 'number' && Number.isFinite(input.at) ? Math.trunc(input.at) : now;
    const at = claimed <= now + 60_000 && claimed >= now - SET_LATE_MS ? claimed : now;
    const result = new FitnessService(this.db, this.now).logSets(phoneWriter(device), {
      sets: [{
        exercise: input.exercise, weightKg: input.weightKg, reps: input.reps, durationS: input.durationS, rir: input.rir, gym: 'home',
        performedOn: localDay(at, this.tzOffsetMinutes), performedAt: at, sourceRef: key,
      }],
    });
    return { status: result.status, body: result.body as Record<string, unknown> };
  }

  /** Take back a set tapped by mistake. Only sets this person's phone logged. */
  removeSet(device: DeviceRow, key: string): PhoneResult {
    const gone = this.db.prepare("DELETE FROM fitness_sets WHERE member_id = ? AND source = 'companion' AND source_ref = ?")
      .run(device.member_id, key);
    return gone.changes ? { status: 200, body: { removed: true } } : { status: 404, body: { error: 'No such set' } };
  }

  /** Swap an exercise, make a planned session easier, or move it to another day. */
  changeSession(device: DeviceRow, body: unknown): PhoneResult {
    const change = parseSessionChange(body);
    if (!change) return bad('date and one of swap, ease or moveTo');
    const who = { memberId: device.member_id, householdId: device.household_id };
    const result = changeSession(this.db, who, change, 'companion', this.now(), this.tzOffsetMinutes);
    return result === 'changed' ? { status: 200, body: { changed: true } } : { status: 409, body: { error: result } };
  }

  /** The person says yes to the proposed week. */
  acceptPlan(device: DeviceRow, body: unknown): PhoneResult {
    const id = asObject(body)?.id;
    if (typeof id !== 'string') return bad('id');
    const who = { memberId: device.member_id, householdId: device.household_id };
    return acceptPlan(this.db, who, id, 'companion', this.now(), this.tzOffsetMinutes) === 'accepted'
      ? { status: 200, body: { accepted: true } }
      : { status: 409, body: { error: 'That proposal is no longer current' } };
  }

  /** Health samples from the person's own phone. */
  health(device: DeviceRow, body: unknown): PhoneResult {
    const samples = (body as { samples?: unknown } | null)?.samples;
    if (!Array.isArray(samples) || samples.length > SAMPLES_MAX) return { status: 400, body: { error: 'samples' } };
    const result = new ObservationService(this.db, this.now)
      .ingest({ memberId: device.member_id, householdId: device.household_id }, samples);
    return { status: 200, body: result };
  }

  /** Who reads this person's data, and at what level. */
  sharingState(device: DeviceRow): PhoneResult {
    const member = device.member_id;
    const scopes = new Map<string, Set<string>>();
    for (const reader of this.readers(member)) scopes.set(reader.name, new Set(reader.scopes));
    for (const agent of this.agents.values()) {
      if (agent.memberId !== member) continue;
      const set = scopes.get(agent.name) ?? new Set<string>();
      scopes.set(agent.name, set.add('questions'));
    }
    // The rest of the household is a reader too: it sees this person on their Today screen.
    if (this.db.prepare('SELECT 1 FROM household_members WHERE household_id = ? AND id != ?').get(device.household_id, member)) {
      scopes.set(HOUSEHOLD_READER, new Set(['presence']));
    }
    const name = this.db.prepare('SELECT name FROM household_members WHERE id = ?').get(member) as { name: string } | undefined;
    return {
      status: 200,
      body: {
        member: name?.name ?? member,
        // Every credential that can act as this person, so none can exist unseen.
        devices: (this.db.prepare(
          'SELECT id, label, created_at FROM location_devices WHERE member_id = ? AND revoked_at IS NULL ORDER BY created_at, id',
        ).all(member) as Array<{ id: string; label: string | null; created_at: number }>)
          .map((d) => ({ id: d.id, label: d.label, createdAt: d.created_at, current: d.id === device.id })),
        paused: this.sharing.paused(member),
        consumers: [...scopes.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([consumer, set]) => {
          const can = (list: string[]) => list.some((s) => set.has(s));
          return {
            name: consumer,
            location: can(['location', 'presence', 'events', 'questions'])
              ? this.sharing.grant(member, consumer, 'location').level : null,
            health: can(['fitness', 'fitness-write']) ? this.sharing.grant(member, consumer, 'health').level : null,
          };
        }),
      },
    };
  }

  /** Change one switch, or pause and resume everything. Only the person's own phone can. */
  setSharing(device: DeviceRow, body: unknown): PhoneResult {
    const input = (body ?? {}) as { paused?: unknown; consumer?: unknown; kind?: unknown; level?: unknown };
    if (typeof input.paused === 'boolean') {
      this.sharing.setPaused(device.member_id, input.paused);
      return this.sharingState(device);
    }
    const kind = input.kind as ShareKind;
    const level = input.level as ShareLevel;
    if (typeof input.consumer !== 'string' || !AGENT_NAME.test(input.consumer)
      || !(kind === 'location' || kind === 'health') || !SHARE_LEVELS[kind].includes(level)) {
      return { status: 400, body: { error: 'consumer, kind and level' } };
    }
    this.sharing.set(device.member_id, input.consumer, kind, level);
    return this.sharingState(device);
  }

  /** Places worth a geofence on this person's own phone: home, then where they spend most time. */
  zones(device: DeviceRow): PhoneResult {
    const places: Array<{ id: string; lat: number; lng: number; radiusM: number; dwell: number }> = [];
    const home = this.homeFor(device.member_id);
    if (home) places.push({ id: 'home', lat: home.lat, lng: home.lng, radiusM: ZONE_RADIUS_M, dwell: Infinity });
    const visits = this.db.prepare(`
      SELECT id, lat, lng, left_at - arrived_at AS dwell FROM place_visits
      WHERE member_id = ? AND left_at >= ? ORDER BY arrived_at
    `).all(device.member_id, this.now() - 60 * 86_400_000) as Array<{ id: string; lat: number; lng: number; dwell: number }>;
    const clusters: typeof places = [];
    for (const v of visits) {
      if (home && haversineMeters(home, v) <= 2 * ZONE_RADIUS_M) continue;
      const found = clusters.find((c) => haversineMeters(c, v) <= 2 * ZONE_RADIUS_M);
      if (found) found.dwell += v.dwell;
      else clusters.push({ id: `place-${v.id}`, lat: v.lat, lng: v.lng, radiusM: ZONE_RADIUS_M, dwell: v.dwell });
    }
    // An hour in total: somewhere that matters, not a long queue once.
    places.push(...clusters.filter((c) => c.dwell >= 3_600_000).sort((a, b) => b.dwell - a.dwell));
    // iOS watches at most 20 regions per app.
    return { status: 200, body: { zones: places.slice(0, 10).map(({ dwell: _dwell, ...zone }) => zone) } };
  }

  /** Where the phone last was, the last place visit, and how many questions are left today. */
  context(agent: Agent): PhoneResult {
    const now = this.now();
    const point = this.db.prepare(`
      SELECT lat, lng, accuracy_m, recorded_at, received_at, raw_json, device_id
      FROM location_points WHERE member_id = ? ORDER BY recorded_at DESC LIMIT 1
    `).get(agent.memberId) as
      | { lat: number; lng: number; accuracy_m: number | null; recorded_at: number; received_at: number; raw_json: string | null; device_id: string }
      | undefined;
    const grant = this.sharing.effective(agent.memberId, agent.name, 'location');
    const visible = this.sharing.visibleAt(agent.memberId, grant.since);
    const extra = point?.raw_json ? safeJson(point.raw_json) : {};
    const visit = this.db.prepare(`
      SELECT lat, lng, arrived_at, left_at, place_name FROM place_visits
      WHERE member_id = ? ORDER BY left_at DESC LIMIT 1
    `).get(agent.memberId) as
      | { lat: number; lng: number; arrived_at: number; left_at: number; place_name: string | null }
      | undefined;
    const device = this.db.prepare(`
      SELECT device_id, apns_token, app_version, last_seen_at FROM phone_devices
      WHERE member_id = ? ORDER BY last_seen_at DESC LIMIT 1
    `).get(agent.memberId) as
      | { device_id: string; apns_token: string | null; app_version: string | null; last_seen_at: number }
      | undefined;
    const sentToday = this.sentToday(agent.memberId, now);
    return {
      status: 200,
      body: {
        now,
        location: point && grant.level === 'precise' && visible(point.recorded_at)
          ? {
              lat: point.lat,
              lng: point.lng,
              accuracyM: point.accuracy_m,
              recordedAt: point.recorded_at,
              ageSeconds: Math.round((now - point.recorded_at) / 1000),
              trigger: extra.t ?? null,
              visit: extra.vis ?? null,
              motion: extra.motion ?? null,
              battery: extra.batt ?? null,
              batteryState: batteryState(extra.bs),
              network: extra.conn ?? null,
            }
          : null,
        lastVisit: visit && grant.level === 'precise' && visible(visit.arrived_at) && visible(visit.left_at)
          ? { lat: visit.lat, lng: visit.lng, arrivedAt: visit.arrived_at, leftAt: visit.left_at, placeName: visit.place_name }
          : null,
        phone: device
          ? { deviceId: device.device_id, appVersion: device.app_version, lastSeenAt: device.last_seen_at, push: Boolean(device.apns_token) }
          : null,
        questions: { sentToday, dailyBudget: this.dailyBudget, remaining: Math.max(0, this.dailyBudget - sentToday) },
      },
    };
  }

  // ------------------------------------------------------------------ helpers

  private async deliver(row: PromptRow, device: PhoneDeviceRow): Promise<string> {
    if (!this.transport) return 'push_off';
    if (!device.apns_token || !device.push_public_key) return 'no_token';
    const topic = device.bundle_id ?? this.defaultTopic;
    if (!topic) return 'no_topic';
    const secret = JSON.stringify({
      v: 1,
      agent: row.agent,
      title: row.title,
      body: row.body,
      options: JSON.parse(row.options_json) as PromptOption[],
      allowText: Boolean(row.allow_text),
      requireUnlock: Boolean(row.require_unlock),
      placeLabel: row.place_label,
      expiresAt: row.expires_at,
    });
    const sealed = sealForDevice(secret, Buffer.from(device.push_public_key, 'base64'), row.id);
    const result = await this.transport({
      token: device.apns_token,
      env: device.apns_env ?? 'production',
      topic,
      pushType: 'alert',
      priority: 10,
      collapseId: row.id.slice(0, 64),
      expiresAt: row.expires_at,
      payload: {
        aps: {
          // What shows if the phone cannot decrypt (the extension did not run).
          alert: { title: capitalise(row.agent), body: 'Has a question for you. Open to answer.' },
          'mutable-content': 1,
          category: 'oe.prompt',
          sound: 'default',
          'thread-id': `prompts.${row.agent}`,
          'interruption-level': row.priority === 'time-sensitive' ? 'time-sensitive' : 'active',
        },
        oe: { v: 1, id: row.id, ...sealed },
      },
    });
    if (result.ok) return 'sent';
    if (result.status === 410 || result.reason === 'BadDeviceToken' || result.reason === 'Unregistered') {
      this.db.prepare('UPDATE phone_devices SET apns_token = NULL WHERE device_id = ?').run(device.device_id);
    }
    logger.warn('Phone push failed', { status: result.status, reason: result.reason });
    return `failed:${result.reason ?? result.status}`.slice(0, 64);
  }

  private targetDevice(memberId: string, deviceId: string | null): PhoneDeviceRow | null {
    const row = deviceId
      ? this.db.prepare('SELECT * FROM phone_devices WHERE member_id = ? AND device_id = ?').get(memberId, deviceId)
      : this.db.prepare(`
          SELECT * FROM phone_devices WHERE member_id = ? AND apns_token IS NOT NULL
          ORDER BY last_seen_at DESC LIMIT 1
        `).get(memberId);
    return (row as PhoneDeviceRow | undefined) ?? null;
  }

  private currentPlace(memberId: string, now: number): { lat: number; lng: number } | null {
    const point = this.db.prepare(`
      SELECT lat, lng, recorded_at FROM location_points WHERE member_id = ? ORDER BY recorded_at DESC LIMIT 1
    `).get(memberId) as { lat: number; lng: number; recorded_at: number } | undefined;
    if (!point || now - point.recorded_at > CURRENT_LOCATION_MAX_AGE_MS) return null;
    return { lat: point.lat, lng: point.lng };
  }

  private isQuiet(memberId: string, place: { lat: number; lng: number }): boolean {
    const rows = this.db.prepare('SELECT lat, lng, radius_m FROM phone_quiet_places WHERE member_id = ?')
      .all(memberId) as Array<{ lat: number; lng: number; radius_m: number }>;
    return rows.some((row) => haversineMeters(row, place) <= row.radius_m);
  }

  private addQuietPlace(row: PromptRow, now: number): void {
    const place = row.place_lat != null && row.place_lng != null
      ? { lat: row.place_lat, lng: row.place_lng }
      : this.currentPlace(row.member_id, now);
    if (!place) return;
    this.db.prepare(`
      INSERT INTO phone_quiet_places (id, household_id, member_id, lat, lng, radius_m, label, prompt_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      crypto.randomBytes(8).toString('hex'), row.household_id, row.member_id, place.lat, place.lng,
      QUIET_PLACE_RADIUS_M, row.place_label, row.id, now,
    );
  }

  /**
   * Questions asked since local midnight. Every one counts, pushed or not: the app lists open
   * questions whether or not the push got through, and counting rows (inserted before the push
   * is awaited) keeps parallel requests from all passing the check.
   */
  private sentToday(memberId: string, now: number): number {
    const offset = this.tzOffsetMinutes * 60_000;
    const dayStart = Math.floor((now + offset) / 86_400_000) * 86_400_000 - offset;
    const row = this.db.prepare(`
      SELECT COUNT(*) AS n FROM phone_prompts
      WHERE member_id = ? AND created_at >= ?
    `).get(memberId, dayStart) as { n: number };
    return row.n;
  }

  private expireDue(): void {
    const now = this.now();
    this.db.prepare(`
      UPDATE phone_prompts SET status = 'expired', updated_at = ?
      WHERE status = 'pending' AND expires_at <= ?
    `).run(now, now);
  }

  private touch(deviceId: string): void {
    this.db.prepare('UPDATE phone_devices SET last_seen_at = ? WHERE device_id = ?').run(this.now(), deviceId);
  }

  private overLimit(key: string, max: number): boolean {
    const now = this.now();
    const hits = (this.hits.get(key) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
    const over = hits.length >= max;
    if (!over) hits.push(now);
    this.hits.set(key, hits);
    return over;
  }
}

interface PromptInput {
  title: string | null;
  body: string;
  options: PromptOption[];
  allowText: boolean;
  requireUnlock: boolean;
  priority: 'normal' | 'time-sensitive';
  place: { lat: number; lng: number; label: string | null } | null;
  expiresInMinutes: number;
  dedupeKey: string | null;
  device: string | null;
}

export function parsePromptInput(input: Record<string, unknown>): PromptInput | string {
  const body = typeof input.body === 'string' ? input.body.trim() : '';
  if (!body) return 'body is required';
  if (body.length > PROMPT_BODY_MAX) return `body is longer than ${PROMPT_BODY_MAX} characters`;
  let title: string | null = null;
  if (input.title != null) {
    if (typeof input.title !== 'string') return 'title must be text';
    title = input.title.trim() || null;
    if (title && title.length > PROMPT_TITLE_MAX) return `title is longer than ${PROMPT_TITLE_MAX} characters`;
  }
  const rawOptions = input.options ?? [];
  if (!Array.isArray(rawOptions)) return 'options must be a list';
  if (rawOptions.length > PROMPT_OPTION_MAX) return `at most ${PROMPT_OPTION_MAX} options`;
  const options: PromptOption[] = [];
  for (const raw of rawOptions) {
    const item = asObject(raw);
    const id = typeof item?.id === 'string' ? item.id : '';
    const label = typeof item?.label === 'string' ? item.label.trim() : '';
    if (!OPTION_ID.test(id)) return 'option id must be 1-24 of a-z, 0-9, _ or -';
    if (!label || label.length > PROMPT_OPTION_LABEL_MAX) return `option label must be 1-${PROMPT_OPTION_LABEL_MAX} characters`;
    if (options.some((existing) => existing.id === id)) return 'option ids must differ';
    options.push({ id, label });
  }
  const allowText = input.allowText === true;
  if (options.length === 0 && !allowText) return 'give options, allowText, or both';
  const priority = input.priority === 'time-sensitive' ? 'time-sensitive' : 'normal';
  if (input.priority != null && input.priority !== 'normal' && input.priority !== 'time-sensitive') {
    return 'priority must be normal or time-sensitive';
  }
  let place: PromptInput['place'] = null;
  if (input.place != null) {
    const raw = asObject(input.place);
    const lat = Number(raw?.lat);
    const lng = Number(raw?.lng);
    if (!raw || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return 'place needs lat and lng';
    }
    const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 60) || null : null;
    place = { lat, lng, label };
  }
  let expiresInMinutes = DEFAULT_EXPIRY_MIN;
  if (input.expiresInMinutes != null) {
    const value = Number(input.expiresInMinutes);
    if (!Number.isInteger(value) || value < 5 || value > 24 * 60) return 'expiresInMinutes must be 5-1440';
    expiresInMinutes = value;
  }
  let dedupeKey: string | null = null;
  if (input.dedupeKey != null) {
    if (typeof input.dedupeKey !== 'string' || !input.dedupeKey || input.dedupeKey.length > 120) {
      return 'dedupeKey must be 1-120 characters';
    }
    dedupeKey = input.dedupeKey;
  }
  const device = typeof input.device === 'string' && input.device ? input.device : null;
  return {
    title, body, options, allowText, requireUnlock: input.requireUnlock === true, priority, place,
    expiresInMinutes, dedupeKey, device,
  };
}

/** The person's own phone writing their own training, under the name their other switches use. */
function phoneWriter(device: DeviceRow) {
  return { name: 'companion', memberId: device.member_id, householdId: device.household_id, scopes: new Set(['fitness-write' as const]), promptAgents: new Set<string>() };
}

function phoneView(row: PromptRow): Record<string, unknown> {
  return {
    id: row.id,
    agent: row.agent,
    title: row.title,
    body: row.body,
    options: JSON.parse(row.options_json) as PromptOption[],
    allowText: Boolean(row.allow_text),
    requireUnlock: Boolean(row.require_unlock),
    placeLabel: row.place_label,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    answer: answerView(row),
  };
}

function agentView(row: PromptRow): Record<string, unknown> {
  return { ...phoneView(row), device: row.device_id, delivery: row.delivery, updatedAt: row.updated_at, dedupeKey: row.dedupe_key };
}

function answerView(row: PromptRow): Record<string, unknown> | null {
  if (!row.answer_kind) return null;
  const options = JSON.parse(row.options_json) as PromptOption[];
  return {
    kind: row.answer_kind,
    option: row.answer_option,
    optionLabel: options.find((item) => item.id === row.answer_option)?.label ?? null,
    text: row.answer_text,
    at: row.answered_at,
  };
}

function batteryState(value: unknown): string | null {
  // OwnTracks `bs`: 0 unknown, 1 unplugged, 2 charging, 3 full.
  return ({ 1: 'unplugged', 2: 'charging', 3: 'full' } as Record<number, string>)[Number(value)] ?? null;
}

function digest(value: string): Buffer {
  return crypto.createHash('sha256').update(value).digest();
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function safeJson(raw: string): Record<string, unknown> {
  try {
    return asObject(JSON.parse(raw)) ?? {};
  } catch {
    return {};
  }
}

function capitalise(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function bad(error: string): PhoneResult {
  return { status: 400, body: { error } };
}
