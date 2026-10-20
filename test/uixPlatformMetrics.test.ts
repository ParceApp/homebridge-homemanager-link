import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logging } from 'homebridge';
import { UixPlatformMetrics } from '../src/sessionWorkers/metrics/uixPlatformMetrics.js';
import { type ChildBridge, UixPlatformUi } from '../src/platformUi/uixPlatformUi.js';
import { makeLog } from './helpers/index.js';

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

/** Only what UixPlatformMetrics uses: local listeners plus a canned ack for the initial snapshot. */
function fakeSocket(ack: () => Promise<unknown>) {
  const handlers = new Map<string, (arg: unknown) => void>();
  return {
    connect: vi.fn(),
    disconnect: vi.fn(),
    emit: vi.fn(),
    on: (event: string, fn: (arg: unknown) => void) => handlers.set(event, fn),
    emitWithAck: vi.fn(ack),
    push: (event: string, arg: unknown) => handlers.get(event)?.(arg),
  };
}

describe('UixPlatformMetrics bridges', () => {
  let statusSocket: ReturnType<typeof fakeSocket>;
  let childSocket: ReturnType<typeof fakeSocket>;
  let onBridgesChange: ReturnType<typeof vi.fn>;
  let log: Logging;
  let metrics: UixPlatformMetrics;

  const makeMetrics = () => {
    // The constructor is private; toBridge only needs the bridge config.
    const ui = Object.assign(Object.create(UixPlatformUi.prototype), {
      _bridgeConfig: { name: 'Homebridge', username: MAIN_USERNAME },
      getNodeJs: vi.fn().mockResolvedValue({ data: {} }),
      getServerInformation: vi.fn().mockResolvedValue({ data: {} }),
      getStatusSocket: vi.fn().mockResolvedValue(statusSocket),
      getChildBridgesStatusSocket: vi.fn().mockResolvedValue(childSocket),
    }) as UixPlatformUi;
    return new UixPlatformMetrics(ui, log, onBridgesChange);
  };

  beforeEach(() => {
    statusSocket = fakeSocket(async () => ({ status: 'ok', paired: true }));
    childSocket = fakeSocket(async () => [CHILD]);
    onBridgesChange = vi.fn();
    log = makeLog();
    metrics = makeMetrics();
  });

  it('reports main and child bridges, and does not count the initial snapshot as a change', async () => {
    await metrics.start();
    await vi.waitFor(() => expect(childSocket.emitWithAck).toHaveBeenCalled());
    await new Promise((resolve) => setImmediate(resolve));

    expect(await metrics.bridges).toEqual([
      { username: MAIN_USERNAME, name: 'Homebridge', type: 'MAIN', status: 'OK', plugin: null, manuallyStopped: false },
      { username: CHILD.username, name: CHILD.name, type: 'CHILD', status: 'OK', plugin: CHILD.plugin, manuallyStopped: false },
    ]);
    expect(onBridgesChange).not.toHaveBeenCalled();
  });

  it('signals reported changes only: status and manuallyStopped yes, paired or identical updates no', async () => {
    await metrics.start();
    await new Promise((resolve) => setImmediate(resolve));

    childSocket.push('child-bridge-status-update', [{ ...CHILD, paired: false }]);
    childSocket.push('child-bridge-status-update', [{ ...CHILD, paired: false }]);
    expect(onBridgesChange).not.toHaveBeenCalled();

    childSocket.push('child-bridge-status-update', [{ ...CHILD, status: 'down', manuallyStopped: true }]);
    expect(onBridgesChange).toHaveBeenCalledTimes(1);

    statusSocket.push('homebridge-status', { status: 'pending' });
    expect(onBridgesChange).toHaveBeenCalledTimes(2);

    childSocket.push('child-bridge-status-update', []);
    expect(onBridgesChange).toHaveBeenCalledTimes(3);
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
