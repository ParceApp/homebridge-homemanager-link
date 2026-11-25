import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError } from 'axios';
import type { Logging } from 'homebridge';
import { ReportWorker } from '../src/sessionWorkers/report/reportWorker.js';
import type { MetricsWorker } from '../src/sessionWorkers/metrics/metricsWorker.js';
import type { ApiService } from '../src/services/api/apiService.js';
import type { LinkService } from '../src/services/link/linkService.js';
import type { ServerMeDto, ServerMetricsSettingsDto } from '../src/services/api/_gen/homemanagerCloudAPI.js';
import { RETRY_INITIAL_MS, SHUTDOWN_REPORT_TIMEOUT_MS } from '../src/settings.js';
import { makeLog } from './helpers/index.js';

const SETTINGS: ServerMetricsSettingsDto = {
  publishSystemInfo: false,
  publishSystemStatus: false,
  publishIntegrations: false,
  publishBridges: true,
  maxEventReportsPerUpdateInterval: 2,
};
const ME: ServerMeDto = { linkStatus: 'LINKED', features: ['base', 'monitoring'], pollIntervalSeconds: 300, metricsSettings: SETTINGS };
const SUSPENDED: ServerMeDto = { linkStatus: 'SUSPENDED', features: [], pollIntervalSeconds: 3600, metricsSettings: null };
const INTERVAL_MS = ME.pollIntervalSeconds * 1000;
const withSettings = (settings: Partial<ServerMetricsSettingsDto>): ServerMeDto => ({ ...ME, metricsSettings: { ...SETTINGS, ...settings } });

describe('ReportWorker', () => {
  let api: { getServerMe: ReturnType<typeof vi.fn>; reportMetrics: ReturnType<typeof vi.fn> };
  let metrics: { collect: ReturnType<typeof vi.fn>; bridgesAtShutdown: ReturnType<typeof vi.fn> };
  let linkService: { setSuspended: ReturnType<typeof vi.fn> };
  let log: Logging;
  let worker: ReportWorker;

  beforeEach(() => {
    vi.useFakeTimers();
    api = {
      getServerMe: vi.fn().mockResolvedValue(ME),
      reportMetrics: vi.fn().mockResolvedValue(ME),
    };
    metrics = {
      collect: vi.fn(async (settings: ServerMetricsSettingsDto) => ({
        bridges: settings.publishBridges ? [] : undefined,
        integrations: settings.publishIntegrations ? [] : undefined,
      })),
      bridgesAtShutdown: vi.fn().mockResolvedValue([]),
    };
    log = makeLog();
    linkService = { setSuspended: vi.fn() };
    worker = new ReportWorker(api as unknown as ApiService, linkService as unknown as LinkService, metrics as unknown as MetricsWorker, log);
  });

  afterEach(async () => {
    await worker.stop();
    vi.useRealTimers();
  });

  /** Starts the worker and lets the first regular report go out. */
  const started = async () => {
    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.reportMetrics).toHaveBeenCalledTimes(1);
  };

  it('fetches the state and reports in the first run, then only reports', async () => {
    await started();
    expect(api.getServerMe).toHaveBeenCalledTimes(1);
    expect(api.reportMetrics).toHaveBeenLastCalledWith(expect.objectContaining({ bridges: [] }));

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(api.getServerMe).toHaveBeenCalledTimes(1);
    expect(api.reportMetrics).toHaveBeenCalledTimes(2);
  });

  it('retries the state fetch with backoff, then reports', async () => {
    api.getServerMe.mockRejectedValueOnce(new Error('offline'));

    await expect(worker.start()).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.getServerMe).toHaveBeenCalledTimes(1);
    expect(api.reportMetrics).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Retrying in 30s'));

    await vi.advanceTimersByTimeAsync(RETRY_INITIAL_MS);
    expect(api.getServerMe).toHaveBeenCalledTimes(2);
    expect(api.reportMetrics).toHaveBeenCalledTimes(1);
  });

  it('backs off with doubling delays when reporting fails, without fetching the state again', async () => {
    api.reportMetrics.mockRejectedValue(new Error('500'));

    await started();
    await vi.advanceTimersByTimeAsync(RETRY_INITIAL_MS);
    expect(api.reportMetrics).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(RETRY_INITIAL_MS * 2 - 1);
    expect(api.reportMetrics).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(api.reportMetrics).toHaveBeenCalledTimes(3);
    expect(api.getServerMe).toHaveBeenCalledTimes(1);
  });

  it('resets the backoff after a success', async () => {
    api.reportMetrics
      .mockRejectedValueOnce(new Error('500'))
      .mockRejectedValueOnce(new Error('500'))
      .mockResolvedValueOnce(ME)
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

  it('fetches the state again after a 403, since monitoring may have been revoked', async () => {
    await started();
    api.reportMetrics.mockRejectedValueOnce(new AxiosError('forbidden', '403', undefined, undefined, { status: 403 } as never));
    api.getServerMe.mockResolvedValueOnce(SUSPENDED);

    await vi.advanceTimersByTimeAsync(INTERVAL_MS); // 403
    await vi.advanceTimersByTimeAsync(RETRY_INITIAL_MS);
    expect(api.getServerMe).toHaveBeenCalledTimes(2);
    expect(api.reportMetrics).toHaveBeenCalledTimes(2);
  });

  it('does not schedule anything after stop(), even with a request in flight', async () => {
    let resolveReport!: (value: ServerMeDto) => void;
    api.reportMetrics.mockReturnValueOnce(new Promise((resolve) => (resolveReport = resolve)));

    await started();
    await worker.stop();
    resolveReport(ME);
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 10);
    expect(api.reportMetrics).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fetches the state again on restart', async () => {
    await started();
    await worker.stop();
    await worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.getServerMe).toHaveBeenCalledTimes(2);
  });

  describe('suspended', () => {
    beforeEach(() => {
      api.getServerMe.mockResolvedValue(SUSPENDED);
    });

    it('only polls the state, at the poll interval, and warns once', async () => {
      await worker.start();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(SUSPENDED.pollIntervalSeconds * 1000);
      expect(api.getServerMe).toHaveBeenCalledTimes(2);
      expect(api.reportMetrics).not.toHaveBeenCalled();
      expect(metrics.collect).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledOnce();
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('suspended'));
      expect(linkService.setSuspended).toHaveBeenLastCalledWith(true);
    });

    it('clears the suspended flag on stop()', async () => {
      await worker.start();
      await vi.advanceTimersByTimeAsync(0);
      await worker.stop();
      expect(linkService.setSuspended).toHaveBeenLastCalledWith(false);
    });

    it('sends no event or shutdown report', async () => {
      metrics.bridgesAtShutdown.mockResolvedValue([{ username: 'AA', status: 'DOWN' }]);
      await worker.start();
      await vi.advanceTimersByTimeAsync(0);

      await worker.reportEvent(['publishBridges']);
      await worker.beforeShutdown();
      expect(api.reportMetrics).not.toHaveBeenCalled();
    });

    it('reports again in the same run once the subscription is renewed', async () => {
      await worker.start();
      await vi.advanceTimersByTimeAsync(0);

      api.getServerMe.mockResolvedValue(ME);
      await vi.advanceTimersByTimeAsync(SUSPENDED.pollIntervalSeconds * 1000);
      expect(api.reportMetrics).toHaveBeenCalledTimes(1);
      expect(log.info).toHaveBeenCalledWith(expect.stringContaining('renewed'));
      expect(linkService.setSuspended).toHaveBeenLastCalledWith(false);

      await vi.advanceTimersByTimeAsync(INTERVAL_MS);
      expect(api.getServerMe).toHaveBeenCalledTimes(2);
      expect(api.reportMetrics).toHaveBeenCalledTimes(2);
    });

    it('stops reporting once the regular report answers suspended', async () => {
      api.getServerMe.mockResolvedValueOnce(ME);
      api.reportMetrics.mockResolvedValue(SUSPENDED);
      await started();

      await vi.advanceTimersByTimeAsync(SUSPENDED.pollIntervalSeconds * 1000);
      expect(api.reportMetrics).toHaveBeenCalledTimes(1);
      expect(api.getServerMe).toHaveBeenCalledTimes(2);
    });
  });

  describe('event reports', () => {
    it('reports right away without moving the regular timer', async () => {
      await started();

      await worker.reportEvent(['publishBridges']);
      expect(api.reportMetrics).toHaveBeenCalledTimes(2);
      expect(api.reportMetrics).toHaveBeenLastCalledWith(expect.objectContaining({ bridges: [] }));

      await vi.advanceTimersByTimeAsync(INTERVAL_MS);
      expect(api.reportMetrics).toHaveBeenCalledTimes(3);
    });

    it('drops events over the cap until the next regular report', async () => {
      await started();

      for (let i = 0; i < 3; i++) {
        await worker.reportEvent(['publishBridges']);
      }
      expect(api.reportMetrics).toHaveBeenCalledTimes(1 + SETTINGS.maxEventReportsPerUpdateInterval);

      await vi.advanceTimersByTimeAsync(INTERVAL_MS); // regular report
      expect(api.reportMetrics).toHaveBeenCalledTimes(2 + SETTINGS.maxEventReportsPerUpdateInterval);
      await worker.reportEvent(['publishBridges']);
      expect(api.reportMetrics).toHaveBeenCalledTimes(3 + SETTINGS.maxEventReportsPerUpdateInterval);
    });

    it('sends no event report before the first state or when the kind is not published', async () => {
      await worker.reportEvent(['publishBridges']);
      expect(api.reportMetrics).not.toHaveBeenCalled();

      api.getServerMe.mockResolvedValue(withSettings({ publishBridges: false }));
      api.reportMetrics.mockResolvedValue(withSettings({ publishBridges: false }));
      await started();
      await worker.reportEvent(['publishBridges', 'publishIntegrations']);
      expect(api.reportMetrics).toHaveBeenCalledTimes(1);
    });

    it('reports an integrations change only when integrations are published', async () => {
      api.reportMetrics.mockResolvedValue(withSettings({ publishIntegrations: true }));
      await started();

      await worker.reportEvent(['publishIntegrations']);
      expect(api.reportMetrics).toHaveBeenCalledTimes(2);
      expect(api.reportMetrics).toHaveBeenLastCalledWith(expect.objectContaining({ integrations: [] }));
    });

    it('sends nothing after stop()', async () => {
      await started();
      await worker.stop();
      await worker.reportEvent(['publishBridges']);
      expect(api.reportMetrics).toHaveBeenCalledTimes(1);
    });
  });

  describe('shutdown report', () => {
    const bridges = [{ username: 'AA', status: 'DOWN' }];

    const startedAndCleared = async () => {
      await started();
      api.reportMetrics.mockClear();
    };

    it('reports only the bridges, with the shutdown timeout', async () => {
      metrics.bridgesAtShutdown.mockResolvedValue(bridges);
      await startedAndCleared();

      await worker.beforeShutdown();

      expect(api.reportMetrics).toHaveBeenCalledTimes(1);
      expect(api.reportMetrics).toHaveBeenCalledWith({ bridges }, { timeout: SHUTDOWN_REPORT_TIMEOUT_MS });
    });

    it('sends no other report while the shutdown report is under way', async () => {
      let finish!: (value: unknown[]) => void;
      metrics.bridgesAtShutdown.mockReturnValue(new Promise((resolve) => (finish = resolve)));
      await startedAndCleared();

      const report = worker.beforeShutdown();
      await worker.reportEvent(['publishBridges']);
      await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
      expect(api.reportMetrics).not.toHaveBeenCalled();

      finish(bridges);
      await report;
      expect(api.reportMetrics).toHaveBeenCalledTimes(1);
    });

    it('sends nothing once the event report cap is reached', async () => {
      metrics.bridgesAtShutdown.mockResolvedValue(bridges);
      await startedAndCleared();
      for (let i = 0; i < SETTINGS.maxEventReportsPerUpdateInterval; i++) {
        await worker.reportEvent(['publishBridges']);
      }
      api.reportMetrics.mockClear();

      await worker.beforeShutdown();

      expect(api.reportMetrics).not.toHaveBeenCalled();
    });

    it('counts towards the event report cap', async () => {
      api.reportMetrics.mockResolvedValue(withSettings({ maxEventReportsPerUpdateInterval: 1 }));
      metrics.bridgesAtShutdown.mockResolvedValue(bridges);
      await startedAndCleared();

      await worker.beforeShutdown();
      await worker.beforeShutdown();

      expect(api.reportMetrics).toHaveBeenCalledTimes(1);
    });

    it('sends nothing before the first state, without bridge data, or when bridges are not published', async () => {
      await worker.beforeShutdown();
      expect(api.reportMetrics).not.toHaveBeenCalled();

      await startedAndCleared();
      await worker.beforeShutdown();
      expect(api.reportMetrics).not.toHaveBeenCalled();

      await worker.stop();
      metrics.bridgesAtShutdown.mockResolvedValue(bridges);
      api.getServerMe.mockResolvedValue(withSettings({ publishBridges: false }));
      api.reportMetrics.mockResolvedValue(withSettings({ publishBridges: false }));
      await worker.start();
      await vi.advanceTimersByTimeAsync(0);
      api.reportMetrics.mockClear();
      await worker.beforeShutdown();
      expect(api.reportMetrics).not.toHaveBeenCalled();
    });

    it('does not reject when the report fails', async () => {
      metrics.bridgesAtShutdown.mockResolvedValue(bridges);
      await startedAndCleared();
      api.reportMetrics.mockRejectedValueOnce(new Error('offline'));

      await expect(worker.beforeShutdown()).resolves.toBeUndefined();
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Shutdown report failed'));
    });
  });
});
