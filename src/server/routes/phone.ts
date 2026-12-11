import type { Context, Hono } from 'hono';
type App = Hono<{ Variables: { authUser: string; householdId: string } }>;
import { contextFlag } from '../lib/context-flags.js';
import { runWithHouseholdAsync } from '../lib/tenancy.js';
import { PHONE_MAX_BYTES, type PhoneResult, type PhoneService } from '../services/phone/phone-service.js';

/**
 * The phone app and the assistants, under /api/ingest/phone/ because only /api/ingest/* skips
 * the Cloudflare Access login in front of the app. Each side brings its own credentials:
 *
 * Phone (HTTP Basic, the location device's OwnTracks username and password):
 *   POST /api/ingest/phone/register            push token and public key
 *   GET  /api/ingest/phone/prompts             open questions
 *   POST /api/ingest/phone/prompts/:id/answer  an answer
 *
 * Assistant (`Authorization: Bearer agent.<name>.<secret>`, from PHONE_AGENTS):
 *   POST   /api/ingest/phone/agent/prompts       ask a question
 *   GET    /api/ingest/phone/agent/prompts?since= questions changed since (ms)
 *   GET    /api/ingest/phone/agent/prompts/:id   one question and its answer
 *   DELETE /api/ingest/phone/agent/prompts/:id   withdraw a question still open
 *   GET    /api/ingest/phone/agent/context       last location, last visit, budget left
 */
export function registerPhoneRoutes(app: App, deps: { phone: PhoneService }): void {
  const { phone } = deps;

  // Off unless CONTEXT_PHONE is on: answer as if the routes did not exist.
  app.use('/api/ingest/phone/*', async (_c, next) => {
    if (!contextFlag('phone')) return new Response(null, { status: 404 });
    await next();
    return undefined;
  });

  const readJson = async (c: Context): Promise<unknown | Response> => {
    const declared = Number(c.req.header('content-length'));
    if (Number.isFinite(declared) && declared > PHONE_MAX_BYTES) return new Response(null, { status: 413 });
    const raw = Buffer.from(await c.req.arrayBuffer());
    if (raw.length > PHONE_MAX_BYTES) return new Response(null, { status: 413 });
    try {
      return raw.length > 0 ? JSON.parse(raw.toString('utf8')) as unknown : null;
    } catch {
      return null;
    }
  };

  const send = (c: Context, result: PhoneResult) => {
    c.header('Cache-Control', 'no-store');
    if (result.body == null) return new Response(null, { status: result.status });
    return c.json(result.body, result.status as 200);
  };

  const withDevice = async (c: Context, fn: (device: Exclude<ReturnType<PhoneService['authenticateDevice']>, null | 'throttled'>) => Promise<PhoneResult> | PhoneResult) => {
    const device = phone.authenticateDevice(c.req.header('Authorization'));
    if (device === 'throttled') return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    if (!device) return new Response(null, { status: 401 });
    return send(c, await runWithHouseholdAsync(device.household_id, async () => fn(device)));
  };

  const withAgent = async (c: Context, fn: (agent: Exclude<ReturnType<PhoneService['authenticateAgent']>, null | 'throttled'>) => Promise<PhoneResult> | PhoneResult) => {
    const agent = phone.authenticateAgent(c.req.header('Authorization'));
    if (agent === 'throttled') return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    if (!agent) return new Response(null, { status: 401 });
    return send(c, await runWithHouseholdAsync(agent.householdId, async () => fn(agent)));
  };

  app.post('/api/ingest/phone/register', async (c) => {
    const body = await readJson(c);
    if (body instanceof Response) return body;
    return withDevice(c, (device) => phone.register(device, body));
  });

  app.get('/api/ingest/phone/prompts', (c) => withDevice(c, (device) => phone.openPrompts(device)));

  app.post('/api/ingest/phone/prompts/:id/answer', async (c) => {
    const body = await readJson(c);
    if (body instanceof Response) return body;
    return withDevice(c, (device) => phone.answer(device, c.req.param('id'), body));
  });

  app.post('/api/ingest/phone/agent/prompts', async (c) => {
    const body = await readJson(c);
    if (body instanceof Response) return body;
    return withAgent(c, (agent) => phone.createPrompt(agent, body));
  });

  app.get('/api/ingest/phone/agent/prompts', (c) =>
    withAgent(c, (agent) => phone.listPrompts(agent, Number(c.req.query('since') ?? 0))));

  app.get('/api/ingest/phone/agent/prompts/:id', (c) =>
    withAgent(c, (agent) => phone.getPrompt(agent, c.req.param('id'))));

  app.delete('/api/ingest/phone/agent/prompts/:id', (c) =>
    withAgent(c, (agent) => phone.cancelPrompt(agent, c.req.param('id'))));

  app.get('/api/ingest/phone/agent/context', (c) => withAgent(c, (agent) => phone.context(agent)));
}
