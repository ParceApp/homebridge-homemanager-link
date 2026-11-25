import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetricsWorker } from '../src/sessionWorkers/metrics/metricsWorker.js';
import { UixPlatformUi } from '../src/platformUi/uixPlatformUi.js';
import type { ServerMetricsSettingsDto } from '../src/services/api/_gen/homemanagerCloudAPI.js';
import { BRIDGE_EVENT_DEBOUNCE_MS } from '../src/settings.js';
import { makeLog } from './helpers/index.js';

const platformMetrics = vi.hoisted(() => ({
  onBridgesChange: (): void => {},
  onIntegrationsChange: (): void => {},
}));

vi.mock('../src/sessionWorkers/metrics/uixPlatformMetrics.js', () => ({
  UixPlatformMetrics: class {
    constructor(_ui: unknown, _log: unknown, onBridgesChange: () => void, onIntegrationsChange: () => void) {
      platformMetrics.onBridgesChange = onBridgesChange;
      platformMetrics.onIntegrationsChange = onIntegrationsChange;
    }

    async start() {}
    async stop() {}
    get systemInfo() {
      return Promise.resolve({ osType: 'LINUX' });
    }

    get systemStatus() {
      return Promise.resolve({});
    }

    get integrations() {
      return Promise.resolve([]);
    }

    get bridges() {
      return Promise.resolve([]);
    }

    bridgesAtShutdown() {
      return Promise.resolve([{ username: 'AA' }]);
    }
  },
}));

const SETTINGS: ServerMetricsSettingsDto = {
  publishSystemInfo: true,
  publishSystemStatus: false,
  publishIntegrations: false,
  publishBridges: true,
  maxEventReportsPerUpdateInterval: 2,
};

describe('MetricsWorker', () => {
  let onEvent: ReturnType<typeof vi.fn>;
  let worker: MetricsWorker;

  beforeEach(async () => {
    vi.useFakeTimers();
    onEvent = vi.fn();
    // The constructor is private; only the instanceof check matters here.
    const ui = Object.create(UixPlatformUi.prototype) as UixPlatformUi;
    worker = new MetricsWorker(ui, makeLog());
    worker.registerOnEventListener(onEvent);
    await worker.start();
  });

  afterEach(async () => {
    await worker.stop();
    vi.useRealTimers();
  });

  it('collects only the sections the settings ask for', async () => {
    expect(await worker.collect(SETTINGS)).toEqual({
      systemInfo: { osType: 'LINUX' },
      systemStatus: undefined,
      integrations: undefined,
      bridges: [],
    });
    expect(await worker.bridgesAtShutdown()).toEqual([{ username: 'AA' }]);
  });

  it('announces a burst of changes once, after the debounce', async () => {
    platformMetrics.onBridgesChange();
    platformMetrics.onIntegrationsChange();
    platformMetrics.onBridgesChange();
    await vi.advanceTimersByTimeAsync(BRIDGE_EVENT_DEBOUNCE_MS - 1);
    expect(onEvent).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(onEvent).toHaveBeenCalledOnce();
    expect(onEvent).toHaveBeenCalledWith(['publishBridges', 'publishIntegrations']);
  });

  it('announces nothing after stop(), even with a change pending', async () => {
    platformMetrics.onBridgesChange();
    await worker.stop();
    await vi.advanceTimersByTimeAsync(BRIDGE_EVENT_DEBOUNCE_MS);
    expect(onEvent).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
