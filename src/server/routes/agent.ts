import type { Context, Hono } from 'hono';
import { logger } from '../lib/logger.js';
import { runWithHouseholdAsync } from '../lib/tenancy.js';
import type { AgentReadService, ReadAgent, ReadResult } from '../services/agent/agent-read-service.js';
import type { FitnessService } from '../services/agent/fitness-service.js';

const MAX_BODY = 256 * 1024;

/**
 * Routes for assistants, under `/api/agent/`. All read, except the fitness writes
 * (scope `fitness-write`) and budget proposals, which wait for a person. They bypass the web login and check
 * their own `Bearer oer.<name>.<secret>` token, so keep this path OFF the Cloudflare Access bypass:
 * bots reach it on the server itself (127.0.0.1), and from outside Access still asks for a login.
 */
export function registerAgentReadRoutes(
  app: Hono<{ Variables: { authUser: string; householdId: string } }>,
  deps: { agentRead: AgentReadService; fitness?: FitnessService },
): void {
  const { agentRead, fitness } = deps;

  /** The caller's agent, or the response that refuses it. */
  const authenticate = (c: Context): ReadAgent | Response => {
    c.header('Cache-Control', 'no-store');
    const agent = agentRead.authenticate(c.req.header('Authorization'));
    if (agent === 'throttled') return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    if (!agent) return new Response(null, { status: 401 });
    return agent;
  };

  const respond = async (c: Context, agent: ReadAgent, fn: (agent: ReadAgent) => ReadResult) => {
    const result = await runWithHouseholdAsync(agent.householdId, async () => fn(agent));
    // Who read what kind, and how much. Never the query or the content.
    const rows = Math.max(0, ...Object.values(result.body ?? {}).filter(Array.isArray).map((list) => list.length));
    logger.info('Reader', { reader: agent.name, method: c.req.method, route: c.req.routePath, status: result.status, rows });
    if (result.body == null) return new Response(null, { status: result.status });
    return c.json(result.body, result.status as 200);
  };

  const withAgent = async (c: Context, fn: (agent: ReadAgent) => ReadResult) => {
    const agent = authenticate(c);
    if (agent instanceof Response) return agent;
    return respond(c, agent, fn);
  };

  /** A write: authenticate before reading the body, which is JSON and bounded. */
  const withBody = async (c: Context, fn: (agent: ReadAgent, body: unknown) => ReadResult) => {
    const agent = authenticate(c);
    if (agent instanceof Response) return agent;
    const declared = Number(c.req.header('content-length'));
    if (Number.isFinite(declared) && declared > MAX_BODY) return new Response(null, { status: 413 });
    const raw = await c.req.arrayBuffer();
    if (raw.byteLength > MAX_BODY) return new Response(null, { status: 413 });
    let body: unknown;
    try {
      body = JSON.parse(Buffer.from(raw).toString('utf8'));
    } catch {
      return c.json({ error: 'body must be JSON' }, 400);
    }
    return respond(c, agent, (a) => fn(a, body));
  };

  app.get('/api/agent/whoami', (c) => withAgent(c, (agent) => agentRead.whoami(agent)));
  app.get('/api/agent/presence', (c) => withAgent(c, (agent) => agentRead.presence(agent)));
  app.get('/api/agent/location', (c) => withAgent(c, (agent) => agentRead.location(agent, { hours: c.req.query('hours') })));
  app.get('/api/agent/transactions', (c) =>
    withAgent(c, (agent) => agentRead.transactions(agent, { days: c.req.query('days'), limit: c.req.query('limit') })));
  app.get('/api/agent/cfo', (c) => withAgent(c, (agent) => agentRead.cfo(agent)));
  app.get('/api/agent/budget', (c) => withAgent(c, (agent) => agentRead.budget(agent)));
  app.post('/api/agent/budget/proposals', (c) => withBody(c, (agent, body) => agentRead.proposeBudget(agent, body)));
  app.get('/api/agent/envelopes', (c) => withAgent(c, (agent) => agentRead.envelopes(agent)));
  app.get('/api/agent/events', (c) =>
    withAgent(c, (agent) => agentRead.events(agent, { after: c.req.query('after'), limit: c.req.query('limit') })));

  app.get('/api/agent/observations', (c) => withAgent(c, (agent) => agentRead.observations(agent, {
    kind: c.req.query('kind'), since: c.req.query('since'), limit: c.req.query('limit'),
  })));

  if (!fitness) return;

  /** Training data is health data: the person's own switch applies to reading and writing it. */
  const shared = (agent: ReadAgent) => agentRead.sharing.effective(agent.memberId, agent.name, 'health').level === 'on';
  const NOT_SHARED: ReadResult = { status: 403, body: { error: 'not_shared' } };

  // The same view the person's phone shows, so an assistant says exactly what the app says.
  app.get('/api/agent/fitness/coach', (c) => withAgent(c, (agent) => !shared(agent) ? NOT_SHARED : agentRead.coach(agent)));
  app.post('/api/agent/fitness/plan/accept', (c) => withBody(c, (agent, body) => !shared(agent) ? NOT_SHARED : agentRead.acceptPlan(agent, body)));
  app.post('/api/agent/fitness/session', (c) => withBody(c, (agent, body) => !shared(agent) ? NOT_SHARED : agentRead.changeSession(agent, body)));
  app.get('/api/agent/fitness/summary', (c) => withAgent(c, (agent) => !shared(agent) ? NOT_SHARED : fitness.summary(agent, { days: c.req.query('days') })));
  app.get('/api/agent/fitness/sets', (c) => withAgent(c, (agent) => !shared(agent) ? NOT_SHARED : fitness.sets(agent, {
    days: c.req.query('days'), exercise: c.req.query('exercise'), limit: c.req.query('limit'),
  })));
  app.get('/api/agent/fitness/workouts', (c) => withAgent(c, (agent) => !shared(agent) ? NOT_SHARED : fitness.workouts(agent, {
    days: c.req.query('days'), limit: c.req.query('limit'),
  })));
  app.get('/api/agent/fitness/body', (c) => withAgent(c, (agent) => !shared(agent) ? NOT_SHARED : fitness.body(agent, {
    days: c.req.query('days'), metric: c.req.query('metric'),
  })));
  app.post('/api/agent/fitness/sets', (c) => withBody(c, (agent, body) => !shared(agent) ? NOT_SHARED : fitness.logSets(agent, body)));
  app.delete('/api/agent/fitness/sets/:id', (c) => withAgent(c, (agent) => !shared(agent) ? NOT_SHARED : fitness.removeSet(agent, c.req.param('id'))));
  app.post('/api/agent/fitness/workouts', (c) => withBody(c, (agent, body) => !shared(agent) ? NOT_SHARED : fitness.logWorkouts(agent, body)));
  app.post('/api/agent/fitness/weigh-in', (c) => withBody(c, (agent, body) => !shared(agent) ? NOT_SHARED : agentRead.weighIn(agent, body)));
  app.post('/api/agent/fitness/body', (c) => withBody(c, (agent, body) => !shared(agent) ? NOT_SHARED : fitness.logBody(agent, body)));
  app.put('/api/agent/fitness/profile', (c) => withBody(c, (agent, body) => !shared(agent) ? NOT_SHARED : fitness.setProfile(agent, body)));
  app.get('/api/agent/fitness/programs', (c) => withAgent(c, (agent) => !shared(agent) ? NOT_SHARED : fitness.programs(agent)));
  app.get('/api/agent/fitness/exercises', (c) => withAgent(c, (agent) => !shared(agent) ? NOT_SHARED : fitness.exercises(agent)));
  app.post('/api/agent/fitness/programs/import', (c) => withBody(c, (agent, body) => !shared(agent) ? NOT_SHARED : fitness.importPrograms(agent, body)));
  app.post('/api/agent/fitness/exercises/import', (c) => withBody(c, (agent, body) => !shared(agent) ? NOT_SHARED : fitness.importExercises(agent, body)));
  app.put('/api/agent/fitness/exercises/muscles', (c) => withBody(c, (agent, body) => !shared(agent) ? NOT_SHARED : fitness.setMuscles(agent, body)));
  app.put('/api/agent/fitness/exercises/load', (c) => withBody(c, (agent, body) => !shared(agent) ? NOT_SHARED : fitness.setLoad(agent, body)));
  app.post('/api/agent/fitness/programs/propose', (c) => withBody(c, (agent, body) => !shared(agent) ? NOT_SHARED : fitness.proposeProgram(agent, body)));
  app.post('/api/agent/fitness/programs/accept', (c) => withBody(c, (agent, body) => !shared(agent) ? NOT_SHARED : fitness.acceptProgram(agent, body)));
  app.put('/api/agent/fitness/gyms', (c) => withBody(c, (agent, body) => !shared(agent) ? NOT_SHARED : fitness.setGym(agent, body)));
  app.put('/api/agent/fitness/plan', (c) => withBody(c, (agent, body) => !shared(agent) ? NOT_SHARED : fitness.setPlan(agent, body)));
}
