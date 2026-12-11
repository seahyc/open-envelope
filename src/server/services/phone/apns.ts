import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http2 from 'node:http2';
import { logger } from '../../lib/logger.js';

/**
 * Apple Push Notification service over HTTP/2 with token (JWT) auth.
 * Apple's docs: "Sending notification requests to APNs" and "Establishing a token-based
 * connection to APNs". One .p8 key signs for every app on the team.
 */
export type ApnsEnv = 'production' | 'sandbox';

export interface ApnsRequest {
  token: string;
  env: ApnsEnv;
  topic: string;
  payload: Record<string, unknown>;
  pushType: 'alert' | 'background';
  priority: 5 | 10;
  collapseId?: string;
  expiresAt?: number;
}

export interface ApnsResult {
  ok: boolean;
  status: number;
  /** Apple's reason string on failure, e.g. BadDeviceToken, Unregistered. */
  reason?: string;
}

export type ApnsTransport = (request: ApnsRequest) => Promise<ApnsResult>;

export interface ApnsConfig {
  keyId: string;
  teamId: string;
  key: KeyObject;
}

const HOSTS: Record<ApnsEnv, string> = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com',
};
/** Apple refuses tokens older than an hour and throttles refreshes more often than every 20 minutes. */
const JWT_REFRESH_MS = 40 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Reads `APNS_KEY_ID`, `APNS_TEAM_ID` and the key from `APNS_KEY_P8` (PEM text, `\n` escapes
 * allowed) or `APNS_KEY_PATH`. Returns null when push is not configured.
 */
export function apnsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ApnsConfig | null {
  const keyId = env.APNS_KEY_ID?.trim();
  const teamId = env.APNS_TEAM_ID?.trim();
  let pem = env.APNS_KEY_P8?.trim().replace(/\\n/g, '\n');
  if (!pem && env.APNS_KEY_PATH) {
    try {
      pem = readFileSync(env.APNS_KEY_PATH, 'utf8');
    } catch {
      logger.warn('APNs key file unreadable');
      return null;
    }
  }
  if (!keyId || !teamId || !pem) return null;
  try {
    return { keyId, teamId, key: createPrivateKey(pem) };
  } catch {
    logger.warn('APNs key is not a valid .p8 private key');
    return null;
  }
}

export function apnsJwt(config: ApnsConfig, nowMs: number): string {
  const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = b64({ alg: 'ES256', kid: config.keyId });
  const claims = b64({ iss: config.teamId, iat: Math.floor(nowMs / 1000) });
  const signature = sign('sha256', Buffer.from(`${head}.${claims}`), { key: config.key, dsaEncoding: 'ieee-p1363' });
  return `${head}.${claims}.${signature.toString('base64url')}`;
}

export function createApnsTransport(
  config: ApnsConfig,
  now: () => number = () => Date.now(),
  /** Tests point this at a local HTTP/2 server. */
  hosts: Record<ApnsEnv, string> = HOSTS,
): ApnsTransport {
  let jwt: { value: string; at: number } | null = null;
  const sessions = new Map<ApnsEnv, http2.ClientHttp2Session>();

  const bearer = () => {
    const t = now();
    if (!jwt || t - jwt.at > JWT_REFRESH_MS) jwt = { value: apnsJwt(config, t), at: t };
    return jwt.value;
  };

  const session = (env: ApnsEnv) => {
    const existing = sessions.get(env);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const created = http2.connect(hosts[env]);
    created.on('error', (error) => {
      logger.warn('APNs connection error', { env, error: error.message });
      sessions.delete(env);
    });
    created.on('close', () => sessions.delete(env));
    // Do not hold the process open for an idle push connection.
    created.unref();
    sessions.set(env, created);
    return created;
  };

  return (request) => new Promise<ApnsResult>((resolve) => {
    let settled = false;
    const done = (result: ApnsResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      const headers: http2.OutgoingHttpHeaders = {
        ':method': 'POST',
        ':path': `/3/device/${request.token}`,
        authorization: `bearer ${bearer()}`,
        'apns-topic': request.topic,
        'apns-push-type': request.pushType,
        'apns-priority': String(request.priority),
        'content-type': 'application/json',
      };
      if (request.collapseId) headers['apns-collapse-id'] = request.collapseId;
      if (request.expiresAt) headers['apns-expiration'] = String(Math.floor(request.expiresAt / 1000));
      const stream = session(request.env).request(headers);
      stream.setTimeout(REQUEST_TIMEOUT_MS, () => {
        stream.close(http2.constants.NGHTTP2_CANCEL);
        done({ ok: false, status: 0, reason: 'Timeout' });
      });
      let status = 0;
      let body = '';
      stream.on('response', (responseHeaders) => {
        status = Number(responseHeaders[':status'] ?? 0);
      });
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        if (body.length < 4096) body += chunk;
      });
      stream.on('end', () => {
        if (status === 200) return done({ ok: true, status });
        let reason: string | undefined;
        try {
          reason = (JSON.parse(body) as { reason?: string }).reason;
        } catch {
          reason = undefined;
        }
        // Sign a fresh token on the next push instead of failing until the refresh interval.
        if (reason === 'ExpiredProviderToken' || reason === 'InvalidProviderToken') jwt = null;
        done({ ok: false, status, reason });
      });
      stream.on('error', (error) => done({ ok: false, status: 0, reason: error.message }));
      stream.end(JSON.stringify(request.payload));
    } catch (error) {
      done({ ok: false, status: 0, reason: error instanceof Error ? error.message : String(error) });
    }
  });
}
