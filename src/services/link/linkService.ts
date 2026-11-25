import type { Logging } from 'homebridge';
import { isAxiosError } from 'axios';
import { readJson, removeFile, writeJsonAtomic } from '../../shared/fileStore.js';
import { resolvePaths } from '../../shared/paths.js';
import { LinkError, type AuthTokens, type LinkStatus, AuthState } from '../../shared/ipc/protocol.js';
import { getMillisecondsUntilExpiry, getSubject, getTokenExpiryIso } from '../../util/jwt.js';
import { AsyncMutex } from '../../util/mutex.js';
import { Backoff } from '../../util/backoff.js';
import { RETRY_INITIAL_MS, RETRY_MAX_MS } from '../../settings.js';
import { ApiService } from '../api/apiService.js';

const REFRESH_MARGIN_SECONDS = 90;

/**
 * Contents of credentials.json. Only stable states are stored: refresh token present (linked),
 * relinkRequired, or no file at all (unpaired). The access token is never persisted.
 */
type StoredCredentials = {
  serverId: string;
  refreshToken?: string;
  relinkRequired?: boolean;
  linkedAt: string;
  updatedAt: string;
}

/** The Link's status; the IPC server adds apiBaseUrl when reporting it to the UI. */
export type LinkServiceStatus = Omit<LinkStatus, 'apiBaseUrl'>;

export type LinkServiceEvents = {
  /** Called on start() with the current value, and whenever a Claim, Unlink or Relink required changes it. */
  onLinkedChange?: (linked: boolean) => void;
}

/**
 * Owns the Link with Homemanager Cloud: Claim, Unlink, Rotation and credentials.json. Exactly one instance
 * exists, inside the platform process, so credentials are loaded once and written through. Claim, Unlink and
 * Rotation run under one lock, so a Rotation can never interleave with a Claim or Unlink.
 */
export class LinkService {
  private readonly filePath: string;
  private readonly mutex = new AsyncMutex();
  private creds: StoredCredentials | null = null;
  /** credentials.json exists but cannot be read; reported as RELINK_REQUIRED so Unlink or Claim can replace it. */
  private unreadable = false;
  private started = false;
  private claiming = false;
  private accessToken: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private readonly retryBackoff = new Backoff(RETRY_INITIAL_MS, RETRY_MAX_MS);
  /** Rotated tokens whose save failed. The old refresh token is spent, so retry the save, not the Rotation. */
  private unsaved: AuthTokens | null = null;
  /** Set by the ReportWorker from the cloud's answer; never stored, the cloud is asked again after a restart. */
  private suspended = false;

  constructor(
    private readonly apiService: ApiService,
    storagePath: string,
    private readonly log: Logging,
    private readonly events: LinkServiceEvents = {},
  ) {
    this.filePath = resolvePaths(storagePath).credentials;
  }

  /** Loads credentials and, when linked, rotates right away: the access token does not survive a restart. */
  start(): void {
    this.started = true;
    const result = readJson<StoredCredentials>(this.filePath);
    this.creds = result.kind === 'ok' ? result.data : null;
    this.unreadable = result.kind === 'error';
    if (result.kind === 'error') {
      this.log.error(`Credentials file ${this.filePath} is unreadable: ${result.error.message}`);
    }
    if (this.isLinked()) {
      this.schedule(0);
    }
    this.events.onLinkedChange?.(this.isLinked());
  }

  /** Keeps the access token for the shutdown report; once stopped, nothing can rotate it. */
  stop(): void {
    this.started = false;
    this.clearTimer();
    this.unsaved = null;
  }

  /** Whether the cloud reports the Link as Suspended. Only changes what status() reports. */
  setSuspended(suspended: boolean): void {
    this.suspended = suspended;
  }

  status(): LinkServiceStatus {
    let state: AuthState = 'UNPAIRED';
    if (this.claiming) {
      state = 'PAIRING';
    } else if (this.unreadable || this.creds?.relinkRequired) {
      state = 'RELINK_REQUIRED';
    } else if (this.isLinked()) {
      state = this.suspended ? 'SUSPENDED' : 'ACTIVE';
    }

    return {
      state,
      serverId: this.creds?.serverId ?? null,
      tokenExpiry: this.accessToken ? getTokenExpiryIso(this.accessToken) : null,
      linkedAt: this.creds?.linkedAt ?? null,
    };
  }

  /**
   * Returns a valid access token, rotating first if it is missing or expired.
   * @throws when not linked, relink is required, or the Rotation fails.
   */
  async getAccessToken(): Promise<string> {
    if (this.accessToken && getMillisecondsUntilExpiry(this.accessToken, 0) > 0) {
      return this.accessToken;
    }
    if (!this.started || !this.isLinked()) {
      throw new Error('Not linked to Homemanager Cloud.');
    }
    await this.rotateNow();
    if (!this.accessToken) {
      throw new Error('No access token available after refresh.');
    }
    return this.accessToken;
  }

  /**
   * Rotates because the cloud rejected `token`. If a Rotation already replaced it (concurrent 401s), returns the
   * current token instead, so one rejection never spends more than one refresh token.
   * @throws like getAccessToken().
   */
  async rotateRejectedToken(token: string): Promise<string> {
    if (this.accessToken === token) {
      this.log.debug('Cloud API rejected the access token; rotating.');
      this.accessToken = null;
    }
    return this.getAccessToken();
  }

  /**
   * Exchanges a Registration token for a server token pair. Nothing is persisted unless the Claim fully succeeds.
   * @throws LinkError
   */
  claim(registrationToken: string): Promise<void> {
    return this.mutex.runExclusive(async () => {
      if (this.isLinked()) {
        throw new LinkError('ALREADY_LINKED', 'This server is already linked. Unlink it before linking again.');
      }

      this.claiming = true;
      try {
        let tokens;
        try {
          const res = await this.apiService.claimServer(registrationToken);
          tokens = res.tokens;
        } catch (err) {
          throw new LinkError('CLAIM_FAILED', `Claim failed: ${err instanceof Error ? err.message : String(err)}`);
        }

        const serverId = getSubject(tokens.accessToken);
        if (!serverId) {
          throw new LinkError('CLAIM_FAILED', 'Claim response access token has no subject (server id).');
        }

        const now = new Date().toISOString();
        this.save({ serverId, refreshToken: tokens.refreshToken, linkedAt: now, updatedAt: now });
        this.unsaved = null;
        this.retryBackoff.reset();
        this.useAccessToken(tokens.accessToken);
        this.log.info(`Linked to Homemanager Cloud as server ${serverId}.`);
      } finally {
        this.claiming = false;
      }
      this.events.onLinkedChange?.(true);
    });
  }

  /**
   * Unlinks in the cloud and removes local credentials, even if the cloud cannot be reached.
   * Also clears Relink required, including an unreadable credentials file.
   * @throws LinkError
   */
  unlink(): Promise<void> {
    return this.mutex.runExclusive(async () => {
      if (!this.creds && !this.unreadable) {
        throw new LinkError('NOT_LINKED', 'This server is not linked.');
      }

      this.stopRotation();
      const refreshToken = this.creds?.refreshToken;
      if (refreshToken) {
        try {
          await this.apiService.unlinkServer(refreshToken);
        } catch (err) {
          this.log.warn(`Could not unlink server, removing local credentials anyway: ${String(err)}`);
        }
      }

      removeFile(this.filePath);
      this.creds = null;
      this.unreadable = false;
      this.log.info('Unlinked from Homemanager Cloud.');
      this.events.onLinkedChange?.(false);
    });
  }

  private isLinked(): boolean {
    return Boolean(this.creds?.refreshToken);
  }

  private save(creds: StoredCredentials): void {
    writeJsonAtomic(this.filePath, creds);
    this.creds = creds;
    this.unreadable = false;
  }

  /** Holds a fresh access token and schedules the next Rotation shortly before it expires. */
  private useAccessToken(accessToken: string): void {
    this.accessToken = accessToken;
    const delay = getMillisecondsUntilExpiry(accessToken, REFRESH_MARGIN_SECONDS);
    this.log.debug(`Next token refresh in ${Math.round(delay / 1000)}s`);
    this.schedule(delay);
  }

  private stopRotation(): void {
    this.clearTimer();
    this.accessToken = null;
    this.unsaved = null;
  }

  /** Concurrent callers share one in-flight Rotation, so a single-use refresh token is never sent twice. */
  private rotateNow(): Promise<void> {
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
      this.rotateNow().catch(() => {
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
    // Checked under the lock: an Unlink may have happened since scheduling.
    const creds = this.creds;
    if (!this.started || !creds?.refreshToken) {
      return;
    }

    try {
      this.log.debug('Refreshing cloud API access token...');
      const tokens = this.unsaved ?? (await this.apiService.refreshToken(creds.refreshToken));
      this.unsaved = tokens;
      this.save({ ...creds, refreshToken: tokens.refreshToken, updatedAt: new Date().toISOString() });
      this.unsaved = null;
      this.retryBackoff.reset();
      this.log.debug('Cloud API access token refreshed.');
      if (this.started) {
        this.useAccessToken(tokens.accessToken);
      }
    } catch (err) {
      if (isAxiosError(err) && err.response?.status === 401) {
        this.log.error('Cloud session expired or was revoked. Relink via the Homemanager app.');
        this.stopRotation();
        this.save({
          serverId: creds.serverId,
          linkedAt: creds.linkedAt,
          relinkRequired: true,
          updatedAt: new Date().toISOString(),
        });
        this.events.onLinkedChange?.(false);
      } else {
        const delayMs = this.retryBackoff.next();
        this.log.warn(`Token refresh failed (${String(err)}). Retrying in ${Math.round(delayMs / 1000)}s.`);
        if (this.started) {
          this.schedule(delayMs);
        }
      }
      throw err;
    }
  }
}
