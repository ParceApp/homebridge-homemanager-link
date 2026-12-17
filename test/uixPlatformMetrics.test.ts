import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logging } from 'homebridge';
import { UixPlatformMetrics } from '../src/sessionWorkers/metrics/uixPlatformMetrics.ts';
import { type ChildBridge, UixPlatformUi } from '../src/platformUi/uix/index.ts';
import { FULL_SHUTDOWN_WAIT_MS } from '../src/settings.ts';
import { makeLog } from './helpers/index.ts';

// The Raspberry Pi check reads the real disk, which fake timers do not wait for (flaky on slow CI runners).
vi.mock('fs-extra/esm', () => ({ pathExists: vi.fn().mockResolvedValue(false) }));

const MAIN_USERNAME = '0E:00:00:00:00:00';
const CHILD: ChildBridge = {
  status: 'ok',
  username: '0E:11:11:11:11:11',
  name: 'Hue Bridge',
  plugin: 'homebridge-hue',
  identifier: '0E1111111111',
  manuallyStopped: false,
  paired: true,
};

/** Only what UixPlatformMetrics uses: local listeners, a connect() that connects at once, and a canned snapshot ack. */
function fakeSocket(ack: () => Promise<unknown>) {
  const handlers = new Map<string, ((arg: unknown) => void)[]>();
  const push = (event: string, arg?: unknown) => handlers.get(event)?.forEach((fn) => fn(arg));
  return {
    connected: true,
    connect: vi.fn(() => push('connect')),
    disconnect: vi.fn(),
    emit: vi.fn(),
    on: (event: string, fn: (arg: unknown) => void) => handlers.set(event, [...(handlers.get(event) ?? []), fn]),
    emitWithAck: vi.fn(ack),
    push,
  };
}

describe('UixPlatformMetrics bridges', () => {
  let statusSocket: ReturnType<typeof fakeSocket>;
  let childSocket: ReturnType<typeof fakeSocket>;
  let onBridgesChange: ReturnType<typeof vi.fn>;
  let onIntegrationsChange: ReturnType<typeof vi.fn>;
  let log: Logging;
  let metrics: UixPlatformMetrics;

  const makeMetrics = () => {
    // The constructor is private; toBridge only needs the bridge config.
    const ui = Object.assign(Object.create(UixPlatformUi.prototype), {
      _config: { bridge: { name: 'Homebridge', username: MAIN_USERNAME }, platforms: [] },
      getNodeJs: vi.fn().mockResolvedValue({ data: {} }),
      getServerInformation: vi.fn().mockResolvedValue({ data: {} }),
      getStatusSocket: vi.fn().mockReturnValue(statusSocket),
      getChildBridgesStatusSocket: vi.fn().mockReturnValue(childSocket),
    }) as UixPlatformUi;
    return new UixPlatformMetrics(ui, log, onBridgesChange, onIntegrationsChange);
  };

  beforeEach(() => {
    statusSocket = fakeSocket(async () => ({ status: 'ok', paired: true }));
    childSocket = fakeSocket(async () => [CHILD]);
    onBridgesChange = vi.fn();
    onIntegrationsChange = vi.fn();
    log = makeLog();
    metrics = makeMetrics();
  });

  it('reports main and child bridges, and does not count the initial snapshot as a change', async () => {
    await metrics.start();
    await vi.waitFor(() => expect(childSocket.emitWithAck).toHaveBeenCalled());
    await new Promise((resolve) => setImmediate(resolve));

    expect(await metrics.bridges).toEqual([
      { username: MAIN_USERNAME, name: 'Homebridge', type: 'MAIN', status: 'OK', plugin: null, manuallyStopped: false, pid: process.pid },
      { username: CHILD.username, name: CHILD.name, type: 'CHILD', status: 'OK', plugin: CHILD.plugin, manuallyStopped: false },
    ]);
    expect(onBridgesChange).not.toHaveBeenCalled();
  });

  it('signals reported changes only: status and manuallyStopped yes, paired or identical updates no', async () => {
    await metrics.start();
    await new Promise((resolve) => setImmediate(resolve));

    childSocket.push('child-bridge-status-update', { ...CHILD, paired: false });
    childSocket.push('child-bridge-status-update', { ...CHILD, paired: false });
    expect(onBridgesChange).not.toHaveBeenCalled();

    childSocket.push('child-bridge-status-update', { ...CHILD, status: 'down', manuallyStopped: true });
    expect(onBridgesChange).toHaveBeenCalledTimes(1);

    statusSocket.push('homebridge-status', { status: 'pending' });
    expect(onBridgesChange).toHaveBeenCalledTimes(2);
  });

  it('records the first snapshot and every change as bridge events, oldest first', async () => {
    await metrics.start();
    await new Promise((resolve) => setImmediate(resolve));
    childSocket.push('child-bridge-status-update', { ...CHILD, paired: false });
    childSocket.push('child-bridge-status-update', { ...CHILD, status: 'pending', pid: 42 });

    const events = metrics.bridgeEvents;
    expect(events.map(({ username, status, pid }) => [username, status, pid])).toEqual([
      [MAIN_USERNAME, 'OK', process.pid],
      [CHILD.username, 'OK', null],
      [CHILD.username, 'PENDING', 42],
    ]);
    expect(new Set(events.map((event) => event.id)).size).toBe(3);

    metrics.acknowledgeBridgeEvents(events[1].id);
    expect(metrics.bridgeEvents).toEqual([events[2]]);
    // an id the buffer no longer holds drops nothing
    metrics.acknowledgeBridgeEvents('gone');
    expect(metrics.bridgeEvents).toEqual([events[2]]);

    await metrics.stop();
    expect(metrics.bridgeEvents).toEqual([]);
  });

  it('reports the parent pid for the main bridge when running inside a child bridge', async () => {
    childSocket = fakeSocket(async () => [{ ...CHILD, pid: process.pid }]);
    metrics = makeMetrics();

    await metrics.start();
    await new Promise((resolve) => setImmediate(resolve));

    expect((await metrics.bridges).find((bridge) => bridge.type === 'MAIN')?.pid).toBe(process.ppid);
  });

  it('does not reject unhandled when the snapshot fails because stop() disconnected', async () => {
    statusSocket = fakeSocket(() => Promise.reject(new Error('socket has been disconnected')));
    metrics = makeMetrics();

    await metrics.start();
    await metrics.stop();
    await vi.waitFor(() => expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('socket has been disconnected')));
    expect(await metrics.bridges).toEqual([]);
  });
});

describe('UixPlatformMetrics bridges at shutdown', () => {
  const OWN: ChildBridge = { ...CHILD, pid: process.pid };
  const SIBLING: ChildBridge = { ...CHILD, username: '0E:22:22:22:22:22', pid: process.pid + 1 };

  let statusSocket: ReturnType<typeof fakeSocket>;
  let childSocket: ReturnType<typeof fakeSocket>;
  let metrics: UixPlatformMetrics;

  /** In username order: main, own (or the only child), sibling. */
  const statuses = async (shutdown: ReturnType<UixPlatformMetrics['bridgesAtShutdown']>) => (await shutdown).map((bridge) => bridge.status);

  const restart = async () => {
    await metrics.stop();
    await metrics.start();
    await vi.advanceTimersByTimeAsync(0);
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    statusSocket = fakeSocket(async () => ({ status: 'ok' }));
    childSocket = fakeSocket(async () => [OWN, SIBLING]);
    const ui = Object.assign(Object.create(UixPlatformUi.prototype), {
      _config: { bridge: { name: 'Homebridge', username: MAIN_USERNAME }, platforms: [] },
      getCpuStatus: vi.fn().mockResolvedValue({ data: {} }),
      getRamStatus: vi.fn().mockResolvedValue({ data: {} }),
      getUptimeStatus: vi.fn().mockResolvedValue({ data: {} }),
      getNodeJs: vi.fn().mockResolvedValue({ data: {} }),
      getServerInformation: vi.fn().mockResolvedValue({ data: {} }),
      getPlugins: vi.fn().mockResolvedValue({ data: [] }),
      getStatusSocket: vi.fn().mockReturnValue(statusSocket),
      getChildBridgesStatusSocket: vi.fn().mockReturnValue(childSocket),
    }) as UixPlatformUi;
    metrics = new UixPlatformMetrics(ui, makeLog(), vi.fn(), vi.fn());
    await metrics.start();
    await vi.advanceTimersByTimeAsync(0);
  });

  afterEach(async () => {
    await metrics.stop();
    vi.useRealTimers();
  });

  it('marks only its own bridge once the wait ends without a full shutdown', async () => {
    const done = vi.fn();
    const shutdown = metrics.bridgesAtShutdown();
    void shutdown.then(done);

    await vi.advanceTimersByTimeAsync(FULL_SHUTDOWN_WAIT_MS - 1);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(await statuses(shutdown)).toEqual(['OK', 'DOWN', 'OK']);
  });

  it('marks every bridge when the main bridge reports down, ignoring other statuses', async () => {
    const done = vi.fn();
    const shutdown = metrics.bridgesAtShutdown();
    void shutdown.then(done);

    statusSocket.push('homebridge-status', { status: 'pending' });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).not.toHaveBeenCalled();

    statusSocket.push('homebridge-status', { status: 'down' });
    expect(await statuses(shutdown)).toEqual(['DOWN', 'DOWN', 'DOWN']);
  });

  it('marks every bridge when the UI socket drops during the wait', async () => {
    const shutdown = metrics.bridgesAtShutdown();
    statusSocket.push('disconnect', 'transport close');
    expect(await statuses(shutdown)).toEqual(['DOWN', 'DOWN', 'DOWN']);
  });

  it('does not wait when the main bridge is already down or the UI socket is already gone', async () => {
    statusSocket.push('homebridge-status', { status: 'down' });
    expect(await statuses(metrics.bridgesAtShutdown())).toEqual(['DOWN', 'DOWN', 'DOWN']);

    statusSocket.push('homebridge-status', { status: 'ok' });
    statusSocket.connected = false;
    expect(await statuses(metrics.bridgesAtShutdown())).toEqual(['DOWN', 'DOWN', 'DOWN']);
  });

  it('reports the states known after the wait', async () => {
    const shutdown = metrics.bridgesAtShutdown();
    childSocket.push('child-bridge-status-update', { ...SIBLING, status: 'pending' });
    await vi.advanceTimersByTimeAsync(FULL_SHUTDOWN_WAIT_MS);

    expect(await statuses(shutdown)).toEqual(['OK', 'DOWN', 'PENDING']);
  });

  it('ignores down when the main bridge was never seen up, as the UI reports without hb-service', async () => {
    statusSocket.emitWithAck.mockResolvedValue({ status: 'down' });
    await restart();

    const shutdown = metrics.bridgesAtShutdown();
    statusSocket.push('homebridge-status', { status: 'down' });
    await vi.advanceTimersByTimeAsync(FULL_SHUTDOWN_WAIT_MS);

    expect(await statuses(shutdown)).toEqual(['DOWN', 'DOWN', 'OK']);
  });

  it('without a pid match, marks every bridge on a full shutdown and none otherwise', async () => {
    childSocket.emitWithAck.mockResolvedValue([SIBLING]);
    await restart();

    const noFullShutdown = metrics.bridgesAtShutdown();
    await vi.advanceTimersByTimeAsync(FULL_SHUTDOWN_WAIT_MS);
    expect(await statuses(noFullShutdown)).toEqual(['OK', 'OK']);

    const fullShutdown = metrics.bridgesAtShutdown();
    statusSocket.push('homebridge-status', { status: 'down' });
    expect(await statuses(fullShutdown)).toEqual(['DOWN', 'DOWN']);
  });

  it('returns nothing without bridge data', async () => {
    await metrics.stop();
    await expect(metrics.bridgesAtShutdown()).resolves.toEqual([]);
  });
});

describe('UixPlatformMetrics socket recovery', () => {
  let statusSocket: ReturnType<typeof fakeSocket>;
  let metrics: UixPlatformMetrics;

  beforeEach(async () => {
    vi.useFakeTimers();
    statusSocket = fakeSocket(async () => ({ status: 'ok' }));
    const ui = Object.assign(Object.create(UixPlatformUi.prototype), {
      _config: { bridge: { name: 'Homebridge', username: MAIN_USERNAME }, platforms: [] },
      getCpuStatus: vi.fn().mockResolvedValue({ data: {} }),
      getRamStatus: vi.fn().mockResolvedValue({ data: {} }),
      getUptimeStatus: vi.fn().mockResolvedValue({ data: {} }),
      getNodeJs: vi.fn().mockResolvedValue({ data: {} }),
      getServerInformation: vi.fn().mockResolvedValue({ data: {} }),
      getPlugins: vi.fn().mockResolvedValue({ data: [] }),
      getHomebridgeVersion: vi.fn().mockResolvedValue({ data: {} }),
      getStatusSocket: vi.fn().mockReturnValue(statusSocket),
      getChildBridgesStatusSocket: vi.fn().mockReturnValue(fakeSocket(async () => [])),
    }) as UixPlatformUi;
    metrics = new UixPlatformMetrics(ui, makeLog(), vi.fn(), vi.fn());
    await metrics.start();
  });

  afterEach(async () => {
    await metrics.stop();
    vi.useRealTimers();
  });

  it('re-subscribes and re-snapshots on every reconnect', () => {
    statusSocket.push('connect');
    expect(statusSocket.emit).toHaveBeenNthCalledWith(2, 'monitor-server-status');
    expect(statusSocket.emitWithAck).toHaveBeenCalledTimes(2);
  });

  it('reconnects with backoff after the UI drops the socket, and not after stop()', async () => {
    statusSocket.push('disconnect', 'io server disconnect');
    await vi.advanceTimersByTimeAsync(999);
    expect(statusSocket.connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(statusSocket.connect).toHaveBeenCalledTimes(2);
    expect(statusSocket.emit).toHaveBeenNthCalledWith(2, 'monitor-server-status');

    statusSocket.push('disconnect', 'transport close');
    await metrics.stop();
    statusSocket.push('disconnect', 'io server disconnect');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(statusSocket.connect).toHaveBeenCalledTimes(2);
  });
});

describe('UixPlatformMetrics system status', () => {
  const MB = 1024 * 1024;
  const getCpuStatus = vi.fn();
  const getRamStatus = vi.fn();
  const getUptimeStatus = vi.fn();
  const getServerInformation = vi.fn();
  let metrics: UixPlatformMetrics;

  beforeEach(() => {
    vi.useFakeTimers();
    getCpuStatus.mockReset().mockResolvedValue({ data: { currentLoad: 50, cpuTemperature: { main: 40 } } });
    getRamStatus.mockReset().mockResolvedValue({ data: { mem: { total: 1000 * MB, free: 400 * MB, used: 600 * MB, active: 500 * MB } } });
    getUptimeStatus.mockReset().mockResolvedValue({ data: {} });
    getServerInformation.mockReset().mockResolvedValue({ data: { nodeVersion: 'v1' } });
    const ui = Object.assign(Object.create(UixPlatformUi.prototype), {
      _config: { bridge: { name: 'Homebridge', username: MAIN_USERNAME }, platforms: [] },
      getNodeJs: vi.fn().mockResolvedValue({ data: {} }),
      getServerInformation,
      getCpuStatus,
      getRamStatus,
      getUptimeStatus,
      getStatusSocket: vi.fn().mockReturnValue(fakeSocket(async () => ({}))),
      getChildBridgesStatusSocket: vi.fn().mockReturnValue(fakeSocket(async () => [])),
    }) as UixPlatformUi;
    metrics = new UixPlatformMetrics(ui, makeLog(), vi.fn(), vi.fn());
  });

  afterEach(async () => {
    await metrics.stop();
    vi.useRealTimers();
  });

  it('serves status from the cache and records one history entry per poll', async () => {
    await metrics.start();
    const first = await metrics.systemStatus;
    await metrics.systemStatus;
    expect(getCpuStatus).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ cpuUsage: 0.5, memoryUsage: 0.5, cpuUsageHistory: [0.5], memoryUsageHistory: [0.5] });
    expect(first).toMatchObject({ memoryTotalMb: 1000, memoryFreeMb: 400, memoryUsedMb: 600 });

    await vi.advanceTimersByTimeAsync(3000);
    const next = await metrics.systemStatus;
    expect(getCpuStatus).toHaveBeenCalledTimes(2);
    expect(next.cpuUsageHistory).toHaveLength(2);
    expect(next.cpuUsageHistoryTimestamps).toHaveLength(2);
  });

  it('caps the history at 200 entries', async () => {
    await metrics.start();
    await vi.advanceTimersByTimeAsync(3000 * 250);

    const status = await metrics.systemStatus;
    expect(status.cpuUsageHistory).toHaveLength(200);
    expect(status.memoryUsageHistoryTimestamps).toHaveLength(200);
  });

  it('keeps the last status when a poll fails and stops polling after stop()', async () => {
    await metrics.start();
    getCpuStatus.mockRejectedValue(new Error('boom'));
    await vi.advanceTimersByTimeAsync(3000);
    expect((await metrics.systemStatus).cpuUsage).toBe(0.5);

    await metrics.stop();
    getCpuStatus.mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(getCpuStatus).not.toHaveBeenCalled();
  });

  it('refreshes system info every 60s, not with the status poll', async () => {
    await metrics.start();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(getServerInformation).toHaveBeenCalledTimes(1);

    getServerInformation.mockResolvedValue({ data: { nodeVersion: 'v2' } });
    await vi.advanceTimersByTimeAsync(1000);
    expect((await metrics.systemInfo).currentNodeVersion).toBe('v2');

    getServerInformation.mockRejectedValue(new Error('boom'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await metrics.systemInfo).currentNodeVersion).toBe('v2');
  });
});

describe('UixPlatformMetrics integrations', () => {
  const plugin = (name: string, installedVersion: string, extra = {}) => ({
    name, installedVersion, disabled: false, globalInstall: true, private: false, publicPackage: true, ...extra,
  });
  const getPlugins = vi.fn();
  const getHomebridgeVersion = vi.fn();
  const onIntegrationsChange = vi.fn();
  let metrics: UixPlatformMetrics;

  beforeEach(async () => {
    vi.useFakeTimers();
    getPlugins.mockReset().mockResolvedValue({ data: [plugin('homebridge-hue', '1.0.0')] });
    getHomebridgeVersion.mockReset().mockResolvedValue({ data: plugin('homebridge', '2.0.0') });
    onIntegrationsChange.mockReset();
    const ui = Object.assign(Object.create(UixPlatformUi.prototype), {
      _config: { bridge: { name: 'Homebridge', username: MAIN_USERNAME }, platforms: [] },
      getCpuStatus: vi.fn().mockResolvedValue({ data: {} }),
      getRamStatus: vi.fn().mockResolvedValue({ data: {} }),
      getUptimeStatus: vi.fn().mockResolvedValue({ data: {} }),
      getNodeJs: vi.fn().mockResolvedValue({ data: {} }),
      getServerInformation: vi.fn().mockResolvedValue({ data: {} }),
      getPlugins,
      getHomebridgeVersion,
      getStatusSocket: vi.fn().mockReturnValue(fakeSocket(async () => ({}))),
      getChildBridgesStatusSocket: vi.fn().mockReturnValue(fakeSocket(async () => [])),
      reloadConfig: vi.fn(),
    }) as UixPlatformUi;
    metrics = new UixPlatformMetrics(ui, makeLog(), vi.fn(), onIntegrationsChange);
    await metrics.start();
  });

  afterEach(async () => {
    await metrics.stop();
    vi.useRealTimers();
  });

  it('serves integrations from the cache and treats the first poll as a baseline', async () => {
    const integrations = await metrics.integrations;
    await metrics.integrations;
    expect(integrations.map((i) => i.packageName)).toEqual(['homebridge-hue', 'homebridge']);
    expect(getPlugins).toHaveBeenCalledTimes(1);
    expect(onIntegrationsChange).not.toHaveBeenCalled();
  });

  it('signals a changed version, an added and a removed integration, every 10s', async () => {
    await vi.advanceTimersByTimeAsync(9_000);
    expect(getPlugins).toHaveBeenCalledTimes(1);

    getPlugins.mockResolvedValue({ data: [plugin('homebridge-hue', '1.1.0')] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onIntegrationsChange).toHaveBeenCalledTimes(1);
    expect((await metrics.integrations)[0].installedVersion).toBe('1.1.0');

    getPlugins.mockResolvedValue({ data: [plugin('homebridge-hue', '1.1.0'), plugin('homebridge-new', '0.1.0')] });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onIntegrationsChange).toHaveBeenCalledTimes(2);

    getPlugins.mockResolvedValue({ data: [plugin('homebridge-new', '0.1.0')] });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onIntegrationsChange).toHaveBeenCalledTimes(3);
  });

  it('refreshes silently for unreported fields and for identical polls', async () => {
    getPlugins.mockResolvedValue({ data: [plugin('homebridge-hue', '1.0.0', { disabled: true })] });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(onIntegrationsChange).not.toHaveBeenCalled();
    expect((await metrics.integrations)[0]).toMatchObject({ disabled: true });
  });

  it('keeps the last list when a poll fails and stops polling after stop()', async () => {
    getPlugins.mockRejectedValue(new Error('boom'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await metrics.integrations).toHaveLength(2);
    expect(onIntegrationsChange).not.toHaveBeenCalled();

    await metrics.stop();
    getPlugins.mockClear();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(getPlugins).not.toHaveBeenCalled();
  });
});
