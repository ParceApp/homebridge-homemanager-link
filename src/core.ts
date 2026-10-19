import type { API, Logging } from 'homebridge';
import { LinkService } from './services/link/linkService.js';
import { IpcService } from './services/ipc/ipcService.js';
import { ensureDir } from './shared/fileStore.js';
import { resolvePaths, StoragePaths } from './shared/paths.js';
import { createHmCloudApiClient, HmCloudApiClient } from './api/api.js';
import axios from 'axios';
import { ISessionWorker } from './sessionWorkers/sessionWorker.js';
import { MetricsWorker } from './sessionWorkers/metrics/metricsWorker.js';
import { resolvePlatformUi } from './platformUi/platformUi.js';

export type HomemanagerCoreOptions = {
  storagePath: string;
  apiBaseUrl: string;
  log: Logging;
  api: API
}

/**
 * Wires the platform-side modules together. Exactly one instance exists, inside the platform process.
 */
export class HomemanagerCore {
  readonly linkService: LinkService;
  private readonly apiClient: HmCloudApiClient;
  private readonly ipcService: IpcService;
  private readonly paths: StoragePaths;
  private sessionWorkers: ISessionWorker[] = [];
  private sessionWorkersRunning = false;
  private sessionWorkerSync: Promise<void> = Promise.resolve();

  constructor(private readonly options: HomemanagerCoreOptions) {
    const { log } = options;
    this.paths = resolvePaths(options.storagePath);
    this.apiClient = createHmCloudApiClient(axios.create({ baseURL: options.apiBaseUrl }));

    // Session workers run while linked, regardless of access token validity, and stop otherwise.
    this.linkService = new LinkService(this.apiClient, options.storagePath, log, {
      onLinkedChange: (linked) => this.queueSessionWorkers(linked),
    });

    this.ipcService = new IpcService(options.storagePath, this.linkService, options.apiBaseUrl, log);

    const platformUi = resolvePlatformUi(options.storagePath);

    this.sessionWorkers.push(new MetricsWorker(this.apiClient, this.linkService, this.options.api, platformUi, log));
  }

  async start(): Promise<void> {
    ensureDir(this.paths.dir);
    this.linkService.start();
    await this.ipcService.start();
  }

  stop(): void {
    this.ipcService.stop();
    this.queueSessionWorkers(false);
    this.linkService.stop();
  }

  /**
   * Schedules a non-blocking sequential start or stop transition for all session workers.
   */
  private queueSessionWorkers(running: boolean): void {
    this.sessionWorkerSync = this.sessionWorkerSync.then(async () => {
      if (running === this.sessionWorkersRunning) {
        return;
      }
      this.sessionWorkersRunning = running;
      const results = await Promise.allSettled(this.sessionWorkers.map(async (worker) => (running ? worker.start() : worker.stop())));
      for (const result of results) {
        if (result.status === 'rejected') {
          this.options.log.error(`Failed to ${running ? 'start' : 'stop'} session worker: ${String(result.reason)}`);
        }
      }
    });
  }
}
