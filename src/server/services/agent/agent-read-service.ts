import crypto from 'crypto';
import fs from 'fs';
import type Database from 'better-sqlite3';
import { logger } from '../../lib/logger.js';
import { householdIdForMember } from '../../lib/member-identity.js';
import { DEFAULT_HOUSEHOLD_ID } from '../../lib/tenancy.js';
import { z } from 'zod';
import { BudgetError, BudgetService } from '../budget-service.js';
import { CfoService } from '../cfo-service.js';
import { financeSharedWith } from '../../lib/privacy.js';
import { haversineMeters } from '../context/place-visits.js';
import { HOME_RADIUS_M, TRAVEL_RADIUS_M, isFresh, presenceFrom } from '../personal/presence.js';
import { ObservationService } from '../personal/observations.js';
import { SharingService } from '../personal/sharing.js';
import { acceptPlan, assistedExercises, changeSession, parseSessionChange } from '../personal/coach.js';
import { today } from '../personal/today.js';
import { DEFAULT_TZ_OFFSET_MIN } from '../phone/phone-service.js';

/**
 * Access for assistants (bots), separate from the web login and from the phone routes.
 *
 * `AGENT_READ_TOKENS=name:memberSlug:scope+scope:sha256hex[:asker+asker]`, comma-separated. The bot
 * sends `Authorization: Bearer oer.<name>.<secret>`; the server stores only sha256 of that whole
 * string, so the env file on the server never holds a usable token. Mint one with
 * `node scripts/mint-agent-token.mjs <name> <member> <scopes> [asker+asker]`.
 *
 * `asker+asker` lists the phone agents (the `<name>` in `PHONE_AGENTS` / `agent.<name>.<secret>`)
 * whose answered questions this token may read in the feed. Read-token names and phone agent names
 * are separate namespaces, so this is never inferred from the token name. Left out, the token sees
 * no answered questions.
 *
 * `AGENT_READ_TOKENS_FILE` names a file of the same entries, one a line (`#` starts a comment). It is read again
 * whenever it changes, so removing a line ends that reader at its next request, without a restart. Replace it
 * by renaming a new file over it, in a mounted folder: a single mounted file keeps pointing at the old one.
 *
 * Scopes:
 * - `presence`: home / away / travelling / unknown, and how old that is. No coordinates, no motion.
 * - `budget`: the budget's lines, totals and what is safe to spend. No payee, income, account or proposal.
 * - `training`: sets, workouts and body metrics by day. No gym, clock time, note or source, which show places.
 * - `location`: the last point (coordinates, battery, motion) and recent place visits.
 * - `finance`: recent transactions, envelopes, the budget and the CFO snapshot (cfo-service.ts). It may also
 *   propose budget amounts, which change nothing until a person accepts them.
 * - `shared-finance`: only the household's shared money, as `AGENT_SHARED_FINANCE` defines it (see
 *   `parseSharedRules`): transactions on shared accounts, in shared categories or envelopes, or to and from
 *   named people, and only the shared envelopes. Empty rules (the default) share nothing. For an assistant
 *   that answers someone the owner shares a household with, never his own accounts or spending.
 * - `events`: the change feed (arrivals, departures, sampled points, answered questions, logged
 *   training) for a durable log such as Switchboard. Carries coordinates, so it implies `location`.
 * - `fitness`: training sets, workouts, body metrics, the athlete profile and plan
 *   (fitness-service.ts). `fitness-write` also writes them.
 * - `weigh-in`: may only add a body weight from the home scale. Reads nothing back, not even that weight.
 */

export const AGENT_SCOPES = [
  'presence', 'location', 'finance', 'shared-finance', 'budget', 'events', 'training', 'fitness', 'fitness-write', 'weigh-in',
] as const;
export type AgentScope = (typeof AGENT_SCOPES)[number];

const budgetProposal = z.object({
  reason: z.string().trim().min(1).max(300),
  changes: z.array(z.object({ id: z.string().max(64), monthlyCents: z.number().int().min(0).max(1e9) })).min(1).max(20),
});
const weighInBody = z.object({
  kg: z.number().min(20).max(300),
  at: z.number().int(),
  /** The person said it was them. */
  mine: z.boolean().optional(),
});
/** A scale says no name. Without the person's word, only a weight this close to their last recent one is theirs. */
const WEIGH_IN_MARGIN_KG = 3;
const WEIGH_IN_RECENT_MS = 60 * 86_400_000;
const WEIGH_IN_LATE_MS = 86_400_000;
const AGENT_NAME = /^[a-z][a-z0-9-]{0,23}$/;
const TOKEN_PREFIX = 'oer';
const AUTH_FAILURE_MAX = 20;
const RATE_WINDOW_MS = 60_000;

export { HOME_RADIUS_M, TRAVEL_RADIUS_M };
/** The feed keeps the first point of each window, plus every arrival, departure and motion change. */
export const POINT_SAMPLE_MS = 15 * 60_000;
export const EVENTS_PAGE_MAX = 500;

/**
 * What counts as shared money (`AGENT_SHARED_FINANCE`), comma-separated rules, decided by the owner, never per
 * transaction:
 * - `account:<name>`: every transaction on that account (a joint account or card), by account name or alias;
 * - `category:<prefix>`: every transaction whose category is the prefix or under it (`expenses.housing`);
 * - `envelope-owner:<owner>`: every transaction in an envelope with that owner (`shared`), and those envelopes;
 * - `counterparty:<word>`: transfers whose merchant text names that person (transfers between the couple).
 */
export interface SharedRules {
  accounts: string[];
  categories: string[];
  envelopeOwners: string[];
  counterparties: string[];
}

export function parseSharedRules(raw: string | undefined): SharedRules {
  const rules: SharedRules = { accounts: [], categories: [], envelopeOwners: [], counterparties: [] };
  for (const part of (raw || '').split(',').map((item) => item.trim()).filter(Boolean)) {
    const at = part.indexOf(':');
    const kind = at > 0 ? part.slice(0, at) : '';
    const value = at > 0 ? part.slice(at + 1).trim() : '';
    if (!value) {
      logger.warn('Shared finance rule skipped: expected kind:value', { rule: part });
      continue;
    }
    if (kind === 'account') rules.accounts.push(value.toLowerCase());
    else if (kind === 'category') rules.categories.push(value.toLowerCase());
    else if (kind === 'envelope-owner') rules.envelopeOwners.push(value.toLowerCase());
    else if (kind === 'counterparty') rules.counterparties.push(value.toLowerCase());
    else logger.warn('Shared finance rule skipped: unknown kind', { rule: part });
  }
  return rules;
}

/** The SQL condition (and its arguments) for a shared transaction `t` with account `a` and envelope `e`. */
function sharedSql(rules: SharedRules): { sql: string; args: string[] } {
  const conds: string[] = [];
  const args: string[] = [];
  for (const name of rules.accounts) {
    // Aliases are a JSON array of strings; match one exactly.
    conds.push("(lower(a.name) = ? OR EXISTS (SELECT 1 FROM json_each(a.aliases) j WHERE lower(j.value) = ?))");
    args.push(name, name);
  }
  for (const prefix of rules.categories) {
    conds.push("(lower(t.category) = ? OR substr(lower(t.category), 1, ?) = ?)");
    args.push(prefix, String(prefix.length + 1), `${prefix}.`);
  }
  for (const owner of rules.envelopeOwners) {
    conds.push('lower(e.owner) = ?');
    args.push(owner);
  }
  for (const word of rules.counterparties) {
    conds.push("(t.category = 'transfer' OR t.category IS NULL OR t.category = '') AND instr(lower(t.merchant_text), ?) > 0");
    args.push(word);
  }
  return conds.length ? { sql: `(${conds.join(' OR ')})`, args } : { sql: '0', args: [] };
}

export interface ReadAgent {
  name: string;
  memberId: string;
  householdId: string;
  scopes: Set<AgentScope>;
  /** Phone agents whose answered questions this token may read. Empty: none. */
  promptAgents: Set<string>;
}

export interface ReadResult {
  status: number;
  body: Record<string, unknown> | null;
}

interface PointRow {
  id: string;
  lat: number;
  lng: number;
  accuracy_m: number | null;
  recorded_at: number;
  received_at: number;
  raw_json: string | null;
}

interface VisitRow {
  lat: number;
  lng: number;
  arrived_at: number;
  left_at: number;
  place_name: string | null;
}

export interface FeedEvent {
  cursor: string;
  id: string;
  kind: 'location.arrived' | 'location.left' | 'location.point' | 'phone.answer' | 'fitness.set' | 'fitness.workout';
  at: number;
  recordedAt: number;
  data: Record<string, unknown>;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function safeJson(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** `<at>.<kind order>.<id>`: the feed is ordered by (at, kind, id), so this resumes exactly. */
export function encodeCursor(at: number, kindOrder: number, id: string): string {
  return `${at}.${kindOrder}.${id}`;
}

export function decodeCursor(raw: string | undefined): { at: number; kind: number; id: string } {
  if (!raw) return { at: 0, kind: 0, id: '' };
  const match = raw.match(/^(\d{1,16})\.(\d)\.([A-Za-z0-9_-]{0,64})$/);
  if (!match) return { at: -1, kind: 0, id: '' };
  return { at: Number(match[1]), kind: Number(match[2]), id: match[3]! };
}

interface AgentEntry {
  agent: Omit<ReadAgent, 'householdId'>;
  digest: Buffer;
}

function agentEntry(name: string, memberId: string, scopes: AgentScope[], sha256hex: string, promptAgents: string[]): AgentEntry {
  return {
    agent: { name, memberId, scopes: new Set(scopes), promptAgents: new Set(promptAgents) },
    digest: Buffer.from(sha256hex, 'hex'),
  };
}

export class AgentReadService {
  private agents = new Map<string, AgentEntry>();
  /** Readers from `AGENT_READ_TOKENS_FILE`, replaced as a whole when the file changes. */
  private fileAgents = new Map<string, AgentEntry>();
  private tokensFile: { path: string; seen: string } | null = null;
  private failures: number[] = [];
  private shared: SharedRules = parseSharedRules('');

  readonly sharing: SharingService;

  constructor(
    private db: Database.Database,
    private now: () => number = Date.now,
    private home: { lat: number; lng: number } | null = null,
  ) {
    this.sharing = new SharingService(db, now);
  }

  /** The names of the tokens that read one member's data, with their scopes. */
  consumersFor(memberId: string): Array<{ name: string; scopes: AgentScope[] }> {
    this.refreshFile();
    return [...this.agents.values(), ...this.fileAgents.values()].filter((e) => e.agent.memberId === memberId)
      .map((e) => ({ name: e.agent.name, scopes: [...e.agent.scopes].sort() }));
  }

  /** The newest point this reader may see. */
  private sharedPoint(memberId: string, since: number): PointRow | undefined {
    const visible = this.sharing.visibleAt(memberId, since);
    const rows = this.db.prepare(`
      SELECT id, lat, lng, accuracy_m, recorded_at, received_at, raw_json
      FROM location_points WHERE member_id = ? AND recorded_at >= ? ORDER BY recorded_at DESC LIMIT 2000
    `).all(memberId, since) as PointRow[];
    return rows.find((row) => visible(row.recorded_at));
  }

  observations(agent: ReadAgent, query: { kind?: string; since?: string; limit?: string }): ReadResult {
    if (!agent.scopes.has('fitness') && !agent.scopes.has('fitness-write')) return { status: 403, body: { error: 'scope' } };
    const grant = this.sharing.effective(agent.memberId, agent.name, 'health');
    if (grant.level === 'off') return { status: 403, body: { error: 'not_shared' } };
    const observations = new ObservationService(this.db, this.now).read(
      agent.memberId,
      { kind: query.kind, since: query.since ? Number(query.since) || 0 : undefined, limit: Number(query.limit) || undefined },
      this.sharing.visibleAt(agent.memberId, grant.since),
    );
    return { status: 200, body: { now: this.now(), observations } };
  }

  coach(agent: ReadAgent): ReadResult {
    if (!agent.scopes.has('fitness') && !agent.scopes.has('fitness-write')) return { status: 403, body: { error: 'scope' } };
    const day = today({
      db: this.db, sharing: this.sharing, now: this.now(), tzOffsetMinutes: DEFAULT_TZ_OFFSET_MIN,
      homeFor: () => null, money: () => null,
    }, agent.memberId, agent.householdId);
    return { status: 200, body: { now: day.now, coach: day.coach, sleepMinutes: day.body.sleepMinutes, restingHeartRate: day.body.restingHeartRate } };
  }

  /** The assistant records the person's plain yes to a proposed week. */
  acceptPlan(agent: ReadAgent, body: unknown): ReadResult {
    if (!agent.scopes.has('fitness-write')) return { status: 403, body: { error: 'scope' } };
    const id = (body as { id?: unknown } | null)?.id;
    if (typeof id !== 'string') return { status: 400, body: { error: 'id' } };
    return acceptPlan(this.db, agent, id, agent.name, this.now(), DEFAULT_TZ_OFFSET_MIN) === 'accepted'
      ? { status: 200, body: { accepted: true } }
      : { status: 409, body: { error: 'stale' } };
  }

  /** A reading from the home scale. One that may be someone else's is not kept: the caller asks and sends it again. */
  weighIn(agent: ReadAgent, body: unknown): ReadResult {
    if (!agent.scopes.has('weigh-in')) return { status: 403, body: { error: 'scope' } };
    const reading = weighInBody.safeParse(body);
    const now = this.now();
    if (!reading.success || reading.data.at > now + 60_000 || reading.data.at < now - WEIGH_IN_LATE_MS) {
      return { status: 400, body: { error: 'kg, at (within the last day) and optionally mine' } };
    }
    const { kg, at, mine } = reading.data;
    if (!mine) {
      const last = this.db.prepare(`
        SELECT value FROM fitness_body_metrics
        WHERE member_id = ? AND metric = 'weight' AND unit = 'kg' AND measured_at BETWEEN ? AND ?
        ORDER BY measured_at DESC LIMIT 1
      `).get(agent.memberId, at - WEIGH_IN_RECENT_MS, at) as { value: number } | undefined;
      if (!last || Math.abs(last.value - kg) > WEIGH_IN_MARGIN_KG) return { status: 200, body: { saved: false, reason: 'whose' } };
    }
    const sample = { key: String(at), kind: 'body_mass', value: kg, unit: 'kg', start: at, source: 'home-scale' };
    new ObservationService(this.db, this.now).ingest(agent, [sample]);
    return { status: 200, body: { saved: true } };
  }

  /** The same changes the person can make on their phone or watch, when they ask the assistant to. */
  changeSession(agent: ReadAgent, body: unknown): ReadResult {
    if (!agent.scopes.has('fitness-write')) return { status: 403, body: { error: 'scope' } };
    const change = parseSessionChange(body);
    if (!change) return { status: 400, body: { error: 'date and one of swap, ease or moveTo' } };
    const result = changeSession(this.db, agent, change, agent.name, this.now(), DEFAULT_TZ_OFFSET_MIN);
    return result === 'changed' ? { status: 200, body: { changed: true } } : { status: 409, body: { error: result } };
  }

  static homeFromEnv(env: NodeJS.ProcessEnv = process.env): { lat: number; lng: number } | null {
    const [lat, lng] = (env.AGENT_HOME || '').split(',').map((part) => Number(part.trim()));
    if (lat === undefined || lng === undefined || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    return { lat, lng };
  }

  /** What `shared-finance` reads (`AGENT_SHARED_FINANCE`, see `parseSharedRules`). */
  setSharedRules(rules: SharedRules): void {
    this.shared = rules;
  }

  bootstrapFromEnv(env: NodeJS.ProcessEnv = process.env): void {
    this.shared = parseSharedRules(env.AGENT_SHARED_FINANCE);
    for (const [name, entry] of this.parseEntries((env.AGENT_READ_TOKENS || '').split(','))) this.agents.set(name, entry);
    this.tokensFile = env.AGENT_READ_TOKENS_FILE ? { path: env.AGENT_READ_TOKENS_FILE, seen: '' } : null;
    this.refreshFile();
  }

  /** Reads the file again when it changed. One that cannot be read lets none of its readers in. */
  private refreshFile(): void {
    const file = this.tokensFile;
    if (!file) return;
    try {
      const stat = fs.statSync(file.path, { bigint: true });
      const seen = `${stat.ino}.${stat.size}.${stat.mtimeNs}.${stat.ctimeNs}`;
      if (seen === file.seen) return;
      const lines = fs.readFileSync(file.path, 'utf8').split('\n').map((line) => line.replace(/#.*/, ''));
      const next = this.parseEntries(lines);
      for (const name of next.keys()) {
        if (!this.agents.has(name)) continue;
        next.delete(name);
        logger.warn('Agent read tokens file: name already in AGENT_READ_TOKENS, entry skipped', { name });
      }
      this.fileAgents = next;
      file.seen = seen;
      logger.info('Agent read tokens file loaded', { readers: [...next.keys()] });
    } catch (error) {
      this.fileAgents = new Map();
      const code = (error as NodeJS.ErrnoException).code ?? 'unreadable';
      if (file.seen !== code) logger.warn('Agent read tokens file unreadable: its readers are refused', { code });
      file.seen = code;
    }
  }

  private parseEntries(parts: string[]): Map<string, AgentEntry> {
    const entries = new Map<string, AgentEntry>();
    for (const part of parts.map((item) => item.trim()).filter(Boolean)) {
      const [name, memberSlug, scopeList, hash, askerList, ...extra] = part.split(':');
      if (!name || !memberSlug || !scopeList || !hash || !AGENT_NAME.test(name) || !/^[0-9a-f]{64}$/.test(hash)
        || extra.length > 0) {
        logger.warn('Agent read token skipped: expected name:memberSlug:scope+scope:sha256hex[:asker+asker]');
        continue;
      }
      const promptAgents: string[] = [];
      for (const asker of (askerList || '').split('+').filter(Boolean)) {
        if (AGENT_NAME.test(asker)) promptAgents.push(asker);
        else logger.warn('Agent read token: invalid phone agent name ignored', { name });
      }
      const scopes = new Set<AgentScope>();
      for (const scope of scopeList.split('+')) {
        if ((AGENT_SCOPES as readonly string[]).includes(scope)) scopes.add(scope as AgentScope);
        else logger.warn('Agent read token: unknown scope ignored', { name, scope });
      }
      const member = this.db.prepare(
        'SELECT id FROM household_members WHERE id = ? OR lower(name) = lower(?)',
      ).get(memberSlug, memberSlug) as { id: string } | undefined;
      if (!member) {
        logger.warn('Agent read token skipped: unknown household member', { name });
        continue;
      }
      entries.set(name, agentEntry(name, member.id, [...scopes], hash, promptAgents));
    }
    return entries;
  }

  addAgent(name: string, memberId: string, scopes: AgentScope[], sha256hex: string, promptAgents: string[] = []): void {
    this.agents.set(name, agentEntry(name, memberId, scopes, sha256hex, promptAgents));
  }

  /**
   * Token form `oer.<name>.<secret>`. Only failures are throttled: strangers guessing must not lock out the
   * readers whose token is right.
   */
  authenticate(authorization: string | null | undefined): ReadAgent | 'throttled' | null {
    this.refreshFile();
    if (this.agents.size === 0 && this.fileAgents.size === 0) return null;
    const match = (authorization || '').match(/^Bearer\s+(oer)\.([a-z][a-z0-9-]{0,23})\.(\S{24,200})$/i);
    const entry = match && match[1]!.toLowerCase() === TOKEN_PREFIX
      ? this.agents.get(match[2]!) ?? this.fileAgents.get(match[2]!) : undefined;
    const presented = Buffer.from(sha256Hex(`${TOKEN_PREFIX}.${match?.[2] ?? ''}.${match?.[3] ?? ''}`), 'hex');
    if (!entry || !crypto.timingSafeEqual(presented, entry.digest)) {
      const now = this.now();
      this.failures = this.failures.filter((at) => now - at < RATE_WINDOW_MS);
      if (this.failures.length >= AUTH_FAILURE_MAX) return 'throttled';
      this.failures.push(now);
      return null;
    }
    const householdId = householdIdForMember(this.db, entry.agent.memberId) ?? DEFAULT_HOUSEHOLD_ID;
    return { ...entry.agent, householdId };
  }

  whoami(agent: ReadAgent): ReadResult {
    return {
      status: 200,
      body: { name: agent.name, member: agent.memberId, scopes: [...agent.scopes].sort(), promptAgents: [...agent.promptAgents].sort() },
    };
  }

  /** Home is `AGENT_HOME` when set, else the place with the most night-time dwell in 60 days. */
  homeFor(memberId: string): { lat: number; lng: number; source: 'config' | 'inferred' } | null {
    if (this.home) return { ...this.home, source: 'config' };
    const since = this.now() - 60 * 86_400_000;
    const visits = this.db.prepare(`
      SELECT lat, lng, arrived_at, left_at, place_name FROM place_visits
      WHERE member_id = ? AND left_at >= ? ORDER BY arrived_at
    `).all(memberId, since) as VisitRow[];
    const clusters: Array<{ lat: number; lng: number; dwell: number }> = [];
    for (const visit of visits) {
      const dwell = Math.max(0, visit.left_at - visit.arrived_at);
      const found = clusters.find((c) => haversineMeters(c, visit) <= HOME_RADIUS_M);
      if (found) found.dwell += dwell;
      else clusters.push({ lat: visit.lat, lng: visit.lng, dwell });
    }
    clusters.sort((a, b) => b.dwell - a.dwell);
    const best = clusters[0];
    // A home needs at least a night's worth of time there.
    if (!best || best.dwell < 6 * 3_600_000) return null;
    return { lat: best.lat, lng: best.lng, source: 'inferred' };
  }

  presence(agent: ReadAgent): ReadResult {
    if (!agent.scopes.has('presence') && !agent.scopes.has('location')) return { status: 403, body: { error: 'scope' } };
    const now = this.now();
    const grant = this.sharing.effective(agent.memberId, agent.name, 'location');
    if (grant.level === 'off') {
      const reason = this.sharing.paused(agent.memberId) ? 'paused' : 'not shared';
      return { status: 200, body: { now, state: 'unknown', reason, lastSeenAt: null, ageSeconds: null, motion: null } };
    }
    const point = this.sharedPoint(agent.memberId, grant.since);
    const home = this.homeFor(agent.memberId);
    const { state, reason: why } = presenceFrom(this.db, agent.memberId, point, home, now);
    const reason = {
      'no-location': 'no location yet',
      stale: `no location for ${Math.round((now - (point?.recorded_at ?? now)) / 3_600_000)} hours`,
      'no-home': 'home not known yet',
      ok: home?.source === 'config' ? 'distance from AGENT_HOME' : 'distance from the most visited place',
    }[why];
    const extra = safeJson(point?.raw_json ?? null);
    return {
      status: 200,
      body: {
        now,
        state,
        reason,
        lastSeenAt: point?.recorded_at ?? null,
        ageSeconds: point ? Math.round((now - point.recorded_at) / 1000) : null,
        motion: grant.level === 'precise' && agent.scopes.has('location') ? extra.motion ?? null : null,
      },
    };
  }

  location(agent: ReadAgent, query: { hours?: string }): ReadResult {
    if (!agent.scopes.has('location') && !agent.scopes.has('events')) return { status: 403, body: { error: 'scope' } };
    const now = this.now();
    const hours = clampInt(query.hours, 24, 1, 24 * 14);
    const grant = this.sharing.effective(agent.memberId, agent.name, 'location');
    if (grant.level !== 'precise') return { status: 403, body: { error: 'not_shared' } };
    const visible = this.sharing.visibleAt(agent.memberId, grant.since);
    const point = this.sharedPoint(agent.memberId, grant.since);
    const extra = safeJson(point?.raw_json ?? null);
    const visits = this.db.prepare(`
      SELECT lat, lng, arrived_at, left_at, place_name FROM place_visits
      WHERE member_id = ? AND left_at >= ? ORDER BY arrived_at DESC LIMIT 50
    `).all(agent.memberId, now - hours * 3_600_000) as VisitRow[];
    const shared = visits.filter((v) => visible(v.arrived_at) && visible(v.left_at));
    return {
      status: 200,
      body: {
        now,
        location: point
          ? {
              lat: point.lat,
              lng: point.lng,
              accuracyM: point.accuracy_m,
              recordedAt: point.recorded_at,
              ageSeconds: Math.round((now - point.recorded_at) / 1000),
              // False once the point is too old to say where the person is now.
              fresh: isFresh(this.db, agent.memberId, point, now),
              motion: extra.motion ?? null,
              battery: extra.batt ?? null,
              network: extra.conn ?? null,
            }
          : null,
        visits: shared.map((v) => ({
          lat: v.lat, lng: v.lng, arrivedAt: v.arrived_at, leftAt: v.left_at, placeName: v.place_name,
        })),
      },
    };
  }

  /** The owner's finance is visible to the owner and, once shared, to another member of the household. */
  private canViewFinance(agent: ReadAgent): boolean {
    return financeSharedWith(this.db, agent.householdId, agent.memberId);
  }

  transactions(agent: ReadAgent, query: { days?: string; limit?: string }): ReadResult {
    if (!agent.scopes.has('finance') && !agent.scopes.has('shared-finance')) return { status: 403, body: { error: 'scope' } };
    const all = agent.scopes.has('finance') && this.canViewFinance(agent);
    if (agent.scopes.has('finance') && !all && !agent.scopes.has('shared-finance')) {
      return { status: 403, body: { error: 'not_shared' } };
    }
    const days = clampInt(query.days, 7, 1, 366);
    const limit = clampInt(query.limit, 50, 1, 500);
    // Shared only: the owner's rules decide, per account, category, envelope or counterparty; no rule, nothing.
    const only = all ? { sql: '1', args: [] as string[] } : sharedSql(this.shared);
    const rows = this.db.prepare(`
      SELECT t.id, t.timestamp, t.amount_cents, t.currency, t.fx_amount_cents, t.fx_currency,
             t.merchant_text, t.normalized_merchant, t.state, t.category, a.name AS account, e.name AS envelope
      FROM transactions t
      LEFT JOIN accounts a ON a.id = t.account_id
      LEFT JOIN envelopes e ON e.id = t.envelope_id
      WHERE t.household_id = ? AND t.timestamp >= ? AND ${only.sql}
      ORDER BY t.timestamp DESC LIMIT ?
    `).all(agent.householdId, this.now() - days * 86_400_000, ...only.args, limit) as Array<Record<string, unknown>>;
    return {
      status: 200,
      body: {
        days,
        ...(all ? {} : { shared: true }),
        transactions: rows.map((r) => ({
          id: r.id,
          at: r.timestamp,
          amountCents: r.amount_cents,
          currency: r.currency,
          fxAmountCents: r.fx_amount_cents,
          fxCurrency: r.fx_currency,
          merchant: r.normalized_merchant || r.merchant_text,
          state: r.state,
          category: r.category,
          envelope: r.envelope,
          account: r.account,
        })),
      },
    };
  }

  /** The same facts the home screen shows. Read `complete` and `missing` before quoting a figure. */
  cfo(agent: ReadAgent): ReadResult {
    return this.withFinance(agent, () => ({ status: 200, body: new CfoService(this.db, this.now).snapshot(agent.householdId) as unknown as Record<string, unknown> }));
  }

  /** The budget the person sees. `safe.cents` is an upper limit; say `partial.note` with it. */
  budget(agent: ReadAgent): ReadResult {
    if (agent.scopes.has('budget') && !agent.scopes.has('finance')) {
      if (!this.canViewFinance(agent)) return { status: 403, body: { error: 'not_shared' } };
      const { month, started, lines, totals, safe } = new BudgetService(this.db, this.now).state();
      return { status: 200, body: { month, started, lines, totals, safe } };
    }
    return this.withFinance(agent, () => ({ status: 200, body: new BudgetService(this.db, this.now).state() as unknown as Record<string, unknown> }));
  }

  /** New monthly amounts for lines in the budget. The person sees them as a proposal and decides. */
  proposeBudget(agent: ReadAgent, body: unknown): ReadResult {
    return this.withFinance(agent, () => {
      const parsed = budgetProposal.safeParse(body);
      if (!parsed.success) return { status: 400, body: { error: 'reason, and 1 to 20 changes of { id, monthlyCents }' } };
      try {
        const id = new BudgetService(this.db, this.now).propose(agent.name, parsed.data.reason, parsed.data.changes);
        return { status: 201, body: { id, status: 'waiting for the person to accept' } };
      } catch (error) {
        if (error instanceof BudgetError) return { status: error.status, body: { error: error.message } };
        throw error;
      }
    });
  }

  private withFinance(agent: ReadAgent, fn: () => ReadResult): ReadResult {
    if (!agent.scopes.has('finance')) return { status: 403, body: { error: 'scope' } };
    if (!this.canViewFinance(agent)) return { status: 403, body: { error: 'not_shared' } };
    return fn();
  }

  envelopes(agent: ReadAgent): ReadResult {
    if (!agent.scopes.has('finance') && !agent.scopes.has('shared-finance')) return { status: 403, body: { error: 'scope' } };
    const all = agent.scopes.has('finance') && this.canViewFinance(agent);
    if (agent.scopes.has('finance') && !all && !agent.scopes.has('shared-finance')) {
      return { status: 403, body: { error: 'not_shared' } };
    }
    const owners = all ? [] : this.shared.envelopeOwners;
    if (!all && owners.length === 0) return { status: 200, body: { envelopes: [], shared: true } };
    const filter = all ? '' : ` AND lower(owner) IN (${owners.map(() => '?').join(',')})`;
    const rows = this.db.prepare(
      `SELECT id, name, owner, monthly_target_cents FROM envelopes WHERE household_id = ?${filter} ORDER BY name`,
    ).all(agent.householdId, ...owners) as Array<{ id: string; name: string; owner: string | null; monthly_target_cents: number | null }>;
    return {
      status: 200,
      body: { envelopes: rows.map((r) => ({ id: r.id, name: r.name, owner: r.owner, monthlyTargetCents: r.monthly_target_cents })) },
    };
  }

  /**
   * The change feed, oldest first, after `cursor`. Ordered by when the server learned of each
   * event (points by `received_at`, answers by `answered_at`), so a late upload is still delivered.
   */
  events(agent: ReadAgent, query: { after?: string; limit?: string }): ReadResult {
    if (!agent.scopes.has('events')) return { status: 403, body: { error: 'scope' } };
    const after = decodeCursor(query.after);
    if (after.at < 0) return { status: 400, body: { error: 'cursor' } };
    const limit = clampInt(query.limit, 100, 1, EVENTS_PAGE_MAX);
    const events: FeedEvent[] = [];
    // The person's own switches. Filtered events still move the cursor, so they are never sent later.
    const location = this.sharing.effective(agent.memberId, agent.name, 'location');
    const health = this.sharing.effective(agent.memberId, agent.name, 'health');
    const locationVisible = this.sharing.visibleAt(agent.memberId, location.since);
    const healthVisible = this.sharing.visibleAt(agent.memberId, health.since);
    const allowed = (e: FeedEvent): boolean => {
      if (e.kind.startsWith('location.')) return location.level === 'precise' && locationVisible(e.recordedAt);
      if (e.kind.startsWith('fitness.')) return health.level === 'on' && healthVisible(e.recordedAt);
      if (location.level !== 'precise') e.data.place = null;
      return true;
    };

    // Points: kind order 0. Sampling drops most points, so scan further than one page.
    const pointScan = Math.min(limit * 20, 5000);
    const points = this.db.prepare(`
      SELECT id, lat, lng, accuracy_m, recorded_at, received_at, raw_json FROM location_points
      WHERE member_id = ? AND (received_at > ? OR (received_at = ? AND ? = 0 AND id > ?))
      ORDER BY received_at, id LIMIT ?
    `).all(agent.memberId, after.at, after.at, after.kind, after.id, pointScan) as PointRow[];
    const previousOf = this.db.prepare(`
      SELECT id, lat, lng, accuracy_m, recorded_at, received_at, raw_json FROM location_points
      WHERE member_id = ? AND (recorded_at < ? OR (recorded_at = ? AND id < ?))
      ORDER BY recorded_at DESC, id DESC LIMIT 1
    `);
    const placeNear = this.db.prepare(`
      SELECT place_name FROM place_visits
      WHERE member_id = ? AND place_name IS NOT NULL AND ABS(lat - ?) < 0.002 AND ABS(lng - ?) < 0.002
      ORDER BY left_at DESC LIMIT 1
    `);
    let scannedTo: { at: number; id: string } | null = null;
    for (const point of points) {
      scannedTo = { at: point.received_at, id: point.id };
      const extra = safeJson(point.raw_json);
      const vis = extra.vis === 'arr' || extra.vis === 'dep' ? extra.vis : null;
      const previous = previousOf.get(agent.memberId, point.recorded_at, point.recorded_at, point.id) as PointRow | undefined;
      const prevExtra = safeJson(previous?.raw_json ?? null);
      const motionChanged = Boolean(extra.motion) && extra.motion !== prevExtra.motion;
      const newWindow = !previous
        || Math.floor(previous.recorded_at / POINT_SAMPLE_MS) !== Math.floor(point.recorded_at / POINT_SAMPLE_MS);
      if (!vis && !motionChanged && !newWindow) continue;
      const place = (placeNear.get(agent.memberId, point.lat, point.lng) as { place_name: string } | undefined)?.place_name ?? null;
      events.push({
        cursor: encodeCursor(point.received_at, 0, point.id),
        id: `pt-${point.id}`,
        kind: vis === 'arr' ? 'location.arrived' : vis === 'dep' ? 'location.left' : 'location.point',
        at: point.received_at,
        recordedAt: point.recorded_at,
        data: {
          lat: point.lat,
          lng: point.lng,
          accuracyM: point.accuracy_m,
          place,
          motion: extra.motion ?? null,
          battery: extra.batt ?? null,
          trigger: extra.t ?? null,
        },
      });
    }

    // Answered questions: kind order 1. Only questions asked by the phone agents this token lists
    // (`promptAgents`), so one assistant does not read another's questions and answers.
    const askers = [...agent.promptAgents];
    const answers = askers.length === 0 ? [] : this.db.prepare(`
      SELECT id, agent, title, body, answered_at, answer_kind, answer_option, answer_text, options_json, place_label, created_at
      FROM phone_prompts
      WHERE member_id = ? AND agent IN (${askers.map(() => '?').join(', ')}) AND answered_at IS NOT NULL
        AND (answered_at > ? OR (answered_at = ? AND (? < 1 OR (? = 1 AND id > ?))))
      ORDER BY answered_at, id LIMIT ?
    `).all(agent.memberId, ...askers, after.at, after.at, after.kind, after.kind, after.id, limit) as Array<Record<string, unknown>>;
    for (const a of answers) {
      const options = safeJson(`{"o":${(a.options_json as string) || '[]'}}`).o as Array<{ id: string; label: string }> | undefined;
      const label = options?.find((o) => o.id === a.answer_option)?.label ?? null;
      events.push({
        cursor: encodeCursor(a.answered_at as number, 1, a.id as string),
        id: `ans-${a.id}`,
        kind: 'phone.answer',
        at: a.answered_at as number,
        recordedAt: a.answered_at as number,
        data: {
          promptId: a.id,
          askedBy: a.agent,
          title: a.title,
          question: a.body,
          place: a.place_label,
          askedAt: a.created_at,
          answer: { kind: a.answer_kind, option: a.answer_option, optionLabel: label, text: a.answer_text },
        },
      });
    }

    // Imported history is not news, so it never enters the feed.
    // Logged training: sets (kind order 2) and workouts (3), when they were written.
    const afterKind = (k: number) => `(created_at > ? OR (created_at = ? AND (? < ${k} OR (? = ${k} AND id > ?))))`;
    const sets = this.db.prepare(`
      SELECT id, created_at, performed_on, performed_at, exercise, gym, weight_kg, reps, rir, source, kind, duration_s FROM fitness_sets
      WHERE member_id = ? AND history = 0 AND ${afterKind(2)} ORDER BY created_at, id LIMIT ?
    `).all(agent.memberId, after.at, after.at, after.kind, after.kind, after.id, limit) as Array<Record<string, unknown>>;
    const assisted = assistedExercises(this.db, agent.memberId);
    for (const s of sets) {
      events.push({
        cursor: encodeCursor(s.created_at as number, 2, s.id as string),
        id: `set-${s.id}`,
        kind: 'fitness.set',
        at: s.created_at as number,
        recordedAt: (s.performed_at as number | null) ?? (s.created_at as number),
        data: {
          performedOn: s.performed_on, exercise: s.exercise, gym: s.gym, weightKg: s.weight_kg,
          reps: s.reps, rir: s.rir, source: s.source,
          // Said only when it is not the usual: help from a machine, an optional stretch, or a hold.
          ...(assisted.has(s.exercise as string) ? { load: 'assistance' } : {}),
          ...(s.kind === 'working' ? {} : { kind: s.kind }), ...(s.duration_s === null ? {} : { durationS: s.duration_s }),
        },
      });
    }
    const workouts = this.db.prepare(`
      SELECT id, created_at, started_at, ended_at, activity, gym, energy_kcal, distance_m, source FROM fitness_workouts
      WHERE member_id = ? AND ${afterKind(3)} ORDER BY created_at, id LIMIT ?
    `).all(agent.memberId, after.at, after.at, after.kind, after.kind, after.id, limit) as Array<Record<string, unknown>>;
    for (const w of workouts) {
      events.push({
        cursor: encodeCursor(w.created_at as number, 3, w.id as string),
        id: `wo-${w.id}`,
        kind: 'fitness.workout',
        at: w.created_at as number,
        recordedAt: w.started_at as number,
        data: {
          startedAt: w.started_at, endedAt: w.ended_at, activity: w.activity, gym: w.gym,
          energyKcal: w.energy_kcal, distanceM: w.distance_m, source: w.source,
        },
      });
    }

    events.sort((x, y) => compareCursor(x.cursor, y.cursor));
    // Each table was read up to `limit` rows. A table that filled its page may hold more rows
    // past its last one, so the feed is only complete up to the smallest of those edges.
    const pointEdge = points.length >= pointScan ? encodeCursor(points[points.length - 1]!.received_at, 0, points[points.length - 1]!.id) : null;
    const lastAnswer = answers[answers.length - 1];
    const answerEdge = answers.length >= limit && lastAnswer ? encodeCursor(lastAnswer.answered_at as number, 1, lastAnswer.id as string) : null;
    const lastSet = sets[sets.length - 1];
    const setEdge = sets.length >= limit && lastSet ? encodeCursor(lastSet.created_at as number, 2, lastSet.id as string) : null;
    const lastWorkout = workouts[workouts.length - 1];
    const workoutEdge = workouts.length >= limit && lastWorkout ? encodeCursor(lastWorkout.created_at as number, 3, lastWorkout.id as string) : null;
    const edges = [pointEdge, answerEdge, setEdge, workoutEdge].filter((edge): edge is string => edge !== null);
    let edge = edges.length > 0 ? edges.reduce((a, b) => (compareCursor(a, b) <= 0 ? a : b)) : null;
    let page = edge ? events.filter((e) => compareCursor(e.cursor, edge!) <= 0) : events;
    if (page.length > limit) {
      page = page.slice(0, limit);
      edge = page[page.length - 1]!.cursor;
    }
    // Without an edge everything up to now was read; points skipped by sampling still move the cursor.
    let next = edge ?? query.after ?? '';
    if (!edge) {
      for (const candidate of [page[page.length - 1]?.cursor, scannedTo ? encodeCursor(scannedTo.at, 0, scannedTo.id) : undefined]) {
        if (candidate && (!next || compareCursor(candidate, next) > 0)) next = candidate;
      }
    }
    return { status: 200, body: { events: page.filter(allowed), next, more: edge !== null } };
  }
}

export function compareCursor(a: string, b: string): number {
  const x = decodeCursor(a);
  const y = decodeCursor(b);
  if (x.at !== y.at) return x.at < y.at ? -1 : 1;
  if (x.kind !== y.kind) return x.kind < y.kind ? -1 : 1;
  return x.id < y.id ? -1 : x.id > y.id ? 1 : 0;
}
