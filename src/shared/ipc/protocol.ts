/**
 * Types shared between the platform process and the plugin UI server.
 * The two processes only communicate over the local socket described in ipc.ts.
 */

/** PAIRING is in-memory only; it is reported to the UI but never stored in credentials.json. */
export type AuthState = 'UNPAIRED' | 'PAIRING' | 'ACTIVE' | 'RELINK_REQUIRED' | 'SUSPENDED';

export type LinkErrorCode =
  | 'ALREADY_LINKED'
  | 'NOT_LINKED'
  | 'CLAIM_FAILED'
  | 'PLUGIN_NOT_RUNNING'
  | 'TIMEOUT'
  | 'INVALID_REQUEST'
  | 'INTERNAL'
  | 'SERVER_ID_MISMATCH';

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
export const IPC_PROTOCOL_VERSION = 1;

export type IpcRequestType = 'status' | 'claim' | 'unlink' | 'refresh-subscription';

export type IpcRequest = {
  v: number;
  type: IpcRequestType;
  registrationToken?: string;
}

/** Public link state. Never contains tokens. */
export type LinkStatus = {
  state: AuthState;
  serverId: string | null;
  apiBaseUrl: string;
  tokenExpiry: string | null;
  linkedAt: string | null;
}

export type IpcResponse =
  | { ok: true; status: LinkStatus }
  | { ok: false; error: { code: LinkErrorCode; message: string } };

export type AuthTokens = {
  accessToken: string;
  refreshToken: string;
}
