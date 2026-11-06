import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { API, Logging } from 'homebridge';
import { MetricsWorker } from '../src/sessionWorkers/metrics/metricsWorker.js';
import { UixPlatformUi } from '../src/platformUi/uixPlatformUi.js';
import type { ApiService } from '../src/services/api/apiService.js';
import { BRIDGE_EVENT_DEBOUNCE_MS, FULL_SHUTDOWN_WAIT_MS, RETRY_INITIAL_MS, SHUTDOWN_REPORT_TIMEOUT_MS } from '../src/settings.js';
import { makeLog } from './helpers/index.js';

const platformMetrics = vi.hoisted(() => ({
  onBridgesChange: (): void => {},
  onIntegrationsChange: (): void => {},
  bridges: [] as unknown[],
  waitForFullShutdown: vi.fn<(timeoutMs: number) => Promise<boolean>>(),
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
      return Promise.resolve({});
    }

    get systemStatus() {
      return Promise.resolve({});
    }

    get integrations() {
      return Promise.resolve([]);
    }

    get bridges() {
      return Promise.resolve(platformMetrics.bridges);
    }

    waitForFullShutdown(timeoutMs: number) {
      return platformMetrics.waitForFullShutdown(timeoutMs);
    }
  },
}));

const CONFIG = { updateIntervalSeconds: 300, publishSystemInfo: false, publishBridges: true, maxEventReportsPerUpdateInterval: 2 };
const INTERVAL_MS = CONFIG.updateIntervalSeconds * 1000;

describe('MetricsWorker', () => {
  let api: { getMetricsConfig: ReturnType<typeof vi.fn>; reportMetrics: ReturnType<typeof vi.fn> };
  let log: Logging;
  let worker: MetricsWorker;

  beforeEach(() => {
    vi.useFakeTimers();
    platformMetrics.bridges = [];
    platformMetrics.waitForFullShutdown.mockReset().mockResolvedValue(false);
    api = {
      getMetricsConfig: vi.fn().mockResolvedValue(CONFIG),
      reportMetrics: vi.fn().mockResolvedValue(CONFIG),
    };
    log = makeLog();
    // The constructor is private; only the instanceof check matters here.
    const ui = Object.create(UixPlatformUi.prototype) as UixPlatformUi;
    worker = new MetricsWorker(api as unknown as ApiService, {} as API, ui, log);
  });

  afterEach(async () => {
    await worker.stop();
    vi.useRealTimers();
  });

  it('retries the config fetch with backoff, then reports', async () => {
    api.getMetricsConfig.mockRejectedValueOnce(new Error('offline'));

    await expect(worker.start()).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.getMetricsConfig).toHaveBeenCalledTimes(1);
    expect(api.reportMetrics).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Retrying in 30s'));

    await vi.advanceTimersByTimeAsync(RETRY_INITIAL_MS);
    expect(api.getMetricsConfig).toHaveBeenCalledTimes(2);
    expect(api.reportMetrics).toHaveBeenCalledTimes(1);
  });

  it('backs off with doubling delays when reporting fails', async () => {
    api.reportMetrics.mockRejectedValue(new Error('500'));

    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.reportMetrics).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(RETRY_INITIAL_MS);
    expect(api.reportMetrics).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(RETRY_INITIAL_MS * 2 - 1);
    expect(api.reportMetrics).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(api.reportMetrics).toHaveBeenCalledTimes(3);
  });

  it('resets the backoff after a success', async () => {
    api.reportMetrics
      .mockRejectedValueOnce(new Error('500'))
      .mockRejectedValueOnce(new Error('500'))
      .mockResolvedValueOnce(CONFIG)
      .mockRejectedValueOnce(new Error('500'));

    await worker.start();
    await vi.advanceTimersByTimeAsync(0); // fail -> 30s
    await vi.advanceTimersByTimeAsync(RETRY_INITIAL_MS); // fail -> 60s
    await vi.advanceTimersByTimeAsync(RETRY_INITIAL_MS * 2); // success -> interval
    expect(api.reportMetrics).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(INTERVAL_MS); // fail -> 30s again
    expect(api.reportMetrics).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(RETRY_INITIAL_MS);
    expect(api.reportMetrics).toHaveBeenCalledTimes(5);
  });

  it('does not schedule anything after stop(), even with a request in flight', async () => {
    let resolveReport!: (value: typeof CONFIG) => void;
    api.reportMetrics.mockReturnValueOnce(new Promise((resolve) => (resolveReport = resolve)));

    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.reportMetrics).toHaveBeenCalledTimes(1);

    await worker.stop();
    resolveReport(CONFIG);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 10);
    expect(api.reportMetrics).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fetches the config again on restart', async () => {
    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    await worker.stop();
    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.getMetricsConfig).toHaveBeenCalledTimes(2);
  });

  describe('bridge event reports', () => {
    /** Starts the worker and lets the first regular report go out. */
    const started = async () => {
      await worker.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(api.reportMetrics).toHaveBeenCalledTimes(1);
    };

    it('reports a bridge change after the debounce, coalescing a burst, without moving the regular timer', async () => {
      await started();

      platformMetrics.onBridgesChange();
      platformMetrics.onBridgesChange();
      await vi.advanceTimersByTimeAsync(BRIDGE_EVENT_DEBOUNCE_MS - 1);
      expect(api.reportMetrics).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(api.reportMetrics).toHaveBeenCalledTimes(2);
      expect(api.reportMetrics).toHaveBeenLastCalledWith(expect.objectContaining({ bridges: [] }));

      await vi.advanceTimersByTimeAsync(INTERVAL_MS - BRIDGE_EVENT_DEBOUNCE_MS);
      expect(api.reportMetrics).toHaveBeenCalledTimes(3);
    });

    it('drops events over the cap until the next regular report', async () => {
      await started();

      for (let i = 0; i < 3; i++) {
        platformMetrics.onBridgesChange();
        await vi.advanceTimersByTimeAsync(BRIDGE_EVENT_DEBOUNCE_MS);
      }
      expect(api.reportMetrics).toHaveBeenCalledTimes(1 + CONFIG.maxEventReportsPerUpdateInterval);

      await vi.advanceTimersByTimeAsync(INTERVAL_MS - 3 * BRIDGE_EVENT_DEBOUNCE_MS); // regular report
      expect(api.reportMetrics).toHaveBeenCalledTimes(2 + CONFIG.maxEventReportsPerUpdateInterval);
      platformMetrics.onBridgesChange();
      await vi.advanceTimersByTimeAsync(BRIDGE_EVENT_DEBOUNCE_MS);
      expect(api.reportMetrics).toHaveBeenCalledTimes(3 + CONFIG.maxEventReportsPerUpdateInterval);
    });

    it('sends no event report when bridges are not published or before the first config', async () => {
      let resolveConfig!: (value: typeof CONFIG) => void;
      api.getMetricsConfig.mockReturnValueOnce(new Promise((resolve) => (resolveConfig = resolve)));
      await worker.start();
      platformMetrics.onBridgesChange();
      await vi.advanceTimersByTimeAsync(BRIDGE_EVENT_DEBOUNCE_MS);
      expect(api.reportMetrics).not.toHaveBeenCalled();

      resolveConfig({ ...CONFIG, publishBridges: false });
      api.reportMetrics.mockResolvedValue({ ...CONFIG, publishBridges: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(api.reportMetrics).toHaveBeenCalledTimes(1);
      expect(api.reportMetrics).toHaveBeenLastCalledWith(expect.objectContaining({ bridges: undefined }));

      platformMetrics.onBridgesChange();
      await vi.advanceTimersByTimeAsync(BRIDGE_EVENT_DEBOUNCE_MS);
      expect(api.reportMetrics).toHaveBeenCalledTimes(1);
    });

    it('reports an integrations change only when integrations are published, coalesced with bridge changes', async () => {
      api.reportMetrics.mockResolvedValue({ ...CONFIG, publishIntegrations: true });
      await started();

      platformMetrics.onIntegrationsChange();
      platformMetrics.onBridgesChange();
      await vi.advanceTimersByTimeAsync(BRIDGE_EVENT_DEBOUNCE_MS);
      expect(api.reportMetrics).toHaveBeenCalledTimes(2);
      expect(api.reportMetrics).toHaveBeenLastCalledWith(expect.objectContaining({ integrations: [] }));

      // The regular report brings back a config that does not publish integrations.
      api.reportMetrics.mockResolvedValue(CONFIG);
      await vi.advanceTimersByTimeAsync(INTERVAL_MS);
      const reports = api.reportMetrics.mock.calls.length;
      platformMetrics.onIntegrationsChange();
      await vi.advanceTimersByTimeAsync(BRIDGE_EVENT_DEBOUNCE_MS);
      expect(api.reportMetrics).toHaveBeenCalledTimes(reports);
    });

    it('sends nothing after stop(), even with an event pending', async () => {
      await started();
      platformMetrics.onBridgesChange();
      await worker.stop();
      await vi.advanceTimersByTimeAsync(INTERVAL_MS);
      expect(api.reportMetrics).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('shutdown report', () => {
    const main = { username: 'AA', type: 'MAIN', status: 'OK' };
    const sibling = { username: 'BB', type: 'CHILD', status: 'OK', pid: process.pid + 1 };
    const own = { username: 'CC', type: 'CHILD', status: 'OK', pid: process.pid };

    /** Starts the worker and lets the first regular report go out. */
    const started = async () => {
      await worker.start();
      await vi.advanceTimersByTimeAsync(0);
      api.reportMetrics.mockClear();
    };

    it('reports only its own bridge as down when a child bridge sees no full shutdown', async () => {
      platformMetrics.bridges = [main, sibling, own];
      await started();

      await worker.beforeShutdown();

      expect(platformMetrics.waitForFullShutdown).toHaveBeenCalledWith(FULL_SHUTDOWN_WAIT_MS);
      expect(api.reportMetrics).toHaveBeenCalledTimes(1);
      expect(api.reportMetrics).toHaveBeenCalledWith(
        { bridges: [main, sibling, { ...own, status: 'DOWN' }] },
        { timeout: SHUTDOWN_REPORT_TIMEOUT_MS },
      );
    });

    it('reports every bridge as down when a child bridge sees a full shutdown', async () => {
      platformMetrics.bridges = [main, sibling, own];
      platformMetrics.waitForFullShutdown.mockResolvedValue(true);
      await started();

      await worker.beforeShutdown();

      expect(api.reportMetrics).toHaveBeenCalledWith(
        { bridges: [{ ...main, status: 'DOWN' }, { ...sibling, status: 'DOWN' }, { ...own, status: 'DOWN' }] },
        { timeout: SHUTDOWN_REPORT_TIMEOUT_MS },
      );
    });

    it('reports the states known after the wait', async () => {
      platformMetrics.bridges = [main, sibling, own];
      platformMetrics.waitForFullShutdown.mockImplementation(async () => {
        platformMetrics.bridges = [main, { ...sibling, status: 'PENDING' }, { ...own }];
        return false;
      });
      await started();

      await worker.beforeShutdown();

      expect(api.reportMetrics).toHaveBeenCalledWith(
        { bridges: [main, { ...sibling, status: 'PENDING' }, { ...own, status: 'DOWN' }] },
        { timeout: SHUTDOWN_REPORT_TIMEOUT_MS },
      );
    });

    it('sends no other report while the shutdown report is under way', async () => {
      platformMetrics.bridges = [main, own];
      let finishWait!: (fullShutdown: boolean) => void;
      platformMetrics.waitForFullShutdown.mockReturnValue(new Promise((resolve) => (finishWait = resolve)));
      await started();

      const report = worker.beforeShutdown();
      platformMetrics.onBridgesChange();
      await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
      expect(api.reportMetrics).not.toHaveBeenCalled();

      finishWait(false);
      await report;
      expect(api.reportMetrics).toHaveBeenCalledTimes(1);
    });

    it('still waits without a pid match, and reports every bridge as down on a full shutdown', async () => {
      platformMetrics.bridges = [main, sibling];
      platformMetrics.waitForFullShutdown.mockResolvedValue(true);
      await started();

      await worker.beforeShutdown();

      expect(platformMetrics.waitForFullShutdown).toHaveBeenCalledWith(FULL_SHUTDOWN_WAIT_MS);
      expect(api.reportMetrics).toHaveBeenCalledWith(
        { bridges: [{ ...main, status: 'DOWN' }, { ...sibling, status: 'DOWN' }] },
        { timeout: SHUTDOWN_REPORT_TIMEOUT_MS },
      );
    });

    it('sends nothing once the event report cap is reached', async () => {
      platformMetrics.bridges = [main];
      await started();
      for (let i = 0; i < CONFIG.maxEventReportsPerUpdateInterval; i++) {
        platformMetrics.onBridgesChange();
        await vi.advanceTimersByTimeAsync(BRIDGE_EVENT_DEBOUNCE_MS);
      }
      api.reportMetrics.mockClear();

      await worker.beforeShutdown();

      expect(api.reportMetrics).not.toHaveBeenCalled();
    });

    it('counts towards the event report cap', async () => {
      api.reportMetrics.mockResolvedValue({ ...CONFIG, maxEventReportsPerUpdateInterval: 1 });
      platformMetrics.bridges = [main];
      await started();

      await worker.beforeShutdown();
      await worker.beforeShutdown();

      expect(api.reportMetrics).toHaveBeenCalledTimes(1);
    });

    it('sends nothing before the first config, when bridges are not published, or without bridge data', async () => {
      await worker.beforeShutdown();
      expect(api.reportMetrics).not.toHaveBeenCalled();

      await started();
      await worker.beforeShutdown();
      expect(api.reportMetrics).not.toHaveBeenCalled();

      await worker.stop();
      platformMetrics.bridges = [main];
      api.getMetricsConfig.mockResolvedValue({ ...CONFIG, publishBridges: false });
      api.reportMetrics.mockResolvedValue({ ...CONFIG, publishBridges: false });
      await started();
      await worker.beforeShutdown();
      expect(api.reportMetrics).not.toHaveBeenCalled();
    });

    it('does not reject when the report fails', async () => {
      platformMetrics.bridges = [main];
      await started();
      api.reportMetrics.mockRejectedValueOnce(new Error('offline'));

      await expect(worker.beforeShutdown()).resolves.toBeUndefined();
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Shutdown report failed'));
    });
  });
});
