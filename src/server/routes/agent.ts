import type { Context, Hono } from 'hono';
import { runWithHouseholdAsync } from '../lib/tenancy.js';
import type { AgentReadService, ReadAgent, ReadResult } from '../services/agent/agent-read-service.js';

/**
 * Read-only routes for assistants, under `/api/agent/`. They bypass the web login and check
 * their own `Bearer oer.<name>.<secret>` token, so keep this path OFF the Cloudflare Access bypass:
 * bots reach it on the server itself (127.0.0.1), and from outside Access still asks for a login.
 */
export function registerAgentReadRoutes(
  app: Hono<{ Variables: { authUser: string; householdId: string } }>,
  deps: { agentRead: AgentReadService },
): void {
  const { agentRead } = deps;

  const withAgent = async (c: Context, fn: (agent: ReadAgent) => ReadResult) => {
    c.header('Cache-Control', 'no-store');
    const agent = agentRead.authenticate(c.req.header('Authorization'));
    if (agent === 'throttled') return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    if (!agent) return new Response(null, { status: 401 });
    const result = await runWithHouseholdAsync(agent.householdId, async () => fn(agent));
    if (result.body == null) return new Response(null, { status: result.status });
    return c.json(result.body, result.status as 200);
  };

  app.get('/api/agent/whoami', (c) => withAgent(c, (agent) => agentRead.whoami(agent)));
  app.get('/api/agent/presence', (c) => withAgent(c, (agent) => agentRead.presence(agent)));
  app.get('/api/agent/location', (c) => withAgent(c, (agent) => agentRead.location(agent, { hours: c.req.query('hours') })));
  app.get('/api/agent/transactions', (c) =>
    withAgent(c, (agent) => agentRead.transactions(agent, { days: c.req.query('days'), limit: c.req.query('limit') })));
  app.get('/api/agent/envelopes', (c) => withAgent(c, (agent) => agentRead.envelopes(agent)));
  app.get('/api/agent/events', (c) =>
    withAgent(c, (agent) => agentRead.events(agent, { after: c.req.query('after'), limit: c.req.query('limit') })));
}
