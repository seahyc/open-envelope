import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../src/server/services/auth-service.js';
import { LocationIngestService } from '../../src/server/services/context/location-ingest.js';

const OWNER_TOKEN = `oer.mamba.${'m'.repeat(43)}`;
const PARTNER_TOKEN = `oer.spouse.${'s'.repeat(43)}`;
const SHARED_TOKEN = `oer.shared.${'h'.repeat(43)}`;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const FINANCE_READS = [
  '/api/cfo',
  '/api/accounts',
  '/api/transactions',
  '/api/envelopes',
  '/api/budget',
  '/api/review',
  '/api/review-queue',
  '/api/pipeline/graph',
  '/api/pipeline/status',
  '/api/orders/status',
  '/api/transfers',
  '/api/reconcile/acc-owner/periods',
  '/api/connections/sms',
];

const OWNER_ONLY_READS = ['/api/household/export', '/api/household/sharing', '/api/connections/mail-poll'];

const FINANCE_WRITES: Array<[string, string, unknown]> = [
  ['POST', '/api/cfo/places', { name: 'Synthetic New Place', kind: 'invested' }],
  ['POST', '/api/cfo/places/acc-owner/balance', { balanceCents: 12300, asOf: 1798000000000 }],
  ['POST', '/api/cfo/places/acc-owner/close', {}],
  ['POST', '/api/accounts', { name: 'Synthetic Written Account', aliases: [], group: 'budget' }],
  ['POST', '/api/envelopes', { name: 'Synthetic Written Envelope', owner: 'shared', monthlyTargetCents: 1000, color: '#000000' }],
  ['POST', '/api/budget/start', { amounts: {} }],
  ['PUT', '/api/budget/lines/env-1', { monthlyCents: 100 }],
  ['POST', '/api/budget/move', { fromId: 'env-1', toId: 'env-2', cents: 100 }],
  ['POST', '/api/budget/proposals/p-1/accept', {}],
  ['POST', '/api/transactions/tx-1/categorize', { category: 'expenses.food', envelopeId: null }],
  ['POST', '/api/transactions/tx-1/resolve', {}],
  ['POST', '/api/review/bulk', { ids: [] }],
  ['POST', '/api/review/undo', { undoId: 'missing' }],
  ['POST', '/api/review/rev-1/resolve', { categoryId: 'expenses.food' }],
  ['POST', '/api/review/rev-1/enrich', {}],
  ['POST', '/api/review/rev-1/payee-note', { payeeLabel: 'synthetic' }],
  ['POST', '/api/import', undefined],
  ['POST', '/api/pipeline/seed-synthetic', {}],
  ['POST', '/api/process-observations/acc-owner', {}],
  ['POST', '/api/reconcile/acc-owner/periods', { startDate: 1, endDate: 2, openingBalanceCents: 0, closingBalanceCents: 0 }],
  ['POST', '/api/reconcile/periods/period-missing', {}],
  ['POST', '/api/transfers/detect', {}],
  ['POST', '/api/context/links/link-missing/confirm', {}],
  ['POST', '/api/context/links/link-missing/reject', {}],
];

describe('private by default on every web and API route', () => {
  let tmpDir: string;
  let seedDb: Database.Database;
  let app: Hono;
  let ownerCookie: string;
  let partnerCookie: string;
  let ghostCookie: string;
  const previousEnv = { ...process.env };

  const req = (cookie: string, path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('Cookie', `oe_session=${cookie}`);
    if (init.body !== undefined && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    return app.request(path, { ...init, headers });
  };

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'oe-privacy-'));
    process.env.DATABASE_PATH = join(tmpDir, 'privacy.db');
    process.env.OBJECT_STORAGE_LOCAL_PATH = join(tmpDir, 'documents');
    process.env.LLM_PROVIDER = 'none';
    process.env.AUTH_MODE = 'session';
    process.env.AUTH_SIGNUP = '0';
    process.env.INGEST_API_KEY = 'synthetic-ingest-key';
    process.env.CONTEXT_PHONE = '1';
    process.env.ALLOWED_EMAILS = 'owner@example.test,partner@example.test';
    process.env.AGENT_READ_TOKENS = [
      `mamba:mem-owner:finance:${sha(OWNER_TOKEN)}`,
      `spouse:mem-partner:finance:${sha(PARTNER_TOKEN)}`,
      `shared:mem-partner:shared-finance:${sha(SHARED_TOKEN)}`,
    ].join(',');
    process.env.AGENT_SHARED_FINANCE = 'account:Owner Synthetic Account';

    const { initDatabase } = await import('../../src/server/db/database.js');
    seedDb = initDatabase(process.env.DATABASE_PATH);

    const now = Date.now();
    seedDb.prepare(
      "INSERT OR IGNORE INTO households (id, name, currency, onboarding_step, created_at, updated_at) VALUES ('hh-1', 'Synthetic Home', 'SGD', 'complete', ?, ?)",
    ).run(now, now);
    seedDb.prepare(
      "UPDATE households SET name = 'Synthetic Home', onboarding_step = 'complete', onboarding_payload = ? WHERE id = 'hh-1'",
    ).run(JSON.stringify({ accountName: 'Owner Synthetic Account Name', envelopes: ['Owner Synthetic Envelope'] }));
    seedDb.prepare(
      "INSERT INTO household_members (id, household_id, name, email, role, created_at) VALUES ('mem-owner', 'hh-1', 'Owner', 'owner@example.test', 'owner', ?)",
    ).run(now);
    seedDb.prepare(
      "INSERT INTO household_members (id, household_id, name, email, role, created_at) VALUES ('mem-partner', 'hh-1', 'Partner', 'partner@example.test', 'partner', ?)",
    ).run(now + 1);
    seedDb.prepare(
      "INSERT INTO accounts (id, household_id, name, aliases, account_group, created_at) VALUES ('acc-owner', 'hh-1', 'Owner Synthetic Account', '[]', 'budget', ?)",
    ).run(now);
    const tx = seedDb.prepare(`
      INSERT INTO transactions (id, household_id, account_id, amount_cents, currency, timestamp, merchant_text,
        state, category, envelope_id, observation_ids, created_at, updated_at)
      VALUES (?, 'hh-1', 'acc-owner', ?, 'SGD', ?, ?, 'posted', ?, 'env-1', '[]', ?, ?)
    `);
    tx.run('tx-1', 600000, now - 1000, 'OWNER SYNTHETIC PAYROLL', 'income', now, now);
    tx.run('tx-2', -12345, now - 2000, 'OWNER SYNTHETIC MERCHANT', 'expenses.food', now, now);
    seedDb.prepare(
      "INSERT INTO envelopes (id, household_id, name, owner, monthly_target_cents, color, created_at) VALUES ('env-1', 'hh-1', 'Owner Synthetic Envelope', 'owner', 50000, '#123456', ?)",
    ).run(now);
    seedDb.prepare(`
      INSERT INTO review_queue (id, household_id, observation_id, document_hash, reason, detail, created_at)
      VALUES ('rev-1', 'hh-1', NULL, NULL, 'low_confidence_category', ?, ?)
    `).run(JSON.stringify({ transactionId: 'tx-1' }), now);

    const auth = new AuthService(seedDb);
    const ownerUser = auth.upsertUser('owner@example.test', 'Owner');
    seedDb.prepare("UPDATE household_members SET user_id = ? WHERE id = 'mem-owner'").run(ownerUser.id);
    const ownerSession = auth.createSession(ownerUser);
    ownerCookie = ownerSession.token;

    const partnerUser = auth.upsertUser('partner@example.test', 'Partner');
    seedDb.prepare("UPDATE household_members SET user_id = ? WHERE id = 'mem-partner'").run(partnerUser.id);
    const partnerSession = auth.createSession(partnerUser);
    partnerCookie = partnerSession.token;

    const ghostUser = auth.upsertUser('ghost@example.test', 'Ghost');
    const ghostRow = auth.createSession({ ...ghostUser, householdId: 'hh-1' });
    seedDb.prepare("UPDATE sessions SET household_id = 'hh-1' WHERE token_hash = ?").run(sha(ghostRow.token));
    ghostCookie = ghostRow.token;

    const location = new LocationIngestService(seedDb);
    location.upsertDevice('owner-phone', 'mem-owner', 'synthetic-owner-device-secret');
    location.upsertDevice('partner-phone', 'mem-partner', 'synthetic-partner-device-secret');

    const indexModule = await import('../../src/server/index.js');
    app = indexModule.default;
  }, 30000);

  afterAll(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in previousEnv)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    seedDb?.close();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it('gives the owner their own finance on every read route', async () => {
    for (const path of [...FINANCE_READS, ...OWNER_ONLY_READS]) {
      const response = await req(ownerCookie, path);
      expect(response.status, `${path}: ${await response.clone().text()}`).toBe(200);
    }
  });

  it('refuses another household member every finance read route', async () => {
    for (const path of FINANCE_READS) {
      const response = await req(partnerCookie, path);
      expect(response.status, path).toBe(403);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = await response.text();
      expect(body, path).toContain('"error":"private"');
      expect(body, path).not.toContain('Owner Synthetic');
      expect(body, path).not.toContain('owner@example.test');
    }
    for (const path of OWNER_ONLY_READS) {
      const response = await req(partnerCookie, path);
      expect(response.status, path).toBe(403);
      const body = await response.text();
      expect(body, path).toContain('"error":"owner_only"');
      expect(body, path).not.toContain('Owner Synthetic');
    }
  });

  it('refuses another household member every finance write route, and never deletes on their say', async () => {
    for (const [method, path, body] of FINANCE_WRITES) {
      const response = await req(partnerCookie, path, {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(await response.text(), `${method} ${path}`).toContain('owner_only');
    }
    const sharing = await req(partnerCookie, '/api/household/sharing', {
      method: 'PUT',
      body: JSON.stringify({ memberId: 'mem-partner', kind: 'finance', level: 'on' }),
    });
    expect(sharing.status).toBe(403);
    const deletion = await req(partnerCookie, '/api/household/delete', {
      method: 'POST',
      body: JSON.stringify({ name: 'Synthetic Home' }),
    });
    expect(deletion.status).toBe(403);
    expect(seedDb.prepare("SELECT COUNT(*) as n FROM households WHERE id = 'hh-1'").get()).toEqual({ n: 1 });
    expect(seedDb.prepare("SELECT COUNT(*) as n FROM accounts WHERE id = 'acc-owner'").get()).toEqual({ n: 1 });
  });

  it('keeps the owner allowed on finance writes', async () => {
    const createAccount = await req(ownerCookie, '/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ name: 'Synthetic Owner Added Account', aliases: [], group: 'budget' }),
    });
    expect(createAccount.status).toBe(200);
    const createPlace = await req(ownerCookie, '/api/cfo/places', {
      method: 'POST',
      body: JSON.stringify({ name: 'Synthetic Owner Broker', kind: 'invested' }),
    });
    expect(createPlace.status).toBe(200);
    const place = await createPlace.json() as { id: string };
    const balance = await req(ownerCookie, `/api/cfo/places/${place.id}/balance`, {
      method: 'POST',
      body: JSON.stringify({ balanceCents: 50000, asOf: Date.now() }),
    });
    expect(balance.status).toBe(200);
    const resolveTx = await req(ownerCookie, '/api/transactions/tx-1/resolve', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    expect(resolveTx.status).toBe(200);
    for (const [method, path, body] of FINANCE_WRITES) {
      if (path === '/api/import' || path === '/api/pipeline/seed-synthetic') continue;
      const response = await req(ownerCookie, path, {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect([401, 403], `${method} ${path}`).not.toContain(response.status);
    }
  });

  it('does not resolve a signed-in stranger to the owner', async () => {
    const who = await req(ghostCookie, '/api/whoami');
    expect(who.status).toBe(200);
    expect((await who.json()).member).toBeNull();
    for (const path of FINANCE_READS) {
      const response = await req(ghostCookie, path);
      expect(response.status, path).toBe(403);
    }
    const connections = await req(ghostCookie, '/api/connections');
    expect(connections.status).toBe(404);
  });

  it('keeps non-finance routes available to the second member, scoped to their own member', async () => {
    const who = await req(partnerCookie, '/api/whoami');
    expect(who.status).toBe(200);
    expect(await who.json()).toMatchObject({ member: { id: 'mem-partner', email: 'partner@example.test' } });
    expect((await req(partnerCookie, '/api/household')).status).toBe(200);
    expect((await req(partnerCookie, '/api/household/intelligence')).status).toBe(200);
    expect((await req(partnerCookie, '/api/categories')).status).toBe(200);
    expect((await req(partnerCookie, '/api/auth/status')).status).toBe(200);
    const connections = await req(partnerCookie, '/api/connections');
    expect(connections.status).toBe(200);
    const snapshot = await connections.json();
    expect(snapshot.member.id).toBe('mem-partner');
    expect(JSON.stringify(snapshot)).not.toContain('owner@example.test');
    const household = await (await req(partnerCookie, '/api/household')).json();
    expect(household.name).toBe('Synthetic Home');
    expect(household.onboardingPayload).toBeNull();
    const onboarding = await (await req(partnerCookie, '/api/onboarding/status')).json();
    expect(onboarding.payload).toEqual({});
    expect(JSON.stringify(onboarding)).not.toContain('Owner Synthetic');
    const ownerHousehold = await (await req(ownerCookie, '/api/household')).json();
    expect(ownerHousehold.onboardingPayload).toMatchObject({ accountName: 'Owner Synthetic Account Name' });
  });

  it('shares read access when the owner turns sharing on, keeps writes owner-only, and turns it off again', async () => {
    const before = await req(ownerCookie, '/api/household/sharing');
    expect(before.status).toBe(200);
    expect(await before.json()).toMatchObject({
      ownerId: 'mem-owner',
      members: [
        { id: 'mem-owner', role: 'owner', financeShared: false },
        { id: 'mem-partner', role: 'partner', financeShared: false },
      ],
    });

    const on = await req(ownerCookie, '/api/household/sharing', {
      method: 'PUT',
      body: JSON.stringify({ memberId: 'mem-partner', kind: 'finance', level: 'on' }),
    });
    expect(on.status).toBe(200);
    expect(seedDb.prepare("SELECT level FROM sharing_grants WHERE member_id = 'mem-owner' AND consumer = 'mem-partner' AND kind = 'finance'").get())
      .toEqual({ level: 'on' });

    for (const path of FINANCE_READS) {
      const response = await req(partnerCookie, path);
      expect(response.status, path).toBe(200);
    }
    const cfo = await (await req(partnerCookie, '/api/cfo')).text();
    expect(cfo).toContain('Owner Synthetic Account');
    const txs = await (await req(partnerCookie, '/api/transactions')).text();
    expect(txs).toContain('OWNER SYNTHETIC MERCHANT');

    for (const [method, path, body] of FINANCE_WRITES) {
      const response = await req(partnerCookie, path, {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(await response.text()).toContain('owner_only');
    }
    for (const path of OWNER_ONLY_READS) {
      expect((await req(partnerCookie, path)).status, path).toBe(403);
    }

    const agentCfo = await app.request('/api/agent/cfo', { headers: bearer(PARTNER_TOKEN) });
    expect(agentCfo.status).toBe(200);
    expect(await agentCfo.text()).toContain('Owner Synthetic Account');

    const off = await req(ownerCookie, '/api/household/sharing', {
      method: 'PUT',
      body: JSON.stringify({ memberId: 'mem-partner', kind: 'finance', level: 'off' }),
    });
    expect(off.status).toBe(200);
    expect((await req(partnerCookie, '/api/cfo')).status).toBe(403);
    expect((await app.request('/api/agent/cfo', { headers: bearer(PARTNER_TOKEN) })).status).toBe(403);
  });

  it('keeps assistant tokens working as before and respects the same privacy gate', async () => {
    const ownerCfo = await app.request('/api/agent/cfo', { headers: bearer(OWNER_TOKEN) });
    expect(ownerCfo.status).toBe(200);
    expect(await ownerCfo.text()).toContain('Owner Synthetic Account');
    const ownerTxs = await app.request('/api/agent/transactions?days=7', { headers: bearer(OWNER_TOKEN) });
    expect(ownerTxs.status).toBe(200);
    expect(await ownerTxs.text()).toContain('OWNER SYNTHETIC MERCHANT');

    const partnerCfo = await app.request('/api/agent/cfo', { headers: bearer(PARTNER_TOKEN) });
    expect(partnerCfo.status).toBe(403);
    expect(await partnerCfo.json()).toEqual({ error: 'not_shared' });
    for (const path of ['/api/agent/transactions?days=7', '/api/agent/envelopes']) {
      const response = await app.request(path, { headers: bearer(PARTNER_TOKEN) });
      expect(response.status, path).toBe(403);
      expect(await response.json()).toEqual({ error: 'not_shared' });
    }

    const sharedTxs = await app.request('/api/agent/transactions?days=7', { headers: bearer(SHARED_TOKEN) });
    expect(sharedTxs.status).toBe(200);
    expect(await sharedTxs.json()).toMatchObject({ shared: true });
    const sharedCfo = await app.request('/api/agent/cfo', { headers: bearer(SHARED_TOKEN) });
    expect(sharedCfo.status).toBe(403);
    expect(await sharedCfo.json()).toEqual({ error: 'scope' });
  });

  it('keeps phone ingest and email ingest working for the owner, with no money on the second member phone', async () => {
    const phoneHeaders = (device: string, secret: string) => ({
      Authorization: `Basic ${Buffer.from(`${device}:${secret}`).toString('base64')}`,
    });
    const ownerToday = await app.request('/api/ingest/phone/today', {
      headers: phoneHeaders('owner-phone', 'synthetic-owner-device-secret'),
    });
    expect(ownerToday.status).toBe(200);
    const ownerBody = await ownerToday.json();
    expect(ownerBody.member).toBe('Owner');
    expect(ownerBody).toHaveProperty('money');

    const partnerToday = await app.request('/api/ingest/phone/today', {
      headers: phoneHeaders('partner-phone', 'synthetic-partner-device-secret'),
    });
    expect(partnerToday.status).toBe(200);
    const partnerBody = await partnerToday.json();
    expect(partnerBody.member).toBe('Partner');
    expect(partnerBody.money).toBeNull();
    expect(JSON.stringify(partnerBody)).not.toContain('Owner Synthetic');

    const rawEmail = Buffer.from(`From: alerts@example.test
To: user@example.test
Subject: Synthetic Transaction Alert
Message-ID: <privacy-synthetic-1@example.test>
Date: Wed, 23 Dec 2026 10:00:00 +0000

Your account ending in 1234 was debited SGD 12.34 at SYNTHETIC SHOP on 23 Dec 2026.
`);
    const ingest = await app.request('/api/ingest/email', {
      method: 'POST',
      headers: { 'Content-Type': 'message/rfc822', 'X-API-Key': 'synthetic-ingest-key' },
      body: rawEmail,
    });
    expect(ingest.status).toBe(200);
    expect((await ingest.json()).success).toBe(true);
  });
});
