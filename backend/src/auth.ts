// Merchant accounts and bearer sessions.
// Passwords are hashed with scrypt and stored as salt and hash in hex.
// Session tokens are random 32-byte values; only their SHA-256 hash is
// stored, so a database read never reveals a usable token.

import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from "node:crypto";
import { getApiKeyByHash, getMerchant, nowIso, type ApiKeyRow, type Db, type MerchantRow, type SessionRow } from "./db.js";

const SESSION_DAYS = 7;

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, expected] = stored.split(":");
  if (!salt || !expected) return false;
  const actual = scryptSync(password, salt, 64);
  const expectedBuffer = Buffer.from(expected, "hex");
  if (actual.length !== expectedBuffer.length) return false;
  return timingSafeEqual(actual, expectedBuffer);
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// Email sign-in codes: six digits from the system random source.
// Only a salted hash is stored, in the same salt:hash shape as
// passwords, so a database read never reveals a live code.
export function createSignInCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export function hashSignInCode(code: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = createHash("sha256").update(`${salt}:${code}`).digest("hex");
  return `${salt}:${hash}`;
}

export function verifySignInCode(code: string, stored: string): boolean {
  const [salt, expected] = stored.split(":");
  if (!salt || !expected) return false;
  const actual = createHash("sha256").update(`${salt}:${code}`).digest();
  const expectedBuffer = Buffer.from(expected, "hex");
  if (actual.length !== expectedBuffer.length) return false;
  return timingSafeEqual(actual, expectedBuffer);
}

// Secrets are stored only as SHA-256 hex. The stored hash is what
// lookups match on, so a database read never reveals a usable
// secret for a session, an API key, or a webhook subscription.
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// Creates a session and returns the raw token for the response body.
// The raw token is never stored.
export function createSession(db: Db, merchantId: string): string {
  const token = randomBytes(32).toString("hex");
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  db.prepare("INSERT INTO sessions (token_hash, merchant_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(
    tokenHash(token),
    merchantId,
    createdAt,
    expiresAt,
  );
  return token;
}

// Resolves a bearer token to its merchant, or returns undefined when
// the token is unknown or expired.
export function authenticate(db: Db, token: string): MerchantRow | undefined {
  if (!token) return undefined;
  const session = db.prepare("SELECT * FROM sessions WHERE token_hash = ?").get(tokenHash(token)) as SessionRow | undefined;
  if (!session) return undefined;
  if (session.expires_at <= nowIso()) return undefined;
  return getMerchant(db, session.merchant_id);
}

export function bearerToken(header: string | undefined): string {
  if (!header) return "";
  const parts = header.split(" ");
  if (parts.length !== 2 || parts[0].toLowerCase() !== "bearer") return "";
  return parts[1].trim();
}

export const API_KEY_PREFIX = "rvk_live_";

// A fresh API key secret: the rvk_live_ prefix plus 32 random bytes in
// hex. The secret is returned once at creation and never stored.
export function createApiKeySecret(): string {
  return `${API_KEY_PREFIX}${randomBytes(32).toString("hex")}`;
}

export interface ApiKeyPrincipal {
  key: ApiKeyRow;
  merchant: MerchantRow;
  scopes: string[];
}

export function parseApiKeyScopes(key: ApiKeyRow): string[] {
  try {
    const parsed = JSON.parse(key.scopes_json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((scope): scope is string => typeof scope === "string") : [];
  } catch {
    return [];
  }
}

// Resolves an API key secret to its key record and owner merchant.
// Unknown and revoked keys both resolve to undefined, so callers
// cannot tell them apart. The last-used stamp is written here, in
// the dispatcher before any handler transaction opens, and a
// failure to stamp never fails the request.
export function authenticateApiKey(db: Db, secret: string): ApiKeyPrincipal | undefined {
  if (!secret.startsWith(API_KEY_PREFIX)) return undefined;
  const key = getApiKeyByHash(db, sha256Hex(secret));
  if (!key || key.revoked_at) return undefined;
  const merchant = getMerchant(db, key.merchant_id);
  if (!merchant) return undefined;
  try {
    const usedAt = nowIso();
    db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(usedAt, key.id);
    key.last_used_at = usedAt;
  } catch (error) {
    console.error("API key last-used stamp failed:", error);
  }
  return { key, merchant, scopes: parseApiKeyScopes(key) };
}
