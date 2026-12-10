import { describe, it, expect } from 'vitest';
import {
  encryptOwnTracksPayload,
  decryptOwnTracksPayload,
  parseEncryptKey,
  parseOwnTracksBody,
  unwrapOwnTracksPayload,
} from '../../src/server/services/context/owntracks.js';

describe('OwnTracks payload helpers', () => {
  it('parses a 64-char hex key', () => {
    const hex = 'ab'.repeat(32);
    const key = parseEncryptKey(hex);
    expect(key).not.toBeNull();
    expect(key).toHaveLength(32);
    expect(Buffer.from(key!).toString('hex')).toBe(hex);
  });

  it('parses standard base64 of 32 bytes', () => {
    const raw = Buffer.alloc(32, 9);
    const key = parseEncryptKey(raw.toString('base64'));
    expect(key).toEqual(new Uint8Array(raw));
  });

  it('NUL-pads an OwnTracks passphrase to 32 bytes', () => {
    const key = parseEncryptKey('mysecreTpass01');
    expect(key).not.toBeNull();
    expect(key).toHaveLength(32);
    expect(Buffer.from(key!.subarray(0, 14)).toString('utf8')).toBe('mysecreTpass01');
    expect(key!.subarray(14).every((b) => b === 0)).toBe(true);
  });

  it('rejects an empty or over-long passphrase', () => {
    expect(parseEncryptKey('')).toBeNull();
    expect(parseEncryptKey('x'.repeat(33))).toBeNull();
  });

  it('round-trips secretbox with a passphrase key', () => {
    const key = parseEncryptKey('device-passphrase-1')!;
    const payload = { _type: 'location', lat: 1.36, lon: 103.99, tst: 1_771_000_000 };
    const data = encryptOwnTracksPayload(payload, key);
    expect(decryptOwnTracksPayload(data, key)).toEqual(payload);
  });

  it('unwraps a single encrypted object and an offline-queue array', () => {
    const key = parseEncryptKey('queue-secret')!;
    const loc = { _type: 'location', lat: 1.36, lon: 103.99, tst: 1_771_000_000 };
    const data = encryptOwnTracksPayload(loc, key);
    expect(unwrapOwnTracksPayload({ _type: 'encrypted', data }, key)).toEqual(loc);
    const batch = unwrapOwnTracksPayload(
      [{ _type: 'encrypted', data }, { _type: 'lwt', tst: 1 }],
      key,
    ) as unknown[];
    expect(batch[0]).toEqual(loc);
    expect(batch[1]).toEqual({ _type: 'lwt', tst: 1 });
  });

  it('throws when encrypted payload has no key or garbage data', () => {
    expect(() => unwrapOwnTracksPayload({ _type: 'encrypted', data: 'xxxx' }, undefined)).toThrow();
    const key = parseEncryptKey('queue-secret')!;
    expect(() => unwrapOwnTracksPayload({ _type: 'encrypted', data: 'not-a-box' }, key)).toThrow();
  });

  it('keeps location points from a mixed array and drops other types', () => {
    const points = parseOwnTracksBody([
      { _type: 'location', lat: 1.36, lon: 103.99, tst: 10 },
      { _type: 'cmd', action: 'dump' },
      { _type: 'lwt', tst: 11 },
    ]);
    expect(points).toEqual([{ lat: 1.36, lon: 103.99, tst: 10, acc: undefined, tid: undefined, _type: 'location' }]);
  });

  it('keeps the small optional fields and drops everything else', () => {
    const [point] = parseOwnTracksBody({
      _type: 'location', lat: '1.36', lon: 103.99, tst: 1_771_000_000, acc: 13, tid: 'AX',
      batt: 64, bs: 1, vel: 0, alt: 21, cog: 270, m: 1, t: 'u', conn: 'w',
      topic: 'owntracks/alex/iphone', SSID: 'Example WiFi', BSSID: '00:11:22:33:44:55', inregions: ['Home'],
    });
    expect(point).toEqual({
      lat: 1.36, lon: 103.99, tst: 1_771_000_000, acc: 13, tid: 'AX', _type: 'location',
      extra: { alt: 21, vel: 0, cog: 270, batt: 64, bs: 1, m: 1, t: 'u', conn: 'w' },
    });
  });

  it('skips a location whose coordinates or time are missing or out of range', () => {
    const base = { _type: 'location', lat: 1.36, lon: 103.99, tst: 1_771_000_000 };
    for (const bad of [
      { ...base, lat: null }, { ...base, lon: undefined }, { ...base, lat: '' }, { ...base, lat: true },
      { ...base, lat: 90.5 }, { ...base, lon: 181 }, { ...base, tst: 0 }, { ...base, tst: null },
    ]) {
      expect(parseOwnTracksBody(bad)).toEqual([]);
    }
    expect(parseOwnTracksBody({ ...base, lng: 103.99, lon: undefined })).toHaveLength(1);
  });
});
