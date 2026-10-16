import type { Logging } from 'homebridge';
import { CredentialStore } from './auth/credentialStore.js';
import { getTokenExpiryIso } from './util/jwt.js';
import { AsyncMutex } from './util/mutex.js';
import { TokenRefresher } from './auth/tokenRefresher.js';
import { LinkService } from './link/linkService.js';
import { LinkServer } from './link/linkServer.js';
import { ensureDir } from './shared/fileStore.js';
import { resolvePaths } from './shared/paths.js';
import type { AuthState, LinkStatus } from './shared/protocol.js';
import { createHmCloudApiClient, HmCloudApiClient } from './api/api.js';
import axios from 'axios';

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
  private readonly apiClient: HmCloudApiClient;
  private readonly refresher: TokenRefresher;
  private readonly linkServer: LinkServer;
  private readonly paths;
  private pairing = false;
  private refreshing = false;
  private storeError: Error | null = null;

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
    });

    this.linkService = new LinkService(this.apiClient, this.store, this.refresher, mutex, log, {
      onPairingChange: (pairing) => {
        this.pairing = pairing;
      },
    });

    this.linkServer = new LinkServer(options.storagePath, this.linkService, () => this.snapshot(), log);
  }

  async start(): Promise<void> {
    ensureDir(this.paths.dir);
    const creds = this.loadCredentials();
    if (creds?.tokens) {
      this.refresher.start(creds.tokens.accessToken);
    }
    this.options.log.info(`Homemanager Cloud status: ${this.getState()}`);
    await this.linkServer.start();
  }

  stop(): void {
    this.linkServer.stop();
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

  private snapshot(): LinkStatus {
    const creds = this.loadCredentials();
    return {
      state: this.getState(),
      serverId: creds?.serverId ?? null,
      apiBaseUrl: this.options.apiBaseUrl,
      tokenExpiry: creds?.tokens ? getTokenExpiryIso(creds.tokens.accessToken) : null,
      linkedAt: creds?.linkedAt ?? null,
    };
  }
}
