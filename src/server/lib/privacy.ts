import type Database from 'better-sqlite3';
import { resolveCurrentMember, type MemberRow } from './member-identity.js';

/**
 * Financial data in a household belongs to the owner until the owner shares it with another
 * household member. Sharing is stored in sharing_grants under kind `finance` with the owner as
 * member_id and the other member as consumer. Absent a grant, a non-owner sees nothing.
 */
export interface HouseholdAccess {
  member: MemberRow | null;
  ownerId: string | null;
  isOwner: boolean;
  canViewFinance: boolean;
}

const FINANCE_PREFIXES = [
  '/api/cfo',
  '/api/accounts',
  '/api/transactions',
  '/api/envelopes',
  '/api/budget',
  '/api/transfers',
  '/api/review',
  '/api/review-queue',
  '/api/pipeline',
  '/api/process-observations',
  '/api/reconcile',
  '/api/import',
  '/api/orders/status',
  '/api/context/links',
  '/api/connections/sms',
];

const OWNER_ONLY_PREFIXES = [
  '/api/household/export',
  '/api/household/delete',
  '/api/household/sharing',
  '/api/connections/mail-poll',
];

function matchesPrefix(path: string, prefixes: string[]): boolean {
  return prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

export function isFinancePath(path: string): boolean {
  return matchesPrefix(path, FINANCE_PREFIXES);
}

export function isOwnerOnlyPath(path: string): boolean {
  return matchesPrefix(path, OWNER_ONLY_PREFIXES);
}

/** The household owner is the member with role 'owner'; if none is marked, the earliest member. */
export function ownerOfHousehold(db: Database.Database, householdId: string): MemberRow | null {
  const row = db.prepare(
    `SELECT id, name, COALESCE(email, '') as email
     FROM household_members WHERE household_id = ? AND role = 'owner'
     ORDER BY created_at, id LIMIT 1`,
  ).get(householdId) as MemberRow | undefined;
  if (row) return row;
  const first = db.prepare(
    `SELECT id, name, COALESCE(email, '') as email
     FROM household_members WHERE household_id = ?
     ORDER BY created_at, id LIMIT 1`,
  ).get(householdId) as MemberRow | undefined;
  return first ?? null;
}

export function financeSharedWith(db: Database.Database, householdId: string, viewerId: string): boolean {
  const owner = ownerOfHousehold(db, householdId);
  if (!owner) return false;
  if (owner.id === viewerId) return true;
  const row = db.prepare(
    "SELECT level FROM sharing_grants WHERE member_id = ? AND consumer = ? AND kind = 'finance'",
  ).get(owner.id, viewerId) as { level: string } | undefined;
  return row?.level === 'on';
}

export function setFinanceShared(
  db: Database.Database,
  householdId: string,
  viewerId: string,
  shared: boolean,
  now: number = Date.now(),
): boolean {
  const owner = ownerOfHousehold(db, householdId);
  if (!owner || viewerId === owner.id) return false;
  const target = db.prepare(
    'SELECT id FROM household_members WHERE household_id = ? AND id = ?',
  ).get(householdId, viewerId) as { id: string } | undefined;
  if (!target) return false;
  const existing = db.prepare(
    "SELECT level, since FROM sharing_grants WHERE member_id = ? AND consumer = ? AND kind = 'finance'",
  ).get(owner.id, viewerId) as { level: string; since: number } | undefined;
  const level = shared ? 'on' : 'off';
  const since = shared && existing?.level !== 'on' ? now : existing?.since ?? now;
  db.prepare(`
    INSERT INTO sharing_grants (member_id, consumer, kind, level, since, updated_at)
    VALUES (?, ?, 'finance', ?, ?, ?)
    ON CONFLICT (member_id, consumer, kind)
    DO UPDATE SET level = excluded.level, since = excluded.since, updated_at = excluded.updated_at
  `).run(owner.id, viewerId, level, since, now);
  return true;
}

export function householdAccess(
  db: Database.Database,
  householdId: string,
  authUser: string | undefined,
  allowedEmails: string[] = [],
): HouseholdAccess {
  const owner = ownerOfHousehold(db, householdId);
  if (!owner) {
    const household = db.prepare(
      'SELECT 1 as ok FROM households WHERE id = ? AND deleted_at IS NULL',
    ).get(householdId) as { ok: number } | undefined;
    if (!household) return { member: null, ownerId: null, isOwner: false, canViewFinance: false };
    // A single-user install before member rows exist: there is nobody to keep data from.
    return { member: null, ownerId: null, isOwner: true, canViewFinance: true };
  }
  const member = resolveCurrentMember(db, authUser, { allowedEmails });
  if (!member) return { member: null, ownerId: owner.id, isOwner: false, canViewFinance: false };
  const isOwner = member.id === owner.id;
  return {
    member,
    ownerId: owner.id,
    isOwner,
    canViewFinance: isOwner || financeSharedWith(db, householdId, member.id),
  };
}
