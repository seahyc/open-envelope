import { createCipheriv, createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Push payload encryption for the phone app, so Apple's push service only carries ciphertext.
 *
 * The phone holds a P-256 key pair and registers the public half (X9.63, 65 bytes, base64).
 * Each push uses a fresh ephemeral key: ECDH, then HKDF-SHA256 (empty salt) to a 32-byte key,
 * then AES-256-GCM. The prompt id is bound in as associated data, so a ciphertext cannot be
 * replayed under another prompt's id. The server stores only public keys.
 *
 * Wire form: `{ epk: base64(ephemeral public, X9.63), box: base64(nonce(12) | ciphertext | tag(16)) }`,
 * which is CryptoKit's `AES.GCM.SealedBox.combined` layout.
 */
export const PUSH_CRYPTO_VERSION = 'oe-push-v1';

export interface SealedPush {
  epk: string;
  box: string;
}

export function parsePushPublicKey(raw: unknown): Buffer | null {
  if (typeof raw !== 'string' || raw.length > 200) return null;
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 65 || key[0] !== 0x04) return null;
  try {
    // Rejects points that are not on the curve.
    const probe = createECDH('prime256v1');
    probe.generateKeys();
    probe.computeSecret(key);
  } catch {
    return null;
  }
  return key;
}

function deriveKey(shared: Buffer, promptId: string): Buffer {
  return Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.from(`${PUSH_CRYPTO_VERSION}:${promptId}`), 32));
}

function aad(promptId: string): Buffer {
  return Buffer.from(`${PUSH_CRYPTO_VERSION}:${promptId}`);
}

export function sealForDevice(
  plaintext: string,
  devicePublicKey: Buffer,
  promptId: string,
  rand: (n: number) => Buffer = randomBytes,
): SealedPush {
  const ephemeral = createECDH('prime256v1');
  ephemeral.setPrivateKey(ephemeralScalar(rand));
  const shared = ephemeral.computeSecret(devicePublicKey);
  const key = deriveKey(shared, promptId);
  const nonce = rand(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad(promptId));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    epk: ephemeral.getPublicKey().toString('base64'),
    box: Buffer.concat([nonce, ciphertext, tag]).toString('base64'),
  };
}

/** The phone's side, here so tests can check a round trip. */
export function openOnDevice(sealed: SealedPush, devicePrivateKey: Buffer, promptId: string): string {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(devicePrivateKey);
  const shared = ecdh.computeSecret(Buffer.from(sealed.epk, 'base64'));
  const key = deriveKey(shared, promptId);
  const box = Buffer.from(sealed.box, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, box.subarray(0, 12));
  decipher.setAAD(aad(promptId));
  decipher.setAuthTag(box.subarray(box.length - 16));
  return Buffer.concat([decipher.update(box.subarray(12, box.length - 16)), decipher.final()]).toString('utf8');
}

/** A valid P-256 private scalar from the random source (retries the rare out-of-range draw). */
function ephemeralScalar(rand: (n: number) => Buffer): Buffer {
  for (let i = 0; i < 8; i += 1) {
    const candidate = rand(32);
    try {
      createECDH('prime256v1').setPrivateKey(candidate);
      return candidate;
    } catch {
      // out of range; draw again
    }
  }
  throw new Error('Could not draw an ephemeral key');
}
