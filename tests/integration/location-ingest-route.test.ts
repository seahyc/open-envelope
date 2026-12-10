import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { runMigrations } from '../../src/server/db/migrations.js';
import { LOCATION_MAX_BYTES, registerLocationIngestRoute } from '../../src/server/routes/location.js';
import { LocationIngestService } from '../../src/server/services/context/location-ingest.js';
import { createNominatimLookup } from '../../src/server/services/context/nominatim.js';

const SECRET = 'device-secret-1';
const NOW = Date.UTC(2026, 11, 11, 8, 52, 30);
const TST = NOW / 1000;

function basic(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

/** What OwnTracks iOS POSTs in HTTP mode (field list from the OwnTracks Booklet, JSON page). */
function iosLocation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    _type: 'location',
    acc: 13,
    alt: 21,
    batt: 64,
    bs: 1,
    conn: 'w',
    created_at: TST + 3,
    inregions: ['Home'],
    lat: 1.3603,
    lon: 103.9896,
    m: 1,
    t: 'u',
    tid: 'AX',
    topic: 'owntracks/alex-iphone/iphone',
    tst: TST,
    vac: 3,
    vel: 0,
    SSID: 'Example WiFi',
    BSSID: '00:11:22:33:44:55',
    ...overrides,
  };
}

describe('POST /api/ingest/location (OwnTracks HTTP mode)', () => {
  let db: Database.Database;
  let app: Hono<{ Variables: { authUser: string; householdId: string } }>;
  let service: LocationIngestService;
  let triangulated: number;
  const previousFlag = process.env.CONTEXT_LOCATION;

  const post = (payload: unknown, headers: Record<string, string> = { Authorization: basic('alex-iphone', SECRET) }) =>
    app.request('/api/ingest/location', {
      method: 'POST',
      // The app also sends these two on every request.
      headers: { 'Content-Type': 'application/json', 'X-Limit-U': 'alex-iphone', 'X-Limit-D': 'iphone', ...headers },
      body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    });
  const points = () => db.prepare(
    'SELECT member_id, device_id, lat, lng, accuracy_m, recorded_at, received_at, raw_json FROM location_points ORDER BY recorded_at',
  ).all() as Array<Record<string, unknown>>;

  beforeEach(() => {
    process.env.CONTEXT_LOCATION = '1';
    triangulated = 0;
    db = new Database(':memory:');
    runMigrations(db, { quiet: true });
    db.prepare(
      "INSERT INTO household_members (id, name, email, created_at) VALUES ('mem-alex', 'Alex', 'alex@example.com', ?)",
    ).run(NOW);
    service = new LocationIngestService(db, createNominatimLookup({ db }), () => NOW);
    service.upsertDevice('alex-iphone', 'mem-alex', SECRET);
    app = new Hono();
    registerLocationIngestRoute(app, {
      locationIngest: service,
      triangulate: { forRecentTransactions: () => { triangulated += 1; return 0; } },
    });
  });

  afterEach(() => {
    if (previousFlag === undefined) delete process.env.CONTEXT_LOCATION;
    else process.env.CONTEXT_LOCATION = previousFlag;
    db.close();
  });

  it('stores an iOS location and replies with an empty JSON array', async () => {
    const response = await post(iosLocation());
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('x-oe-accepted')).toBe('1');
    expect(await response.json()).toEqual([]);

    const [row] = points();
    expect(row).toMatchObject({
      member_id: 'mem-alex',
      device_id: 'alex-iphone',
      lat: 1.3603,
      lng: 103.9896,
      accuracy_m: 13,
      recorded_at: NOW,
      received_at: NOW,
    });
    // Battery, trigger and the like are kept; network names and the topic are not.
    expect(JSON.parse(row!.raw_json as string)).toEqual({
      lat: 1.3603, lon: 103.9896, tst: TST, acc: 13, tid: 'AX', alt: 21, vel: 0, batt: 64, bs: 1, m: 1, t: 'u', conn: 'w',
    });
    expect(triangulated).toBe(1);
  });

  it('stores a point once when the app sends it again', async () => {
    await post(iosLocation());
    const again = await post(iosLocation());
    expect(again.status).toBe(200);
    expect(again.headers.get('x-oe-accepted')).toBe('0');
    expect(await again.json()).toEqual([]);
    expect(points()).toHaveLength(1);
    await post(iosLocation({ tst: TST + 300, lat: 1.3001 }));
    expect(points()).toHaveLength(2);
  });

  it('replies with an empty array to messages it does not store', async () => {
    for (const payload of [
      { _type: 'status', iOS: { deviceModel: 'synthetic' } },
      { _type: 'transition', event: 'enter', desc: 'Home', tst: TST, lat: 1.36, lon: 103.99 },
      { _type: 'waypoint', desc: 'Home', lat: 1.36, lon: 103.99, rad: 100, tst: TST },
      '',
      '{not json',
    ]) {
      const response = await post(payload);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([]);
    }
    expect(points()).toHaveLength(0);
    expect(triangulated).toBe(0);
  });

  it('does not store a location with a missing or impossible coordinate', async () => {
    for (const overrides of [{ lat: null }, { lon: '' }, { lat: 91 }, { lon: -181 }, { tst: 0 }, { tst: 'soon' }]) {
      const response = await post(iosLocation(overrides));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([]);
    }
    expect(points()).toHaveLength(0);
  });

  it('returns an empty 401 for missing or wrong Basic credentials', async () => {
    for (const headers of [
      { Authorization: '' },
      { Authorization: basic('alex-iphone', 'wrong') },
      { Authorization: basic('nobody', SECRET) },
      { Authorization: `Bearer ${SECRET}` },
    ]) {
      const response = await post(iosLocation(), headers);
      expect(response.status).toBe(401);
      expect(await response.text()).toBe('');
    }
    expect(points()).toHaveLength(0);
  });

  it('returns an empty 404 while the flag is off', async () => {
    process.env.CONTEXT_LOCATION = '0';
    const response = await post(iosLocation());
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('');
  });

  it('throttles with 503 and Retry-After, which the app retries instead of dropping the point', async () => {
    service.rateLimitMax = 1;
    expect((await post(iosLocation())).status).toBe(200);
    const throttled = await post(iosLocation({ tst: TST + 60 }));
    expect(throttled.status).toBe(503);
    expect(throttled.headers.get('retry-after')).toBe('60');
    expect(await throttled.text()).toBe('');
    expect(points()).toHaveLength(1);
  });

  it('refuses an oversize body with 413', async () => {
    const response = await post('x'.repeat(LOCATION_MAX_BYTES + 1));
    expect(response.status).toBe(413);
  });
});
