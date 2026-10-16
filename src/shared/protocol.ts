/**
 * Types shared between the platform process and the plugin UI server.
 * The two processes only communicate over the local socket described in ipc.ts.
 */

/** PAIRING and REFRESHING are in-memory only; they are reported to the UI but never stored in credentials.json. */
export type AuthState = 'UNPAIRED' | 'PAIRING' | 'ACTIVE' | 'REFRESHING' | 'RELINK_REQUIRED';

export type LinkErrorCode =
  | 'ALREADY_LINKED'
  | 'NOT_LINKED'
  | 'CLAIM_FAILED'
  | 'PLUGIN_NOT_RUNNING'
  | 'TIMEOUT'
  | 'INVALID_REQUEST'
  | 'INTERNAL';

export class LinkError extends Error {
  constructor(
    public readonly code: LinkErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LinkError';
  }
}

/** Bumped on any incompatible message change; the UI server and platform can run different plugin builds until a restart. */
export const LINK_PROTOCOL_VERSION = 1;

export type LinkRequestType = 'status' | 'claim' | 'unlink';

export interface LinkRequest {
  v: number;
  type: LinkRequestType;
  registrationToken?: string;
}

/** Public link state. Never contains tokens. */
export interface LinkStatus {
  state: AuthState;
  serverId: string | null;
  apiBaseUrl: string;
  tokenExpiry: string | null;
  linkedAt: string | null;
}

export type LinkResponse =
  | { ok: true; status: LinkStatus }
  | { ok: false; error: { code: LinkErrorCode; message: string } };

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}
