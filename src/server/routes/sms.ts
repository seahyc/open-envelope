import type { Hono } from 'hono';
type App = Hono<{ Variables: { authUser: string; householdId: string } }>;
import { hh } from '../lib/tenancy.js';
import { SMS_MAX_BYTES, type SmsIngestService } from '../services/context/sms-ingest.js';

/**
 * POST /api/ingest/sms sits on the public ingest path (no session, no Access JWT), like the
 * other /api/ingest routes. Auth is the per-feed bearer token checked by the service.
 */
export function registerSmsRoutes(app: App, deps: { sms: SmsIngestService }): void {
  app.post('/api/ingest/sms', async (c) => {
    const declared = Number(c.req.header('content-length'));
    if (Number.isFinite(declared) && declared > SMS_MAX_BYTES) {
      return new Response(null, { status: 413 });
    }
    const raw = Buffer.from(await c.req.arrayBuffer());
    const result = await deps.sms.ingest({ authorization: c.req.header('Authorization') }, raw);
    if (result.body == null) return new Response(null, { status: result.status });
    return c.json(result.body, result.status as 200);
  });

  // Signed-in view of the feed: counts and last-received time only, never message text.
  app.get('/api/connections/sms', (c) => c.json(deps.sms.status(hh())));
}
