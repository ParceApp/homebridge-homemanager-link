import type { Logging } from 'homebridge';
import type { AuthTokens } from '../shared/protocol.js';
import type { CredentialStore } from './credentialStore.js';
import { getMillisecondsUntilExpiry, getTokenExpiryIso } from '../util/jwt.js';
import type { AsyncMutex } from '../util/mutex.js';
import { HmCloudApiClient } from '../api/api.js';
import { isAxiosError } from 'axios';

const INITIAL_RETRY_MS = 30_000;
const MAX_RETRY_MS = 10 * 60_000;
const REFRESH_MARGIN_SECONDS = 90;

export interface TokenRefresherEvents {
  /** Called when refreshing starts or finishes (in-memory REFRESHING state). */
  onRefreshingChange?: (refreshing: boolean) => void;
  /** Called after a new refresh token has been persisted. */
  onRefreshed?: () => void;
  /** Called after the refresh token was rejected and credentials were marked relinkRequired. */
  onRelinkRequired?: () => void;
}

/**
 * Keeps the server access token fresh and is its only holder: the access token lives in
 * memory, only the refresh token is persisted. Runs only in the platform process and shares
 * its mutex with LinkService so a rotation can never interleave with claim/unlink.
 */
export class TokenRefresher {
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private retryDelayMs = INITIAL_RETRY_MS;
  private running = false;
  private accessToken: string | null = null;
  /** Rotated tokens whose save failed. The old refresh token is spent, so retry the save, not the rotation. */
  private unsaved: AuthTokens | null = null;

  constructor(
    private readonly apiClient: HmCloudApiClient,
    private readonly store: CredentialStore,
    private readonly mutex: AsyncMutex,
    private readonly log: Logging,
    private readonly events: TokenRefresherEvents = {},
  ) {}

  /**
   * Schedules the next refresh based on the access token's expiry. Without a token
   * (e.g. after a restart, since it is never persisted) it rotates immediately.
   */
  start(accessToken?: string): void {
    this.running = true;
    this.unsaved = null;
    this.retryDelayMs = INITIAL_RETRY_MS;
    this.accessToken = accessToken ?? null;
    const delay = accessToken ? getMillisecondsUntilExpiry(accessToken, REFRESH_MARGIN_SECONDS) : 0;
    this.log.debug(`Next token refresh in ${Math.round(delay / 1000)}s`);
    this.schedule(delay);
  }

  stop(): void {
    this.running = false;
    this.accessToken = null;
    this.clearTimer();
  }

  hasValidAccessToken(): boolean {
    return this.accessToken != null && getMillisecondsUntilExpiry(this.accessToken, 0) > 0;
  }

  /**
   * Returns a valid access token, refreshing first if it is missing or expired.
   * Must not be called while holding the mutex: refreshNow() takes it too.
   * @throws when not linked, relink is required, or the refresh fails.
   */
  async getAccessToken(): Promise<string> {
    if (this.accessToken && this.hasValidAccessToken()) {
      return this.accessToken;
    }
    if (!this.running) {
      throw new Error('Not linked to Homemanager Cloud.');
    }
    await this.refreshNow();
    if (!this.accessToken) {
      throw new Error('No access token available after refresh.');
    }
    return this.accessToken;
  }

  getAccessTokenExpiry(): string | null {
    return this.accessToken ? getTokenExpiryIso(this.accessToken) : null;
  }

  /**
   * Refreshes now. Concurrent callers share the same in-flight rotation, so a single-use
   * refresh token is never sent twice.
   */
  refreshNow(): Promise<void> {
    if (!this.inFlight) {
      this.inFlight = this.mutex
        .runExclusive(() => this.rotate())
        .finally(() => {
          this.inFlight = null;
        });
    }
    return this.inFlight;
  }

  private schedule(delayMs: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refreshNow().catch(() => {
        // Already logged and rescheduled inside rotate()
      });
    }, delayMs);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async rotate(): Promise<void> {
    // Re-read under the lock: an unlink or relink may have happened since scheduling.
    const creds = this.store.load();
    if (!this.running || !creds?.refreshToken) {
      return;
    }

    this.events.onRefreshingChange?.(true);
    try {
      this.log.debug('Refreshing cloud API access token...');
      const tokens = this.unsaved ?? (await this.apiClient.serverAuthControllerRefreshTokenV1({ refreshToken: creds.refreshToken })).data;
      this.unsaved = tokens;
      this.store.save({ ...creds, refreshToken: tokens.refreshToken, updatedAt: new Date().toISOString() });
      this.unsaved = null;
      this.log.debug('Cloud API access token refreshed.');
      this.events.onRefreshingChange?.(false);
      this.events.onRefreshed?.();
      if (this.running) {
        this.start(tokens.accessToken);
      }
    } catch (err) {
      this.events.onRefreshingChange?.(false);
      if (isAxiosError(err) && err.response?.status === 401) {
        this.log.error('Cloud session expired, was revoked, or the refresh token was reused. Relink via the Homemanager app.');
        this.stop();
        this.store.save({
          serverId: creds.serverId,
          linkedAt: creds.linkedAt,
          relinkRequired: true,
          updatedAt: new Date().toISOString(),
        });
        this.events.onRelinkRequired?.();
      } else {
        this.log.warn(`Token refresh failed (${String(err)}). Retrying in ${Math.round(this.retryDelayMs / 1000)}s.`);
        if (this.running) {
          this.schedule(this.retryDelayMs);
          this.retryDelayMs = Math.min(this.retryDelayMs * 2, MAX_RETRY_MS);
        }
      }
      throw err;
    }
  }
}
