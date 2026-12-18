import type { Logging } from 'homebridge';
import { isAxiosError } from 'axios';
import { readJson, removeFile, writeJsonAtomic } from '../../shared/fileStore.ts';
import { resolvePaths } from '../../shared/paths.ts';
import { AuthState, type AuthTokens, LinkError } from '../../shared/ipc/protocol.ts';
import { getMillisecondsUntilExpiry, getSubject, getTokenExpiryIso } from '../../util/jwt.ts';
import { AsyncMutex } from '../../util/mutex.ts';
import { Backoff } from '../../util/backoff.ts';
import { RETRY_INITIAL_MS, RETRY_MAX_MS } from '../../settings.ts';
import { ApiService } from '../api/index.ts';
import { LinkServiceEvents, LinkServiceStatus, StoredCredentials } from './types.ts';
import { PlatformUi } from '../../platformUi/platformUi.ts';

const REFRESH_MARGIN_SECONDS = 90;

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
  private suspended = false;

  constructor(
    private readonly apiService: ApiService,
    storagePath: string,
    private readonly log: Logging,
    private readonly platformUi: PlatformUi | undefined,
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
      this.platformUi?.reloadConfig();
      try {
        const configServerId = this.platformUi?.getHomemanagerServerId();
        if (!configServerId) {
          throw new LinkError('SERVER_ID_MISMATCH', 'Cannot claim: Homemanager server has not been assigned a server ID yet.');
        }

        const registrationServerId = getSubject(registrationToken);
        if (!registrationServerId) {
          throw new LinkError('CLAIM_FAILED', 'Registration token has no subject (server id).');
        }
        if (registrationServerId !== configServerId) {
          throw new LinkError('SERVER_ID_MISMATCH', 'Registration token server id does not match the configured server id.');
        }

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
        if (serverId !== configServerId) {
          throw new LinkError('SERVER_ID_MISMATCH', 'Claim response server id does not match the configured server id.');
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

      this.clearCredentials();
      this.log.info('Unlinked from Homemanager Cloud.');
    });
  }

  private clearCredentials(): void {
    this.stopRotation();
    removeFile(this.filePath);
    this.creds = null;
    this.unreadable = false;
    this.events.onLinkedChange?.(false);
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

  /**
   * Rotates even if the access token is still valid; does nothing when not linked.
   * Concurrent callers share one in-flight Rotation, so a single-use refresh token is never sent twice.
   * @throws when the Rotation fails.
   */
  rotateNow(): Promise<void> {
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
      if (this.retryBackoff.retrying) {
        this.log.info('Token refresh works again.');
      }
      this.retryBackoff.reset();

      const platformServerId = this.platformUi?.getHomemanagerServerId();
      if (!platformServerId || getSubject(tokens.accessToken) !== platformServerId) {
        this.log.error('Server ID mismatch after token refresh. Removing local credentials.');
        this.clearCredentials();
        return;
      }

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
        const level = this.retryBackoff.retrying ? 'debug' : 'warn';
        const delayMs = this.retryBackoff.next();
        this.log[level](`Token refresh failed (${String(err)}). Retrying in ${Math.round(delayMs / 1000)}s.`);

        if (this.started) {
          this.schedule(delayMs);
        }
      }

      throw err;
    }
  }
}
