import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/server/db/migrations.js';
import { registerAgentReadRoutes } from '../../src/server/routes/agent.js';
import { AgentReadService } from '../../src/server/services/agent/agent-read-service.js';

const MAMBA_TOKEN = `oer.mamba.${'m'.repeat(43)}`;
const CHRIS_TOKEN = `oer.chris.${'c'.repeat(43)}`;
const WORK_TOKEN = `oer.work.${'w'.repeat(43)}`;
const LEGACY_TOKEN = `oer.legacy.${'l'.repeat(43)}`;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
// 11 Dec 2026, 10:00 SGT
const START = Date.UTC(2026, 11, 11, 2, 0, 0);
const HOME = { lat: 1.3, lng: 103.8 };
const MIN = 60_000;

describe('read-only assistant routes', () => {
  let db: Database.Database;
  let app: Hono<{ Variables: { authUser: string; householdId: string } }>;
  let now: number;
  let seq = 0;

  const get = (path: string, token: string) => app.request(path, { headers: bearer(token) });
  const point = (minutes: number, lat: number, lng: number, extra: Record<string, unknown> = {}, receivedLag = 0) => {
    seq += 1;
    const at = START + minutes * MIN;
    db.prepare(`INSERT INTO location_points (id, household_id, member_id, device_id, lat, lng, accuracy_m, recorded_at, received_at, raw_json)
      VALUES (?, 'hh-1', 'alex', 'yc-iphone', ?, ?, 10, ?, ?, ?)`)
      .run(`p${String(seq).padStart(3, '0')}`, lat, lng, at, at + receivedLag, JSON.stringify({ _type: 'location', ...extra }));
  };

  beforeEach(() => {
    now = START;
    seq = 0;
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    db.prepare("INSERT OR IGNORE INTO households (id, name, created_at) VALUES ('hh-1', 'Home', ?)").run(START);
    db.prepare("INSERT INTO household_members (id, name, email, created_at, household_id) VALUES ('alex', 'Alex', 'a@example.com', ?, 'hh-1')").run(START);
    db.prepare("INSERT INTO location_devices (id, member_id, secret_salt, secret_hash, created_at) VALUES ('yc-iphone', 'alex', 's', 'h', ?)").run(START);
    const service = new AgentReadService(db, () => now, HOME);
    service.bootstrapFromEnv({
      AGENT_READ_TOKENS: [
        `mamba:alex:location+finance+events:${sha(MAMBA_TOKEN)}:mamba`,
        `chris:Alex:presence:${sha(CHRIS_TOKEN)}`,
        `work:alex:events:${sha(WORK_TOKEN)}:chris`,
        // Entry from before the asker field: still valid, sees no answered questions.
        `legacy:alex:events:${sha(LEGACY_TOKEN)}`,
        'bad:alex:presence:not-a-hash',
        `ghost:nobody:presence:${sha('x')}`,
      ].join(','),
    });
    app = new Hono();
    registerAgentReadRoutes(app, { agentRead: service });
  });

  afterEach(() => db.close());

  it('refuses missing, wrong and cross-named tokens', async () => {
    expect((await app.request('/api/agent/whoami')).status).toBe(401);
    expect((await get('/api/agent/whoami', `oer.mamba.${'x'.repeat(43)}`)).status).toBe(401);
    // Chris's secret under Mamba's name is not Mamba.
    expect((await get('/api/agent/whoami', `oer.mamba.${'c'.repeat(43)}`)).status).toBe(401);
    expect((await get('/api/agent/whoami', `agent.mamba.${'m'.repeat(43)}`)).status).toBe(401);
    const who = await (await get('/api/agent/whoami', CHRIS_TOKEN)).json();
    expect(who).toEqual({ name: 'chris', member: 'alex', scopes: ['presence'], promptAgents: [] });
    expect((await (await get('/api/agent/whoami', WORK_TOKEN)).json()).promptAgents).toEqual(['chris']);
  });

  it('throttles guesses without locking out a right token', async () => {
    const wrong = `oer.mamba.${'y'.repeat(43)}`;
    for (let i = 0; i < 20; i += 1) expect((await get('/api/agent/whoami', wrong)).status).toBe(401);
    expect((await get('/api/agent/whoami', wrong)).status).toBe(429);
    expect((await get('/api/agent/whoami', MAMBA_TOKEN)).status).toBe(200);
    now += 61_000;
    expect((await get('/api/agent/whoami', wrong)).status).toBe(401);
  });

  it('keeps each token to its scopes', async () => {
    for (const path of ['/api/agent/location', '/api/agent/transactions', '/api/agent/envelopes', '/api/agent/events']) {
      expect((await get(path, CHRIS_TOKEN)).status).toBe(403);
    }
    expect((await get('/api/agent/presence', CHRIS_TOKEN)).status).toBe(200);
    expect((await get('/api/agent/transactions', MAMBA_TOKEN)).status).toBe(200);
  });

  it('lets a finance token read the budget and propose, and nobody else', async () => {
    db.prepare(`INSERT INTO envelopes (id, name, owner, monthly_target_cents, budget, created_at)
      VALUES ('food', 'Food', 'alex', 60000, '{"kind":"everyday","categories":[],"since":"2026-12","position":0}', 0)`).run();
    const propose = (token: string, body: unknown) => app.request('/api/agent/budget/proposals', { method: 'POST', headers: bearer(token), body: JSON.stringify(body) });
    const idea = { reason: 'Food has been lower', changes: [{ id: 'food', monthlyCents: 50000 }] };
    expect((await get('/api/agent/budget', CHRIS_TOKEN)).status).toBe(403);
    expect((await propose(CHRIS_TOKEN, idea)).status).toBe(403);
    expect((await propose(MAMBA_TOKEN, { ...idea, changes: [{ id: 'other', monthlyCents: 1 }] })).status).toBe(404);
    expect((await propose(MAMBA_TOKEN, { reason: '', changes: [] })).status).toBe(400);
    expect((await propose(MAMBA_TOKEN, idea)).status).toBe(201);
    const body = await (await get('/api/agent/budget', MAMBA_TOKEN)).json();
    expect(body).toMatchObject({ safe: { cents: null }, lines: [{ plannedCents: 60000 }], proposals: [{ from: 'mamba', lines: [{ monthlyCents: 50000 }] }] });
  });

  it('reports presence without coordinates', async () => {
    let body = await (await get('/api/agent/presence', CHRIS_TOKEN)).json();
    expect(body.state).toBe('unknown');
    point(0, HOME.lat + 0.001, HOME.lng);
    now = START + 5 * MIN;
    body = await (await get('/api/agent/presence', CHRIS_TOKEN)).json();
    expect(body.state).toBe('home');
    expect(JSON.stringify(body)).not.toContain('103.8');
    point(10, HOME.lat + 0.05, HOME.lng);
    expect((await (await get('/api/agent/presence', CHRIS_TOKEN)).json()).state).toBe('away');
    point(20, 35.68, 139.76, { motion: 'still' });
    expect((await (await get('/api/agent/presence', CHRIS_TOKEN)).json()).state).toBe('travelling');
    now = START + 26 * 60 * MIN;
    expect((await (await get('/api/agent/presence', CHRIS_TOKEN)).json()).state).toBe('unknown');
  });

  it('lists recent transactions with account and envelope names', async () => {
    db.prepare("INSERT INTO accounts (id, name, aliases, account_group, created_at, household_id) VALUES ('acc1', 'Card', '[]', 'card', ?, 'hh-1')").run(START);
    db.prepare("INSERT INTO envelopes (id, household_id, name, owner, monthly_target_cents, color, created_at) VALUES ('env1', 'hh-1', 'Food', 'alex', 50000, '#000', ?)").run(START);
    const tx = db.prepare(`INSERT INTO transactions (id, household_id, account_id, amount_cents, currency, timestamp, merchant_text, state, envelope_id, observation_ids, created_at, updated_at)
      VALUES (?, ?, 'acc1', -1230, 'SGD', ?, ?, 'posted', 'env1', '[]', ?, ?)`);
    tx.run('t1', 'hh-1', START - 60 * MIN, 'KOPITIAM', START, START);
    tx.run('t2', 'hh-1', START - 30 * 86_400_000, 'OLD SHOP', START, START);
    tx.run('t3', 'hh-other', START - 60 * MIN, 'NOT OURS', START, START);
    const body = await (await get('/api/agent/transactions?days=7', MAMBA_TOKEN)).json();
    expect(body.transactions).toHaveLength(1);
    expect(body.transactions[0]).toMatchObject({ merchant: 'KOPITIAM', amountCents: -1230, account: 'Card', envelope: 'Food' });
  });

  it('feeds arrivals, departures, sampled points and answers, resumable by cursor', async () => {
    point(0, 1.31, 103.81, { vis: 'arr', motion: 'still' });
    point(1, 1.31, 103.81, { motion: 'still' }); // same window, same motion: sampled out
    point(2, 1.31, 103.81, { motion: 'walking' }); // motion change
    point(3, 1.31, 103.81, { vis: 'dep', motion: 'walking' });
    point(20, 1.35, 103.9, { motion: 'walking' }); // new 15-minute window
    db.prepare(`INSERT INTO phone_prompts (id, household_id, member_id, device_id, agent, body, options_json, status, created_at, expires_at, updated_at, answered_at, answer_kind, answer_option)
      VALUES ('q1', 'hh-1', 'alex', 'yc-iphone', 'mamba', 'On SQ322?', '[{"id":"yes","label":"Yes"}]', 'answered', ?, ?, ?, ?, 'option', 'yes')`)
      .run(START, START + 240 * MIN, START + 10 * MIN, START + 10 * MIN);

    const first = await (await get('/api/agent/events?limit=2', MAMBA_TOKEN)).json();
    expect(first.events.map((e: { kind: string }) => e.kind)).toEqual(['location.arrived', 'location.point']);
    expect(first.more).toBe(true);
    const rest = await (await get(`/api/agent/events?after=${first.next}`, MAMBA_TOKEN)).json();
    expect(rest.events.map((e: { kind: string }) => e.kind)).toEqual(['location.left', 'phone.answer', 'location.point']);
    expect(rest.events[1].data.answer).toMatchObject({ option: 'yes', optionLabel: 'Yes' });
    expect(rest.more).toBe(false);
    const none = await (await get(`/api/agent/events?after=${rest.next}`, MAMBA_TOKEN)).json();
    expect(none.events).toEqual([]);
    expect(none.next).toBe(rest.next);

    // A point uploaded late (recorded earlier, received now) still arrives after the cursor.
    point(25, 1.36, 103.91, { motion: 'driving' }, 60 * MIN);
    const late = await (await get(`/api/agent/events?after=${rest.next}`, MAMBA_TOKEN)).json();
    expect(late.events.map((e: { kind: string }) => e.kind)).toEqual(['location.point']);
    expect((await get('/api/agent/events?after=garbage', MAMBA_TOKEN)).status).toBe(400);
  });

  it('shared-finance reads only what the shared rules name, and nothing without rules', async () => {
    const SPOUSE = `oer.spouse.${'s'.repeat(43)}`;
    const add = (rules: string | undefined) => {
      const service = new AgentReadService(db, () => now, HOME);
      service.bootstrapFromEnv({ AGENT_READ_TOKENS: `spouse:alex:presence+shared-finance:${sha(SPOUSE)}`, AGENT_SHARED_FINANCE: rules });
      app = new Hono();
      registerAgentReadRoutes(app, { agentRead: service });
    };
    db.prepare("INSERT INTO accounts (id, name, aliases, account_group, created_at, household_id) VALUES ('own', 'MyCard', '[\"card-1\"]', 'credit', ?, 'hh-1')").run(START);
    db.prepare("INSERT INTO accounts (id, name, aliases, account_group, created_at, household_id) VALUES ('joint', 'JointSave', '[\"511-000\"]', 'budget', ?, 'hh-1')").run(START);
    db.prepare("INSERT INTO envelopes (id, household_id, name, owner, monthly_target_cents, color, created_at) VALUES ('g', 'hh-1', 'Groceries', 'shared', 1, '#000', ?)").run(START);
    db.prepare("INSERT INTO envelopes (id, household_id, name, owner, monthly_target_cents, color, created_at) VALUES ('p', 'hh-1', 'Mine', 'alex', 1, '#000', ?)").run(START);
    const tx = db.prepare(`INSERT INTO transactions (id, household_id, account_id, amount_cents, currency, timestamp, merchant_text, state, category, envelope_id, observation_ids, created_at, updated_at)
      VALUES (?, 'hh-1', ?, -100, 'SGD', ?, ?, 'posted', ?, ?, '[]', ?, ?)`);
    tx.run('t-own', 'own', START - MIN, 'GRAB RIDE', 'expenses.transport', null, START, START);
    tx.run('t-joint', 'joint', START - 2 * MIN, 'GIRO', null, null, START, START);
    tx.run('t-house', 'own', START - 3 * MIN, 'NITORI', 'expenses.personal-expenses.housing', null, START, START);
    tx.run('t-housing2', 'own', START - 4 * MIN, 'NOT HOUSING', 'expenses.personal-expenses.housing-other', null, START, START);
    tx.run('t-groc', 'own', START - 5 * MIN, 'FAIRPRICE', 'expenses.food', 'g', START, START);
    tx.run('t-pay', 'own', START - 6 * MIN, 'PayNow to Sopisa OTHR-aircon', '', null, START, START);
    tx.run('t-pay2', 'own', START - 7 * MIN, 'PayNow to Sopisa lunch', 'expenses.food', null, START, START);
    const ids = async () => (await (await get('/api/agent/transactions?days=7', SPOUSE)).json()).transactions.map((t: { id: string }) => t.id).sort();

    add(undefined);
    expect(await ids()).toEqual([]);
    expect((await (await get('/api/agent/envelopes', SPOUSE)).json()).envelopes).toEqual([]);

    add('account:511-000, category:expenses.personal-expenses.housing, envelope-owner:shared, counterparty:sopisa, bogus:x, account:');
    expect(await ids()).toEqual(['t-groc', 't-house', 't-joint', 't-pay']);
    expect((await (await get('/api/agent/envelopes', SPOUSE)).json()).envelopes.map((e: { name: string }) => e.name)).toEqual(['Groceries']);
    expect((await get('/api/agent/location', SPOUSE)).status).toBe(403);
  });

  it('feeds only answers to questions from the phone agents the token lists', async () => {
    const prompt = db.prepare(`INSERT INTO phone_prompts (id, household_id, member_id, device_id, agent, body, options_json, status, created_at, expires_at, updated_at, answered_at, answer_kind, answer_text)
      VALUES (?, 'hh-1', 'alex', 'yc-iphone', ?, ?, '[]', 'answered', ?, ?, ?, ?, 'text', ?)`);
    prompt.run('qc', 'chris', 'Which client meeting?', START, START + 240 * MIN, START + 5 * MIN, START + 5 * MIN, 'the 3pm one');
    prompt.run('qm', 'mamba', 'Dinner at home?', START, START + 240 * MIN, START + 6 * MIN, START + 6 * MIN, 'yes');
    const answersFor = async (token: string) => ((await (await get('/api/agent/events', token)).json()).events as Array<{ kind: string; data: { askedBy: string; promptId: string } }>)
      .filter((e) => e.kind === 'phone.answer')
      .map((e) => `${e.data.askedBy}:${e.data.promptId}`);

    expect(await answersFor(MAMBA_TOKEN)).toEqual(['mamba:qm']);
    expect(await answersFor(WORK_TOKEN)).toEqual(['chris:qc']);
    expect(await answersFor(LEGACY_TOKEN)).toEqual([]);
  });
});

