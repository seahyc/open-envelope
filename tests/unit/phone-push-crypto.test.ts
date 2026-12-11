import { createECDH, createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { openOnDevice, parsePushPublicKey, sealForDevice } from '../../src/server/services/phone/push-crypto.js';

/** Deterministic bytes, so the vector below is stable. */
function counterRand(seed: string): (n: number) => Buffer {
  let counter = 0;
  return (n) => {
    const out = Buffer.alloc(n);
    let filled = 0;
    while (filled < n) {
      const block = createHash('sha256').update(`${seed}:${counter++}`).digest();
      filled += block.copy(out, filled);
    }
    return out;
  };
}

const DEVICE_PRIVATE = createHash('sha256').update('companion-test-device-key').digest();

function deviceKeys() {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(DEVICE_PRIVATE);
  return { privateKey: DEVICE_PRIVATE, publicKey: ecdh.getPublicKey() };
}

describe('phone push encryption', () => {
  it('round-trips to the device key and binds the prompt id', () => {
    const { privateKey, publicKey } = deviceKeys();
    const sealed = sealForDevice('{"body":"On SQ322?"}', publicKey, 'pq_one');
    expect(openOnDevice(sealed, privateKey, 'pq_one')).toBe('{"body":"On SQ322?"}');
    expect(() => openOnDevice(sealed, privateKey, 'pq_two')).toThrow();
  });

  it('uses a fresh ephemeral key per push', () => {
    const { publicKey } = deviceKeys();
    const a = sealForDevice('same', publicKey, 'pq_x');
    const b = sealForDevice('same', publicKey, 'pq_x');
    expect(a.epk).not.toBe(b.epk);
    expect(a.box).not.toBe(b.box);
  });

  it('accepts only uncompressed P-256 points on the curve', () => {
    const { publicKey } = deviceKeys();
    expect(parsePushPublicKey(publicKey.toString('base64'))).not.toBeNull();
    expect(parsePushPublicKey(Buffer.alloc(65, 4).toString('base64'))).toBeNull();
    expect(parsePushPublicKey(publicKey.subarray(0, 33).toString('base64'))).toBeNull();
    expect(parsePushPublicKey(42)).toBeNull();
  });

  // The phone app's Swift tests open this exact vector (Companion repo,
  // Packages/CompanionCore/Tests/CompanionCoreTests/PushCryptoTests.swift).
  it('matches the cross-language vector', () => {
    const { privateKey, publicKey } = deviceKeys();
    // The same shape phone-service.ts seals, so the phone's decoder is tested too.
    const plaintext = JSON.stringify({
      v: 1, agent: 'mamba', title: null, body: "You're at Changi T3. On SQ322 at 23:55?",
      options: [{ id: 'yes', label: 'Yes' }, { id: 'other', label: 'Other flight' }],
      allowText: true, requireUnlock: false, placeLabel: 'Changi T3', expiresAt: 1797000000000,
    });
    const sealed = sealForDevice(plaintext, publicKey, 'pq_vector', counterRand('vector'));
    expect({
      devicePrivateKey: privateKey.toString('base64'),
      devicePublicKey: publicKey.toString('base64'),
      promptId: 'pq_vector',
      ...sealed,
    }).toMatchInlineSnapshot(`
      {
        "box": "KF/aCPdXpf2OH37MhXlnsWtiLDnf7klyxVHjh0vLkk2QXsx2IuB5XEyaip/S47GsD2hsPqWSEidZp4KrYvWAgMZyUEnNPZCjvoVUmEqEyKFq6pJmlzikFB5FkuR90b9qD3l4EA5RS5hJ1rUglqhiHyFlRERqKBGsDy0HJeFfScd5GdY6xOyxgjz3+lEzUKCG8E9rEIfnSh4vCwrV1PKS6dgvYnRzFI+V0ypgHNoz7+54YC39q2LJ3DbjP7Wr68HaOGZ7KbC1YFTmpT3s32SJOjGf25Z0fXhOq63t4DCSchN55HQDTIiDh4fJ9Igv7L4fYPwnuldX1mdEyyfi/G9GVtShSN/ET+RwV9yp2wvFiDhmIHIdxunAsQ==",
        "devicePrivateKey": "ciU/uQTQyAupW1aJ7UUtvrtOq8sAmk/+MxONagT0ReY=",
        "devicePublicKey": "BLx8DYKYNqU2y7k/y4VhXHBQuUatENJyUM8/wUkfVTNc8Z4SBY1slO+oGFUAZOaPuaPvdkF6S4ttTAgin4m5LIw=",
        "epk": "BBqwD2/cKMtHIm/MQ96UWGiue6uPJ5wr25eJhbQ26f/2Cy2pKl0inON14sW6RKPB4YWMh7L3XsSrWTjqVQh++0A=",
        "promptId": "pq_vector",
      }
    `);
    expect(openOnDevice(sealed, privateKey, 'pq_vector')).toContain('SQ322');
  });
});
