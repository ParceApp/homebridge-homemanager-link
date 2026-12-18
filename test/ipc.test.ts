import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HomemanagerLinkCore } from '../src/core.ts';
import { IpcClient } from '../src/homebridge-ui/ipcClient.ts';
import { connectTo, ipcEndpoints, readFrame } from '../src/shared/ipc/socket.ts';
import { resolvePaths } from '../src/shared/paths.ts';
import { jsonResponse, makeAccessToken, makeLog, makeTempDir, writeUixConfig } from './helpers/index.ts';
import axios from 'axios';
import { MetricsWorker } from '../src/sessionWorkers/metrics/metricsWorker.ts';
import { ReportWorker } from '../src/sessionWorkers/report/reportWorker.ts';

axios.defaults.adapter = 'fetch';

async function rawRequest(storagePath: string, payload: string): Promise<unknown> {
  const socket = await connectTo(ipcEndpoints(storagePath)[0].path, 1_000);
  const reply = readFrame(socket);
  socket.write(payload);
  try {
    return JSON.parse(await reply);
  } finally {
    socket.destroy();
  }
}

describe('IPC (IpcClient <-> IpcService)', () => {
  let storagePath: string;
  let core: HomemanagerLinkCore;
  let client: IpcClient;

  beforeEach(() => {
    storagePath = makeTempDir();
    writeUixConfig(storagePath);
    // Session workers would call the platform UI and the cloud; these tests cover only the IPC path.
    for (const worker of [MetricsWorker, ReportWorker]) {
      vi.spyOn(worker.prototype, 'start').mockResolvedValue();
      vi.spyOn(worker.prototype, 'stop').mockResolvedValue();
      vi.spyOn(worker.prototype, 'beforeShutdown').mockResolvedValue();
    }
    core = new HomemanagerLinkCore({ storagePath, apiBaseUrl: 'http://localhost:3003/v1', log: makeLog() });
    client = new IpcClient(storagePath, { responseTimeoutMs: 3_000 });
  });

  afterEach(() => {
    core.stop();
    vi.restoreAllMocks();
    fs.rmSync(storagePath, { recursive: true, force: true });
  });

  it('reports PLUGIN_NOT_RUNNING when the platform never started', async () => {
    expect((await client.getStatus()).state).toBe('NOT_RUNNING');
    await expect(client.submit('claim', 'reg')).rejects.toMatchObject({ code: 'PLUGIN_NOT_RUNNING' });
  });

  it('reports PLUGIN_NOT_RUNNING after the platform stopped and removes the socket', async () => {
    await core.start();
    const socketPath = ipcEndpoints(storagePath)[0].path;
    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);
    core.stop();

    expect(fs.existsSync(socketPath)).toBe(false);
    expect((await client.getStatus()).state).toBe('NOT_RUNNING');
  });

  it('claims and unlinks end to end', async () => {
    await core.start();
    expect(await client.getStatus()).toMatchObject({ state: 'UNPAIRED' });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ tokens: { accessToken: makeAccessToken('srv_1'), refreshToken: 'ref' } }, 201),
    );
    const linked = await client.submit('claim', makeAccessToken('srv_1'));
    expect(linked).toMatchObject({ state: 'ACTIVE', serverId: 'srv_1' });
    expect(JSON.stringify(linked)).not.toContain('ref');
    expect(fs.readdirSync(resolvePaths(storagePath).dir).sort()).toEqual(['credentials.json', 'ipc.sock']);

    await expect(client.submit('claim', makeAccessToken('srv_1'))).rejects.toMatchObject({ code: 'ALREADY_LINKED' });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({}, 200));
    const unlinked = await client.submit('unlink');
    expect(unlinked).toMatchObject({ state: 'UNPAIRED', serverId: null });
  });

  it('triggers a subscription refresh and answers with the current status', async () => {
    const refresh = vi.spyOn(ReportWorker.prototype, 'refreshSubscription').mockReturnValue();
    await core.start();

    expect(await client.submit('refresh-subscription')).toMatchObject({ state: 'UNPAIRED' });
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('pushes the status once and then only when it changes', async () => {
    const pushed: string[] = [];
    const timer = client.watchStatus((status) => pushed.push(status.state), 10);
    try {
      await vi.waitFor(() => expect(pushed).toEqual(['NOT_RUNNING']));

      await core.start();
      await vi.waitFor(() => expect(pushed).toEqual(['NOT_RUNNING', 'UNPAIRED']));

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        jsonResponse({ tokens: { accessToken: makeAccessToken('srv_1'), refreshToken: 'ref' } }, 201),
      );
      await client.submit('claim', makeAccessToken('srv_1'));
      await vi.waitFor(() => expect(pushed).toEqual(['NOT_RUNNING', 'UNPAIRED', 'ACTIVE']));

      // Several more ticks without a change push nothing.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(pushed).toEqual(['NOT_RUNNING', 'UNPAIRED', 'ACTIVE']);
    } finally {
      clearInterval(timer);
    }
  });

  it('shows an unreadable credentials file as RELINK_REQUIRED and lets a claim replace it', async () => {
    const paths = resolvePaths(storagePath);
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(paths.credentials, 'garbage');
    await core.start();
    expect((await client.getStatus()).state).toBe('RELINK_REQUIRED');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ tokens: { accessToken: makeAccessToken('srv_1'), refreshToken: 'ref' } }, 201),
    );
    expect(await client.submit('claim', makeAccessToken('srv_1'))).toMatchObject({ state: 'ACTIVE', serverId: 'srv_1' });
  });

  it('reports SERVER_ID_MISMATCH to the UI for a registration token of another server', async () => {
    await core.start();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await expect(client.submit('claim', makeAccessToken('srv_other'))).rejects.toMatchObject({ code: 'SERVER_ID_MISMATCH' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await client.getStatus()).toMatchObject({ state: 'UNPAIRED' });
  });

  it('rejects malformed requests without executing them', async () => {
    await core.start();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    for (const payload of ['not json\n', 'null\n', '{"type":"claim","registrationToken":"reg"}\n',
      '{"v":1,"type":"claim"}\n', '{"v":1,"type":"claim","registrationToken":"  "}\n', '{"v":1,"type":"nope"}\n']) {
      expect(await rawRequest(storagePath, payload)).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('closes the connection on an oversized frame', async () => {
    await core.start();
    await expect(rawRequest(storagePath, 'x'.repeat(70 * 1024))).rejects.toThrow();
    expect((await client.getStatus()).state).not.toBe('NOT_RUNNING');
  });

  it('reclaims a stale socket left by a crashed process', async () => {
    const socketPath = ipcEndpoints(storagePath)[0].path;
    fs.mkdirSync(path.dirname(socketPath), { recursive: true });
    // A process killed while listening leaves the socket file behind with nobody accepting on it.
    spawnSync(process.execPath, ['-e',
      `require('net').createServer().listen(${JSON.stringify(socketPath)}, () => process.kill(process.pid, 'SIGKILL'))`]);
    expect(fs.existsSync(socketPath)).toBe(true);

    await core.start();
    expect((await client.getStatus()).state).not.toBe('NOT_RUNNING');
  });

  it('does not take over a socket another live process serves', async () => {
    await core.start();
    const log = makeLog();
    const second = new HomemanagerLinkCore({ storagePath, apiBaseUrl: 'http://localhost:3003/v1', log });
    await second.start();
    second.stop();

    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('already serves'));
    expect((await client.getStatus()).state).not.toBe('NOT_RUNNING');
  });

  it('falls back to the temp directory when the storage path is too long for a socket', async () => {
    const longPath = path.join(storagePath, 'x'.repeat(120));
    const longCore = new HomemanagerLinkCore({ storagePath: longPath, apiBaseUrl: 'http://localhost:3003/v1', log: makeLog() });
    await longCore.start();
    try {
      expect(await new IpcClient(longPath).getStatus()).toMatchObject({ state: 'UNPAIRED' });
    } finally {
      longCore.stop();
    }
    expect(fs.existsSync(ipcEndpoints(longPath).at(-1)!.path)).toBe(false);
  });
});
