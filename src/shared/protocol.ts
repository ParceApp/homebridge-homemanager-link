/**
 * Types shared between the platform process and the plugin UI server.
 * The two processes only communicate through the files described in paths.ts.
 */

/** PAIRING and REFRESHING are in-memory only; they appear in status.json but never in credentials.json. */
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

export type LinkRequestType = 'claim' | 'unlink';

export interface LinkRequest {
  id: string;
  type: LinkRequestType;
  registrationToken?: string;
  createdAt: string;
}

export interface LinkResult {
  requestId: string;
  ok: boolean;
  error?: { code: LinkErrorCode; message: string };
}

export interface PluginStatus {
  state: AuthState;
  serverId: string | null;
  apiBaseUrl: string;
  tokenExpiry: string | null;
  linkedAt: string | null;
  pid: number;
  heartbeatAt: string;
  /** Results of the most recent link requests, newest last (several UI sessions may be waiting). */
  recentResults: LinkResult[];
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}
