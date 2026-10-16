import type { Logging } from 'homebridge';
import type { AuthTokens } from '../shared/protocol.js';
import type { CredentialStore } from './credentialStore.js';
import { getMillisecondsUntilExpiry } from '../util/jwt.js';
import type { AsyncMutex } from '../util/mutex.js';
import { HmCloudApiClient } from '../api/api.js';
import { isAxiosError } from 'axios';

const INITIAL_RETRY_MS = 30_000;
const MAX_RETRY_MS = 10 * 60_000;
const REFRESH_MARGIN_SECONDS = 90;

export interface TokenRefresherEvents {
  /** Called when refreshing starts or finishes (in-memory REFRESHING state). */
  onRefreshingChange?: (refreshing: boolean) => void;
  /** Called after new tokens have been persisted. */
  onRefreshed?: () => void;
  /** Called after the refresh token was rejected and credentials were marked relinkRequired. */
  onRelinkRequired?: () => void;
}

/**
 * Keeps the server access token fresh. Runs only in the platform process and shares
 * its mutex with LinkService so a rotation can never interleave with claim/unlink.
 */
export class TokenRefresher {
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private retryDelayMs = INITIAL_RETRY_MS;
  private running = false;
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
   * Schedules the next refresh based on the stored access token's expiry.
   */
  start(accessToken: string): void {
    this.running = true;
    this.unsaved = null;
    this.retryDelayMs = INITIAL_RETRY_MS;
    const delay = getMillisecondsUntilExpiry(accessToken, REFRESH_MARGIN_SECONDS);
    this.log.debug(`Next token refresh in ${Math.round(delay / 1000)}s`);
    this.schedule(delay);
  }

  stop(): void {
    this.running = false;
    this.clearTimer();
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
    if (!this.running || !creds?.tokens) {
      return;
    }

    this.events.onRefreshingChange?.(true);
    try {
      this.log.debug('Refreshing cloud API access token...');
      const tokens = this.unsaved ?? (await this.apiClient.serverAuthControllerRefreshTokenV1({ refreshToken: creds.tokens.refreshToken })).data;
      this.unsaved = tokens;
      this.store.save({ ...creds, tokens, updatedAt: new Date().toISOString() });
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
