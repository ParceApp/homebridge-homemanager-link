import { describe, expect, it } from 'vitest';
import { normalizeApiBaseUrl } from '../src/shared/noremalizeApiUrl.js';

describe('normalizeApiBaseUrl', () => {
  it('appends /v1 and strips trailing slashes', () => {
    expect(normalizeApiBaseUrl('https://api.example.com/')).toBe('https://api.example.com/v1');
    expect(normalizeApiBaseUrl(' https://api.example.com/v1/ ')).toBe('https://api.example.com/v1');
  });

  it('allows http only for loopback hosts', () => {
    expect(normalizeApiBaseUrl('http://localhost:3003/v1')).toBe('http://localhost:3003/v1');
    expect(normalizeApiBaseUrl('http://127.0.0.1:3003')).toBe('http://127.0.0.1:3003/v1');
    expect(normalizeApiBaseUrl('http://[::1]:3003')).toBe('http://[::1]:3003/v1');
    expect(() => normalizeApiBaseUrl('http://api.example.com/v1')).toThrow(/https/);
    expect(() => normalizeApiBaseUrl('ftp://localhost')).toThrow(/https/);
    expect(() => normalizeApiBaseUrl('not a url')).toThrow(/Invalid/);
  });
});
