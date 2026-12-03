import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// Sessions live only in an encrypted, authenticated cookie (AES-256-GCM), so the portal
// needs no session store. The purpose string is bound in as associated data, so a login
// cookie can never be replayed as a session cookie or the other way around.
// Rotating PORTAL_SESSION_KEY ends every session at once.
export function seal(key, purpose, data, ttlSeconds, now = Date.now()) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(purpose));
  const body = Buffer.from(JSON.stringify({ ...data, exp: now + ttlSeconds * 1000 }));
  const encrypted = Buffer.concat([cipher.update(body), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}

export function unseal(key, purpose, value, now = Date.now()) {
  if (typeof value !== 'string' || value.length < 40 || value.length > 4096) return null;
  try {
    const raw = Buffer.from(value, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(purpose));
    decipher.setAuthTag(raw.subarray(12, 28));
    const data = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
    return typeof data.exp === 'number' && data.exp > now ? data : null;
  } catch {
    return null;
  }
}
