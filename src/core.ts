import type { API, Logging } from 'homebridge';
import { CredentialStore } from './auth/credentialStore.js';
import { AsyncMutex } from './util/mutex.js';
import { TokenRefresher } from './auth/tokenRefresher.js';
import { LinkService } from './link/linkService.js';
import { LinkServer } from './link/linkServer.js';
import { ensureDir } from './shared/fileStore.js';
import { resolvePaths } from './shared/paths.js';
import type { AuthState, LinkStatus } from './shared/protocol.js';
import { createHmCloudApiClient, HmCloudApiClient } from './api/api.js';
import axios from 'axios';
import { IWorker } from './workers/worker.js';
import { MetricsWorker } from './workers/metrics/metricsWorker.js';
import { resolvePlatformUi } from './platformUi/platformUi.js';

export type HomemanagerCoreOptions = {
  storagePath: string;
  apiBaseUrl: string;
  log: Logging;
  api: API
}

/**
 * Wires the platform-side services together. Exactly one instance exists, inside the
 * platform process; it is the sole owner of credentials.json.
 */
export class HomemanagerCore {
  readonly linkService: LinkService;
  private readonly store: CredentialStore;
  private readonly apiClient: HmCloudApiClient;
  private readonly refresher: TokenRefresher;
  private readonly linkServer: LinkServer;
  private readonly paths;
  private pairing = false;
  private refreshing = false;
  private storeError: Error | null = null;
  private workers: IWorker[] = [];
  private workersRunning = false;
  private workerSync: Promise<void> = Promise.resolve();

  constructor(private readonly options: HomemanagerCoreOptions) {
    const { log } = options;
    this.paths = resolvePaths(options.storagePath);
    this.apiClient = createHmCloudApiClient(axios.create({ baseURL: options.apiBaseUrl }));
    this.store = new CredentialStore(this.paths.credentials);
    const mutex = new AsyncMutex();

    this.refresher = new TokenRefresher(this.apiClient, this.store, mutex, log, {
      onRefreshingChange: (refreshing) => {
        this.refreshing = refreshing;
      },
      onRelinkRequired: () => this.syncWorkers(),
    });

    this.linkService = new LinkService(this.apiClient, this.store, this.refresher, mutex, log, {
      onPairingChange: (pairing) => {
        this.pairing = pairing;
      },
      onLinked: () => this.syncWorkers(),
      onUnlinked: () => this.syncWorkers(),
    });

    this.linkServer = new LinkServer(options.storagePath, this.linkService, () => this.snapshot(), log);

    const platformUi = resolvePlatformUi(options.storagePath);

    this.workers.push(new MetricsWorker(this.apiClient, this.refresher, this.options.api, platformUi, log));
  }

  async start(): Promise<void> {
    ensureDir(this.paths.dir);
    const creds = this.loadCredentials();
    if (creds?.refreshToken) {
      this.refresher.start();
    }
    this.syncWorkers();
    await this.linkServer.start();
  }

  stop(): void {
    this.linkServer.stop();
    this.queueWorkers(false);
    this.refresher.stop();
  }

  getState(): AuthState {
    if (this.pairing) {
      return 'PAIRING';
    }
    if (this.refreshing) {
      return 'REFRESHING';
    }
    const creds = this.loadCredentials();
    // An unreadable file is not "unpaired": RELINK_REQUIRED shows Unlink, which removes it.
    if (this.storeError) {
      return 'RELINK_REQUIRED';
    }
    if (creds?.refreshToken && this.refresher.hasValidAccessToken()) {
      return 'ACTIVE';
    }
    return creds?.relinkRequired ? 'RELINK_REQUIRED' : 'UNPAIRED';
  }

  /** Runs the workers while linked, regardless of access token validity, and stops them otherwise. */
  private syncWorkers(): void {
    const creds = this.loadCredentials();
    this.queueWorkers(Boolean(creds?.refreshToken && !creds.relinkRequired));
  }

  /**
   * Schedules a non-blocking sequential start or stop transition for all workers.
   */
  private queueWorkers(running: boolean): void {
    this.workerSync = this.workerSync.then(async () => {
      if (running === this.workersRunning) {
        return;
      }
      this.workersRunning = running;
      const results = await Promise.allSettled(this.workers.map(async (worker) => (running ? worker.start() : worker.stop())));
      for (const result of results) {
        if (result.status === 'rejected') {
          this.options.log.error(`Failed to ${running ? 'start' : 'stop'} worker: ${String(result.reason)}`);
        }
      }
    });
  }

  private loadCredentials() {
    try {
      const creds = this.store.load();
      this.storeError = null;
      return creds;
    } catch (err) {
      if (this.storeError?.message !== (err as Error).message) {
        this.options.log.error(String((err as Error).message));
      }
      this.storeError = err as Error;
      return null;
    }
  }

  private snapshot(): LinkStatus {
    const creds = this.loadCredentials();
    return {
      state: this.getState(),
      serverId: creds?.serverId ?? null,
      apiBaseUrl: this.options.apiBaseUrl,
      tokenExpiry: this.refresher.getAccessTokenExpiry(),
      linkedAt: creds?.linkedAt ?? null,
    };
  }
}
