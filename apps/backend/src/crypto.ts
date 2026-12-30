import crypto from 'node:crypto';
import { config } from './config';

let cachedKey: Buffer | null = null;

function deriveKey(secret: string): Buffer {
  // Accept 64-hex / 32-byte keys directly, otherwise derive a 32-byte key.
  if (/^[0-9a-fA-F]{64}$/.test(secret)) return Buffer.from(secret, 'hex');
  if (Buffer.byteLength(secret, 'utf8') === 32) return Buffer.from(secret, 'utf8');
  return crypto.createHash('sha256').update(secret).digest();
}

export async function getTokenKey(): Promise<Buffer> {
  if (cachedKey) return cachedKey;
  if (config.tokenKey) {
    cachedKey = deriveKey(config.tokenKey);
    return cachedKey;
  }
  // Fallback: a key generated once and stored in the database (owner_settings) so a
  // deployment without TOKEN_ENCRYPTION_KEY still keeps tokens encrypted and decryptable.
  const { getDb } = await import('../../../packages/db/src/index');
  const db = await getDb();
  const row = await db.get('SELECT value FROM owner_settings WHERE key = ?', ['token_encryption_key']);
  let secret = row?.value;
  if (!secret) {
    secret = crypto.randomBytes(32).toString('hex');
    await db.run('INSERT INTO owner_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ['token_encryption_key', secret]);
  }
  cachedKey = deriveKey(secret);
  return cachedKey;
}

export async function encryptToken(plain: string): Promise<string> {
  const key = await getTokenKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64')}.${tag.toString('base64')}.${ct.toString('base64')}`;
}

export async function decryptToken(enc: string): Promise<string> {
  const key = await getTokenKey();
  const parts = String(enc || '').split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Unsupported token format');
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const ct = Buffer.from(parts[3], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

export function tokenHint(token: string): string {
  const t = String(token || '');
  if (t.length < 10) return '••••';
  return `${t.slice(0, 3)}••••${t.slice(-3)}`;
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256(v: string): string {
  return crypto.createHash('sha256').update(v).digest('hex');
}

// ---------------------------------------------------------------------------
// Secret redaction: used before writing logs or returning diagnostics.
// ---------------------------------------------------------------------------
export const redactText = redactSecrets;

export function redactSecrets(text: string): string {
  let s = String(text ?? '');
  s = s.replace(/([A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{20,})/g, '[REDACTED_TOKEN]');
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]');
  s = s.replace(/(token[=:]\s*)[^\s&"']+/gi, '$1[REDACTED]');
  s = s.replace(/(client_secret[=:]\s*)[^\s&"']+/gi, '$1[REDACTED]');
  if (config.botToken) s = s.split(config.botToken).join('[REDACTED_TOKEN]');
  if (config.discordClientSecret) s = s.split(config.discordClientSecret).join('[REDACTED]');
  if (config.sessionSecret) s = s.split(config.sessionSecret).join('[REDACTED]');
  return s;
}
