import { generateKeyPairSync, verify } from 'node:crypto';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { apnsConfigFromEnv, apnsJwt, createApnsTransport, type ApnsConfig } from '../../src/server/services/phone/apns.js';

function testKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { privateKey, publicKey, pem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}

describe('APNs token auth', () => {
  it('reads the key from env, with escaped newlines', () => {
    const { pem } = testKey();
    const config = apnsConfigFromEnv({ APNS_KEY_ID: 'KEY1234567', APNS_TEAM_ID: 'TEAM123456', APNS_KEY_P8: pem.replace(/\n/g, '\\n') });
    expect(config?.keyId).toBe('KEY1234567');
    expect(apnsConfigFromEnv({ APNS_KEY_ID: 'K', APNS_TEAM_ID: 'T' })).toBeNull();
    expect(apnsConfigFromEnv({ APNS_KEY_ID: 'K', APNS_TEAM_ID: 'T', APNS_KEY_P8: 'not a key' })).toBeNull();
  });

  it('signs an ES256 JWT Apple can verify', () => {
    const { privateKey, publicKey } = testKey();
    const jwt = apnsJwt({ keyId: 'KEY1234567', teamId: 'TEAM123456', key: privateKey }, Date.UTC(2026, 11, 11));
    const [head, claims, sig] = jwt.split('.');
    expect(JSON.parse(Buffer.from(head!, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'KEY1234567' });
    expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toEqual({ iss: 'TEAM123456', iat: Date.UTC(2026, 11, 11) / 1000 });
    const ok = verify('sha256', Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig!, 'base64url'));
    expect(ok).toBe(true);
  });
});

describe('APNs transport', () => {
  let server: http2.Http2Server | null = null;
  const sessions: http2.ServerHttp2Session[] = [];
  afterEach(() => new Promise<void>((resolve) => {
    for (const session of sessions.splice(0)) session.destroy();
    if (server) server.close(() => resolve());
    else resolve();
  }));

  async function fakeApple(reply: (headers: http2.IncomingHttpHeaders, body: string) => { status: number; body?: string }) {
    const seen: Array<{ headers: http2.IncomingHttpHeaders; body: string }> = [];
    server = http2.createServer();
    server.on('session', (session) => sessions.push(session));
    server.on('stream', (stream, headers) => {
      let body = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => { body += chunk; });
      stream.on('end', () => {
        seen.push({ headers, body });
        const result = reply(headers, body);
        stream.respond({ ':status': result.status });
        stream.end(result.body ?? '');
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { seen, hosts: { production: url, sandbox: url } };
  }

  it('posts the payload with the APNs headers', async () => {
    const { privateKey } = testKey();
    const config: ApnsConfig = { keyId: 'KEY1234567', teamId: 'TEAM123456', key: privateKey };
    const { seen, hosts } = await fakeApple(() => ({ status: 200 }));
    const send = createApnsTransport(config, () => Date.UTC(2026, 11, 11), hosts);
    const result = await send({
      token: 'ab'.repeat(32), env: 'production', topic: 'com.example.app', pushType: 'alert', priority: 10,
      collapseId: 'pq_1', expiresAt: Date.UTC(2026, 11, 11, 4), payload: { aps: { alert: 'hi' } },
    });
    expect(result).toEqual({ ok: true, status: 200 });
    expect(seen[0]!.headers[':path']).toBe(`/3/device/${'ab'.repeat(32)}`);
    expect(seen[0]!.headers['apns-topic']).toBe('com.example.app');
    expect(seen[0]!.headers['apns-push-type']).toBe('alert');
    expect(seen[0]!.headers['apns-collapse-id']).toBe('pq_1');
    expect(seen[0]!.headers['apns-expiration']).toBe(String(Date.UTC(2026, 11, 11, 4) / 1000));
    expect(String(seen[0]!.headers.authorization)).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(JSON.parse(seen[0]!.body)).toEqual({ aps: { alert: 'hi' } });
  });

  it("returns Apple's reason on failure", async () => {
    const { privateKey } = testKey();
    const { hosts } = await fakeApple(() => ({ status: 410, body: '{"reason":"Unregistered"}' }));
    const send = createApnsTransport({ keyId: 'K', teamId: 'T', key: privateKey }, () => 0, hosts);
    const result = await send({ token: 'cd'.repeat(32), env: 'sandbox', topic: 't', pushType: 'alert', priority: 10, payload: {} });
    expect(result).toEqual({ ok: false, status: 410, reason: 'Unregistered' });
  });
});
