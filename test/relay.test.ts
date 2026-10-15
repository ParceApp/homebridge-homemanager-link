import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HomemanagerCore } from '../src/core.js';
import { LinkClient } from '../src/homebridge-ui/linkClient.js';
import { writeJsonAtomic } from '../src/shared/fileStore.js';
import { resolvePaths } from '../src/shared/paths.js';
import type { PluginStatus } from '../src/shared/protocol.js';
import { jsonResponse, makeAccessToken, makeLog, makeTempDir } from './helpers/index.js';

describe('UI relay (LinkClient <-> RequestInbox)', () => {
  let storagePath: string;
  let core: HomemanagerCore;
  let client: LinkClient;

  beforeEach(() => {
    storagePath = makeTempDir();
    core = new HomemanagerCore({ storagePath, apiBaseUrl: 'http://localhost:3003/v1', log: makeLog() });
    client = new LinkClient(storagePath, { responseTimeoutMs: 3_000, pollIntervalMs: 20 });
  });

  afterEach(() => {
    core.stop();
    vi.restoreAllMocks();
    fs.rmSync(storagePath, { recursive: true, force: true });
  });

  it('reports PLUGIN_NOT_RUNNING when the platform never started', async () => {
    expect(client.getStatus().pluginRunning).toBe(false);
    await expect(client.submit('claim', 'reg')).rejects.toMatchObject({ code: 'PLUGIN_NOT_RUNNING' });
    expect(fs.existsSync(resolvePaths(storagePath).requests)).toBe(false);
  });

  it('reports PLUGIN_NOT_RUNNING for a stale heartbeat', async () => {
    core.start();
    core.stop();
    const paths = resolvePaths(storagePath);
    const status = JSON.parse(fs.readFileSync(paths.status, 'utf8')) as PluginStatus;
    writeJsonAtomic(paths.status, { ...status, heartbeatAt: new Date(Date.now() - 10 * 60_000).toISOString() });

    expect(client.getStatus().pluginRunning).toBe(false);
  });

  it('claims and unlinks end to end through request files', async () => {
    core.start();
    expect(client.getStatus()).toMatchObject({ state: 'UNPAIRED', pluginRunning: true });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ tokens: { accessToken: makeAccessToken('srv_e2e'), refreshToken: 'ref' } }, 201),
    );
    const linked = await client.submit('claim', 'reg_abc');
    expect(linked).toMatchObject({ state: 'ACTIVE', serverId: 'srv_e2e', pluginRunning: true });

    const paths = resolvePaths(storagePath);
    expect(fs.readdirSync(paths.requests)).toEqual([]);
    expect(fs.readFileSync(paths.status, 'utf8')).not.toContain('ref');

    await expect(client.submit('claim', 'reg_again')).rejects.toMatchObject({ code: 'ALREADY_LINKED' });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({}, 200));
    const unlinked = await client.submit('unlink');
    expect(unlinked).toMatchObject({ state: 'UNPAIRED', serverId: null });
  });

  it('shows an unreadable credentials file as RELINK_REQUIRED and lets a claim replace it', async () => {
    const paths = resolvePaths(storagePath);
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(paths.credentials, 'garbage');
    core.start();
    expect(client.getStatus().state).toBe('RELINK_REQUIRED');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ tokens: { accessToken: makeAccessToken('srv_fixed'), refreshToken: 'ref' } }, 201),
    );
    expect(await client.submit('claim', 'reg')).toMatchObject({ state: 'ACTIVE', serverId: 'srv_fixed' });
  });

  it('drops expired and malformed requests without executing them', async () => {
    const paths = resolvePaths(storagePath);
    writeJsonAtomic(path.join(paths.requests, 'old.json'), {
      id: 'old', type: 'claim', registrationToken: 'reg', createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    });
    writeJsonAtomic(path.join(paths.requests, 'bad.json'), { nope: true });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    core.start();
    await core.processRequests();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(fs.readdirSync(paths.requests)).toEqual([]);
  });

  it('processes requests that were queued before the platform started', async () => {
    const paths = resolvePaths(storagePath);
    writeJsonAtomic(path.join(paths.requests, 'early.json'), {
      id: 'early', type: 'claim', registrationToken: 'reg', createdAt: new Date().toISOString(),
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ tokens: { accessToken: makeAccessToken('srv_early'), refreshToken: 'ref' } }, 201),
    );

    core.start();
    await core.processRequests();

    const status = JSON.parse(fs.readFileSync(paths.status, 'utf8')) as PluginStatus;
    expect(status.recentResults).toContainEqual({ requestId: 'early', ok: true });
    expect(status.state).toBe('ACTIVE');
  });
});
