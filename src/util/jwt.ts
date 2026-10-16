import { createHmac } from 'node:crypto';

export type JwtPayload = {
  exp?: number;
  iat?: number;
  sub?: string;
  aud?: string;
  [key: string]: unknown;
}

/**
 * Decodes the payload segment of a JWT without external dependencies.
 */
export function decodeJwtPayload(token: string): JwtPayload | null {
  try {
    const parts = token.split('.');
    if (parts.length < 2) {
      return null;
    }
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = Buffer.from(base64, 'base64').toString('utf8');
    return JSON.parse(json) as JwtPayload;
  } catch {
    return null;
  }
}

/**
 * Signs a payload as an HS256 JWT without external dependencies.
 */
export function signJwtHs256(payload: JwtPayload, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${signature}`;
}

/** Largest delay setTimeout accepts; larger values overflow and fire immediately. */
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * Calculates milliseconds until token expiration with a safety buffer (default 90 seconds),
 * capped to MAX_TIMER_DELAY_MS. If exp cannot be parsed, defaults to 13 minutes (780,000 ms) for safety.
 */
export function getMillisecondsUntilExpiry(token: string, safetyMarginSeconds = 90): number {
  const payload = decodeJwtPayload(token);
  if (!payload || typeof payload.exp !== 'number') {
    return 13 * 60 * 1000;
  }
  const expiryMs = payload.exp * 1000;
  const now = Date.now();
  const targetMs = expiryMs - (safetyMarginSeconds * 1000);
  return Math.min(MAX_TIMER_DELAY_MS, Math.max(0, targetMs - now));
}

/**
 * Returns the token subject (the cloud server id for server access tokens).
 */
export function getSubject(token: string): string | null {
  const sub = decodeJwtPayload(token)?.sub;
  return typeof sub === 'string' && sub !== '' ? sub : null;
}

/**
 * Returns the ISO string of the token expiration date if available.
 */
export function getTokenExpiryIso(token: string): string | null {
  const payload = decodeJwtPayload(token);
  if (!payload || typeof payload.exp !== 'number') {
    return null;
  }
  return new Date(payload.exp * 1000).toISOString();
}
