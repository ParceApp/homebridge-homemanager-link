import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvePlatformUi, type PlatformUi } from '../src/platformUi/platformUi.ts';
import { UixPlatformUi } from '../src/platformUi/uix/uixPlatformUi.ts';
import { decodeJwtPayload } from '../src/util/jwt.ts';
import { MetricsWorker } from '../src/sessionWorkers/metrics/metricsWorker.ts';
import { makeLog, makeTempDir } from './helpers/index.ts';

const SECRET = 'test-secret';

describe('UixPlatformUi', () => {
  let dir: string;

  const write = (uiBlock: Record<string, unknown> | null, secrets: unknown = { secretKey: SECRET }) => {
    const platforms = uiBlock ? [{ platform: 'config', name: 'Config', ...uiBlock }] : [];
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ bridge: {}, platforms }));
    if (secrets) {
      fs.writeFileSync(path.join(dir, '.uix-secrets'), JSON.stringify(secrets));
    }
  };

  beforeEach(() => {
    dir = makeTempDir();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it('defaults to loopback http on the configured port', () => {
    write({ port: 8581 });
    const ui = resolvePlatformUi(dir);
    expect(ui?.kind).toBe('UIX');
    expect(ui?.endpoint).toEqual({ baseUrl: 'http://127.0.0.1:8581', rejectUnauthorized: true });
  });

  it('uses a specific bind host, brackets IPv6, and treats wildcard binds as loopback', () => {
    write({ port: 1, host: '192.168.1.5' });
    expect(resolvePlatformUi(dir)?.endpoint.baseUrl).toBe('http://192.168.1.5:1');
    write({ port: 1, host: 'fe80::1' });
    expect(resolvePlatformUi(dir)?.endpoint.baseUrl).toBe('http://[fe80::1]:1');
    write({ port: 1, host: '::' });
    expect(resolvePlatformUi(dir)?.endpoint.baseUrl).toBe('http://127.0.0.1:1');
  });

  it('switches to https without certificate checks when ssl is configured', () => {
    write({ port: 8581, ssl: { selfSigned: true } });
    expect(resolvePlatformUi(dir)?.endpoint).toEqual({ baseUrl: 'https://127.0.0.1:8581', rejectUnauthorized: false });
  });

  it('is undefined without a config block, secrets file or secret key', () => {
    write(null);
    expect(resolvePlatformUi(dir)).toBeUndefined();

    fs.rmSync(path.join(dir, '.uix-secrets'));
    write({ port: 8581 }, null);
    expect(resolvePlatformUi(dir)).toBeUndefined();

    write({ port: 8581 }, {});
    expect(resolvePlatformUi(dir)).toBeUndefined();
  });

  it('signs a short-lived service token the UI accepts and renews it before expiry', async () => {
    vi.useFakeTimers();
    write({ port: 8581 });
    const ui = resolvePlatformUi(dir)!;

    const token = await ui.getServiceToken();
    const [header, body, signature] = token.split('.');
    expect(createHmac('sha256', SECRET).update(`${header}.${body}`).digest('base64url')).toBe(signature);

    const payload = decodeJwtPayload(token)!;
    expect(payload.service).toBe('homebridge-homemanager-link');
    expect(payload.instanceId).toBe(createHash('sha256').update(SECRET).digest('hex'));
    expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(300);

    vi.advanceTimersByTime(20_000);
    expect(await ui.getServiceToken()).toBe(token);
    vi.advanceTimersByTime(20_000);
    expect(await ui.getServiceToken()).not.toBe(token);
  });

  it('hands sockets the current token on every handshake instead of baking it into the URL', async () => {
    vi.useFakeTimers();
    write({ port: 8581 });
    const ui = resolvePlatformUi(dir) as UixPlatformUi;
    const socket = ui.getStatusSocket();
    const handshakeToken = () => new Promise<unknown>((resolve) =>
      (socket.auth as (cb: (data: object) => void) => void)((data) => resolve((data as { token: string }).token)));

    expect(socket.io.opts.query).toBeUndefined();
    expect(await handshakeToken()).toBe(await ui.getServiceToken());
    vi.advanceTimersByTime(40_000);
    expect(await handshakeToken()).toBe(await ui.getServiceToken());
  });
});

describe('MetricsWorker platform support', () => {
  const makeWorker = (platformUi: PlatformUi | undefined) => {
    const log = makeLog();
    const worker = new MetricsWorker(platformUi, log);
    return { worker, log };
  };

  it.each([
    ['no UI', undefined],
    ['an unsupported platform', { kind: 'HO', endpoint: { baseUrl: '', rejectUnauthorized: true }, getServiceToken: vi.fn() }],
  ] as const)('warns and collects nothing with %s', async (_, platformUi) => {
    const { worker, log } = makeWorker(platformUi as PlatformUi | undefined);
    await worker.start();
    expect(log.warn).toHaveBeenCalledOnce();
    const publish = { publishSystemInfo: true, publishSystemStatus: true, publishIntegrations: true, publishBridges: true };
    const settings = { ...publish, maxEventReportsPerUpdateInterval: 1 };
    expect(await worker.collect(settings)).toEqual({});
    expect(await worker.shutdownReport()).toBeUndefined();
  });
});
