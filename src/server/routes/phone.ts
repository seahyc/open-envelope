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

  /**
   * The JSON body, read only after the caller has signed in and never past PHONE_MAX_BYTES,
   * including a chunked body that declares no length. Unparseable JSON becomes null.
   */
  const readJson = async (c: Context): Promise<unknown | Response> => {
    const declared = Number(c.req.header('content-length'));
    if (Number.isFinite(declared) && declared > PHONE_MAX_BYTES) return new Response(null, { status: 413 });
    const stream = c.req.raw.body;
    if (!stream) return null;
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PHONE_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return new Response(null, { status: 413 });
      }
      chunks.push(value);
    }
    if (size === 0) return null;
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } catch {
      return null;
    }
  };

  const send = (c: Context, result: PhoneResult) => {
    c.header('Cache-Control', 'no-store');
    if (result.body == null) return new Response(null, { status: result.status });
    return c.json(result.body, result.status as 200);
  };

  type DeviceAuth = Exclude<ReturnType<PhoneService['authenticateDevice']>, null | 'throttled'>;
  type AgentAuth = Exclude<ReturnType<PhoneService['authenticateAgent']>, null | 'throttled'>;
  type Handler<T> = (who: T, body: unknown) => Promise<PhoneResult> | PhoneResult;

  // Sign in from the header first; only then read the body.
  const withDevice = async (c: Context, fn: Handler<DeviceAuth>, readBody = false) => {
    const device = phone.authenticateDevice(c.req.header('Authorization'));
    if (device === 'throttled') return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    if (!device) return new Response(null, { status: 401 });
    const body = readBody ? await readJson(c) : null;
    if (body instanceof Response) return body;
    return send(c, await runWithHouseholdAsync(device.household_id, async () => fn(device, body)));
  };

  const withAgent = async (c: Context, fn: Handler<AgentAuth>, readBody = false) => {
    const agent = phone.authenticateAgent(c.req.header('Authorization'));
    if (agent === 'throttled') return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    if (!agent) return new Response(null, { status: 401 });
    const body = readBody ? await readJson(c) : null;
    if (body instanceof Response) return body;
    return send(c, await runWithHouseholdAsync(agent.householdId, async () => fn(agent, body)));
  };

  app.post('/api/ingest/phone/register', (c) =>
    withDevice(c, (device, body) => phone.register(device, body), true));

  app.get('/api/ingest/phone/prompts', (c) => withDevice(c, (device) => phone.openPrompts(device)));

  app.post('/api/ingest/phone/prompts/:id/answer', (c) =>
    withDevice(c, (device, body) => phone.answer(device, c.req.param('id'), body), true));

  app.post('/api/ingest/phone/agent/prompts', (c) =>
    withAgent(c, (agent, body) => phone.createPrompt(agent, body), true));

  app.get('/api/ingest/phone/agent/prompts', (c) =>
    withAgent(c, (agent) => phone.listPrompts(agent, Number(c.req.query('since') ?? 0))));

  app.get('/api/ingest/phone/agent/prompts/:id', (c) =>
    withAgent(c, (agent) => phone.getPrompt(agent, c.req.param('id'))));

  app.delete('/api/ingest/phone/agent/prompts/:id', (c) =>
    withAgent(c, (agent) => phone.cancelPrompt(agent, c.req.param('id'))));

  app.get('/api/ingest/phone/agent/context', (c) => withAgent(c, (agent) => phone.context(agent)));
}
