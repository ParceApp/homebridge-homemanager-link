import type { Logging } from 'homebridge';
import type { CredentialStore } from '../auth/credentialStore.js';
import { getSubject } from '../util/jwt.js';
import type { AsyncMutex } from '../util/mutex.js';
import type { TokenRefresher } from '../auth/tokenRefresher.js';
import { LinkError } from '../shared/protocol.js';
import { buildAuthHeaders, HmCloudApiClient } from '../api/api.js';

export interface LinkServiceEvents {
  onPairingChange?: (pairing: boolean) => void;
  onLinked?: () => void;
  onUnlinked?: () => void;
}

/**
 * Claims and unlinks this server. Runs only in the platform process, under the same
 * mutex as TokenRefresher.
 */
export class LinkService {
  constructor(
    private readonly apiClient: HmCloudApiClient,
    private readonly store: CredentialStore,
    private readonly refresher: TokenRefresher,
    private readonly mutex: AsyncMutex,
    private readonly log: Logging,
    private readonly events: LinkServiceEvents = {},
  ) {}

  /**
   * Exchanges a registration token from the app for a server token pair.
   * Nothing is persisted unless the claim fully succeeds.
   */
  claim(registrationToken: string): Promise<void> {
    return this.mutex.runExclusive(async () => {
      let linked = false;
      try {
        linked = Boolean(this.store.load()?.refreshToken);
      } catch {
        // An unreadable credentials file holds no usable tokens; a successful claim replaces it.
      }
      if (linked) {
        throw new LinkError('ALREADY_LINKED', 'This server is already linked. Unlink it before linking again.');
      }

      this.events.onPairingChange?.(true);
      try {
        let tokens;
        try {
          const res = await this.apiClient.serverAuthControllerClaimServerV1({ headers: buildAuthHeaders(registrationToken) });
          tokens = res.data.tokens;
        } catch (err) {
          throw new LinkError('CLAIM_FAILED', `Claim failed: ${err instanceof Error ? err.message : String(err)}`);
        }

        const serverId = getSubject(tokens.accessToken);
        if (!serverId) {
          throw new LinkError('CLAIM_FAILED', 'Claim response access token has no subject (server id).');
        }

        const now = new Date().toISOString();
        this.store.save({ serverId, refreshToken: tokens.refreshToken, linkedAt: now, updatedAt: now });
        await this.refresher.start(tokens.accessToken);
        this.log.info(`Linked to Homemanager Cloud as server ${serverId}.`);
      } finally {
        this.events.onPairingChange?.(false);
      }
      this.events.onLinked?.();
    });
  }

  /**
   * Unlinks the server and removes local credentials.
   * Also clears a RELINK_REQUIRED marker.
   */
  unlink(): Promise<void> {
    return this.mutex.runExclusive(async () => {
      let creds;
      try {
        creds = this.store.load();
      } catch (err) {
        // Unlinking is the recovery path for an unreadable credentials file.
        this.log.warn(`${String(err)} Removing it.`);
        this.refresher.stop();
        this.store.clear();
        this.events.onUnlinked?.();
        return;
      }
      if (!creds) {
        throw new LinkError('NOT_LINKED', 'This server is not linked.');
      }

      this.refresher.stop();
      if (creds.refreshToken) {
        try {
          await this.apiClient.serverAuthControllerUnlinkServerV1({ refreshToken: creds.refreshToken });
        } catch (err) {
          this.log.warn(`Could not unlink server, removing local credentials anyway: ${String(err)}`);
        }
      }

      this.store.clear();
      this.log.info('Unlinked from Homemanager Cloud.');
      this.events.onUnlinked?.();
    });
  }
}
