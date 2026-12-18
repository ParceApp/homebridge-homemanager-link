import type { API, Logging } from 'homebridge';
import { LinkService } from './services/link/index.ts';
import { IpcService } from './services/ipc/index.ts';
import { ensureDir } from './shared/fileStore.ts';
import { resolvePaths, StoragePaths } from './shared/paths.ts';
import { ISessionWorker } from './sessionWorkers/sessionWorker.ts';
import { MetricsWorker } from './sessionWorkers/metrics/metricsWorker.ts';
import { ReportWorker } from './sessionWorkers/report/reportWorker.ts';
import { resolvePlatformUi } from './platformUi/platformUi.ts';
import { ApiService } from './services/api/index.ts';

export type HomemanagerCoreOptions = {
  storagePath: string;
  apiBaseUrl: string;
  log: Logging;
  api: API
}

/**
 * Wires the platform-side modules together. Exactly one instance exists, inside the platform process.
 */
export class HomemanagerLinkCore {
  readonly _linkService: LinkService;
  private readonly _apiService: ApiService;
  private readonly _ipcService: IpcService;
  private readonly _paths: StoragePaths;
  private _sessionWorkers: ISessionWorker[] = [];
  private _sessionWorkersRunning = false;
  private _sessionWorkerSync: Promise<void> = Promise.resolve();

  constructor(private readonly options: HomemanagerCoreOptions) {
    const { log } = options;
    this._paths = resolvePaths(options.storagePath);
    this._apiService = new ApiService({ baseUrl: options.apiBaseUrl });

    const platformUi = resolvePlatformUi(options.storagePath);

    this._linkService = new LinkService(
      this._apiService,
      options.storagePath,
      log,
      platformUi,
      {
        onLinkedChange: (linked) => this.queueSessionWorkers(linked),
      },
    );
    this._apiService.useAccessTokenProvider(this._linkService);

    const metricsWorker = new MetricsWorker(platformUi, log);
    const reportWorker = new ReportWorker(this._apiService, this._linkService, metricsWorker, log);
    metricsWorker.registerOnEventListener((kinds) => void reportWorker.reportEvent(kinds));
    this._sessionWorkers.push(metricsWorker, reportWorker);

    this._ipcService = new IpcService(options.storagePath, this._linkService, reportWorker, options.apiBaseUrl, log);
  }

  async start(): Promise<void> {
    ensureDir(this._paths.dir);
    this._linkService.start();
    await this._ipcService.start();
  }

  stop(): void {
    this._ipcService.stop();
    this._linkService.stop();
    void Promise.allSettled(this._sessionWorkers.map((worker) => worker.beforeShutdown()))
      .then(() => this.queueSessionWorkers(false));
  }

  /**
   * Schedules a non-blocking sequential start or stop transition for all session workers.
   */
  private queueSessionWorkers(running: boolean): void {
    this._sessionWorkerSync = this._sessionWorkerSync.then(async () => {
      if (running === this._sessionWorkersRunning) {
        return;
      }
      this._sessionWorkersRunning = running;
      const results = await Promise.allSettled(
        this._sessionWorkers.map(async (worker) => {
          return running
            ? worker.start()
            : worker.stop();
        }),
      );

      for (const result of results) {
        if (result.status === 'rejected') {
          this.options.log.error(`Failed to ${running ? 'start' : 'stop'} session worker: ${String(result.reason)}`);
        }
      }
    });
  }
}
