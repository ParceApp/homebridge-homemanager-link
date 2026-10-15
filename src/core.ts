import type { Logging } from 'homebridge';
import { HomemanagerApiClient } from './auth/apiClient.js';
import { CredentialStore } from './auth/credentialStore.js';
import { getTokenExpiryIso } from './auth/jwt.js';
import { AsyncMutex } from './auth/mutex.js';
import { TokenRefresher } from './auth/tokenRefresher.js';
import { LinkService } from './link/linkService.js';
import { RequestInbox } from './link/requestInbox.js';
import { StatusPublisher } from './link/statusPublisher.js';
import { ensureDir } from './shared/fileStore.js';
import { resolvePaths } from './shared/paths.js';
import type { AuthState, PluginStatus } from './shared/protocol.js';

export interface HomemanagerCoreOptions {
  storagePath: string;
  apiBaseUrl: string;
  log: Logging;
}

/**
 * Wires the platform-side services together. Exactly one instance exists, inside the
 * platform process; it is the sole owner of credentials.json.
 */
export class HomemanagerCore {
  readonly linkService: LinkService;
  private readonly store: CredentialStore;
  private readonly apiClient: HomemanagerApiClient;
  private readonly refresher: TokenRefresher;
  private readonly inbox: RequestInbox;
  private readonly status: StatusPublisher;
  private readonly paths;
  private pairing = false;
  private refreshing = false;
  private storeError: Error | null = null;

  constructor(private readonly options: HomemanagerCoreOptions) {
    const { log } = options;
    this.paths = resolvePaths(options.storagePath);
    this.apiClient = new HomemanagerApiClient(options.apiBaseUrl);
    this.store = new CredentialStore(this.paths.credentials);
    const mutex = new AsyncMutex();

    this.status = new StatusPublisher(this.paths.status, () => this.snapshot(), log);
    const publish = () => this.status.publish();

    this.refresher = new TokenRefresher(this.apiClient, this.store, mutex, log, {
      onRefreshingChange: (refreshing) => {
        this.refreshing = refreshing;
        publish();
      },
      onRefreshed: publish,
      onRelinkRequired: publish,
    });

    this.linkService = new LinkService(this.apiClient, this.store, this.refresher, mutex, log, {
      onPairingChange: (pairing) => {
        this.pairing = pairing;
        publish();
      },
      onLinked: publish,
      onUnlinked: publish,
    });

    this.inbox = new RequestInbox(this.paths.requests, this.linkService, (result) => this.status.setResult(result), log);
  }

  start(): void {
    ensureDir(this.paths.dir);
    const creds = this.loadCredentials();
    if (creds?.tokens) {
      this.refresher.start(creds.tokens.accessToken);
    }
    this.options.log.info(`Homemanager Cloud status: ${this.getState()}`);
    this.status.start();
    this.inbox.start();
  }

  stop(): void {
    this.inbox.stop();
    this.refresher.stop();
    this.status.stop();
  }

  /** Processes pending UI requests immediately (used by tests). */
  processRequests(): Promise<void> {
    return this.inbox.trigger();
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
    if (creds?.tokens) {
      return 'ACTIVE';
    }
    return creds?.relinkRequired ? 'RELINK_REQUIRED' : 'UNPAIRED';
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

  private snapshot(): Omit<PluginStatus, 'pid' | 'heartbeatAt' | 'recentResults'> {
    const creds = this.loadCredentials();
    return {
      state: this.getState(),
      serverId: creds?.serverId ?? null,
      apiBaseUrl: this.apiClient.getBaseUrl(),
      tokenExpiry: creds?.tokens ? getTokenExpiryIso(creds.tokens.accessToken) : null,
      linkedAt: creds?.linkedAt ?? null,
    };
  }
}
