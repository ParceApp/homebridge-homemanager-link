import { LinkStatus } from '../../shared/ipc/protocol.ts';

/**
 * Contents of credentials.json. Only stable states are stored: refresh token present (linked),
 * relinkRequired, or no file at all (unpaired). The access token is never persisted.
 */
export type StoredCredentials = {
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