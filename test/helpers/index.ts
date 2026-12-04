import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Logging } from 'homebridge';
import { vi } from 'vitest';

export function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

export function makeAccessToken(sub = 'srv_1', ttlSeconds = 900): string {
  return makeJwt({ sub, exp: Math.floor(Date.now() / 1000) + ttlSeconds });
}

export function makeLog(): Logging {
  const log = Object.assign(vi.fn(), {
    prefix: 'test',
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    success: vi.fn(),
    log: vi.fn(),
  });
  return log as unknown as Logging;
}

export function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hm-test-'));
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Writes a minimal Homebridge UI (UIX) install into `dir`, so resolvePlatformUi() finds it. */
export function writeUixConfig(dir: string, serverId: string | undefined = 'srv_1'): void {
  const config = {
    bridge: {},
    platforms: [{ platform: 'config', name: 'Config', port: 8581 }],
    ...(serverId === undefined ? {} : { homemanager: { serverId } }),
  };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(dir, '.uix-secrets'), JSON.stringify({ secretKey: 'test-secret' }));
}
