import type { Hono } from 'hono';
type App = Hono<{ Variables: { authUser: string; householdId: string } }>;
import { runWithHouseholdAsync } from '../lib/tenancy.js';
import { LOCATION_THROTTLE_STATUS, type LocationIngestService } from '../services/context/location-ingest.js';
import type { TriangulateService } from '../services/context/triangulate.js';

/** Largest OwnTracks POST we read. A location message is a few hundred bytes. */
export const LOCATION_MAX_BYTES = 256 * 1024;

/**
 * POST /api/ingest/location: the OwnTracks apps in HTTP mode (OwnTracks Booklet, "HTTP").
 * One JSON message per POST, HTTP Basic auth, and the reply is a JSON array of messages
 * for the device. iOS treats a bare JSON object as one such message, so we send `[]`.
 */
export function registerLocationIngestRoute(
  app: App,
  deps: {
    locationIngest: Pick<LocationIngestService, 'ingest'>;
    triangulate: Pick<TriangulateService, 'forRecentTransactions'>;
  },
): void {
  app.post('/api/ingest/location', async (c) => {
    const declared = Number(c.req.header('content-length'));
    if (Number.isFinite(declared) && declared > LOCATION_MAX_BYTES) {
      return new Response(null, { status: 413 });
    }
    const raw = Buffer.from(await c.req.arrayBuffer());
    if (raw.length > LOCATION_MAX_BYTES) return new Response(null, { status: 413 });
    // The apps also POST zero-length bodies (a deleted friend); those parse to nothing.
    let body: unknown = null;
    try {
      body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) as unknown : null;
    } catch {
      body = null;
    }
    const result = await deps.locationIngest.ingest(
      { authorization: c.req.header('Authorization') },
      body,
    );
    if (result.status === 401 || result.status === 404) {
      return new Response(null, { status: result.status });
    }
    if (result.status === LOCATION_THROTTLE_STATUS) {
      return new Response(null, { status: result.status, headers: { 'Retry-After': '60' } });
    }
    if ((result.accepted ?? 0) > 0) {
      await runWithHouseholdAsync(result.householdId || 'hh-none', async () => {
        deps.triangulate.forRecentTransactions();
      });
    }
    c.header('X-OE-Accepted', String(result.accepted ?? 0));
    return c.json([], 200);
  });
}
