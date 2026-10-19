import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { API, Logging } from 'homebridge';
import { MetricsWorker } from '../src/sessionWorkers/metrics/metricsWorker.js';
import { UixPlatformUi } from '../src/platformUi/uixPlatformUi.js';
import type { ApiService } from '../src/services/api/apiService.js';
import type { LinkService } from '../src/services/link/linkService.js';
import { RETRY_INITIAL_MS } from '../src/settings.js';
import { makeLog } from './helpers/index.js';

const CONFIG = { updateIntervalSeconds: 300, publishSystemInfo: false };
const INTERVAL_MS = CONFIG.updateIntervalSeconds * 1000;

describe('MetricsWorker', () => {
  let api: { getMetricsConfig: ReturnType<typeof vi.fn>; reportMetrics: ReturnType<typeof vi.fn> };
  let log: Logging;
  let worker: MetricsWorker;

  beforeEach(() => {
    vi.useFakeTimers();
    api = {
      getMetricsConfig: vi.fn().mockResolvedValue(CONFIG),
      reportMetrics: vi.fn().mockResolvedValue(CONFIG),
    };
    log = makeLog();
    const link = { getAccessToken: vi.fn().mockResolvedValue('token') } as unknown as LinkService;
    // The constructor is private; only the instanceof check matters here.
    const ui = Object.create(UixPlatformUi.prototype) as UixPlatformUi;
    worker = new MetricsWorker(api as unknown as ApiService, link, {} as API, ui, log);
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
});
