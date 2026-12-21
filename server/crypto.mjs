import crypto from 'node:crypto';

const PBKDF2_ITER = 310000;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32).toString('hex');
  return { salt, hash };
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.salt || !stored.hash) return false;
  const derived = crypto.scryptSync(password, stored.salt, 32);
  const expected = Buffer.from(stored.hash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function deriveEndpointKey(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.pbkdf2Sync(password, salt, PBKDF2_ITER, 32, 'sha256');
  return {
    iter: PBKDF2_ITER,
    salt: salt.toString('base64'),
    keyHex: key.toString('hex')
  };
}

export function encryptEndpointWithKey(url, endpointKeyInfo) {
  const key = Buffer.from(endpointKeyInfo.keyHex, 'hex');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plain = JSON.stringify({ url, ts: Date.now() });
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  // Web Crypto AES-GCM expects ciphertext || 16-byte tag
  const combined = Buffer.concat([enc, tag]);
  return {
    v: 1,
    iter: endpointKeyInfo.iter,
    salt: endpointKeyInfo.salt,
    iv: iv.toString('base64'),
    ct: combined.toString('base64'),
    updatedAt: new Date().toISOString()
  };
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function generateTempPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(12);
  let out = '';
  for (let i = 0; i < 12; i++) {
    out += chars[bytes[i] % chars.length];
    if (i === 3 || i === 7) out += '-';
  }
  return out;
}
