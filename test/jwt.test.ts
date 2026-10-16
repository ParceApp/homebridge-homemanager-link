import { describe, expect, it } from 'vitest';
import { decodeJwtPayload, getMillisecondsUntilExpiry, getSubject, getTokenExpiryIso, MAX_TIMER_DELAY_MS } from '../src/util/jwt.js';

describe('JWT Utilities', () => {
  function makeMockJwt(payload: Record<string, unknown>): string {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = 'mock_signature';
    return `${header}.${body}.${sig}`;
  }

  it('correctly decodes payload from a valid JWT', () => {
    const exp = Math.floor(Date.now() / 1000) + 900;
    const token = makeMockJwt({ sub: 'server_123', exp, aud: 'homemanager' });
    const payload = decodeJwtPayload(token);

    expect(payload).not.toBeNull();
    expect(payload?.sub).toBe('server_123');
    expect(payload?.exp).toBe(exp);
    expect(payload?.aud).toBe('homemanager');
  });

  it('returns null for malformed tokens', () => {
    expect(decodeJwtPayload('invalid-token')).toBeNull();
    expect(decodeJwtPayload('')).toBeNull();
    expect(decodeJwtPayload('abc.def')).toBeNull();
  });

  it('calculates milliseconds until expiry with safety margin', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = nowSec + 300; // 5 min in future
    const token = makeMockJwt({ exp });

    // With 90s safety margin: 300s - 90s = 210s = 210,000 ms
    const ms = getMillisecondsUntilExpiry(token, 90);
    expect(ms).toBeGreaterThan(200000);
    expect(ms).toBeLessThanOrEqual(210000);
  });

  it('returns 0 when token is already expired or within safety margin', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = nowSec + 30; // 30s in future, but margin is 90s
    const token = makeMockJwt({ exp });

    const ms = getMillisecondsUntilExpiry(token, 90);
    expect(ms).toBe(0);
  });

  it('provides ISO string for expiration date', () => {
    const exp = 1776000000;
    const token = makeMockJwt({ exp });
    const iso = getTokenExpiryIso(token);
    expect(iso).toBe(new Date(exp * 1000).toISOString());
  });

  it('caps the delay so setTimeout cannot overflow', () => {
    const exp = Math.floor(Date.now() / 1000) + 60 * 24 * 3600; // 60 days
    expect(getMillisecondsUntilExpiry(makeMockJwt({ exp }))).toBe(MAX_TIMER_DELAY_MS);
  });

  it('extracts the subject', () => {
    expect(getSubject(makeMockJwt({ sub: 'srv_9' }))).toBe('srv_9');
    expect(getSubject(makeMockJwt({ sub: '' }))).toBeNull();
    expect(getSubject(makeMockJwt({}))).toBeNull();
    expect(getSubject('garbage')).toBeNull();
  });
});
