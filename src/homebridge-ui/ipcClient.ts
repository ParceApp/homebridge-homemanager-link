import type net from 'node:net';
import { IPC_CONNECT_TIMEOUT_MS, UI_RESPONSE_TIMEOUT_MS, UI_STATUS_POLL_MS } from '../settings.ts';
import { connectTo, ipcEndpoints, ownedSocket, readFrame } from '../shared/ipc/socket.ts';
import type { AuthState, IpcRequest, IpcResponse, LinkStatus } from '../shared/ipc/protocol.ts';
import { IPC_PROTOCOL_VERSION, LinkError } from '../shared/ipc/protocol.ts';

/** NOT_RUNNING exists only on the UI side: the platform can never report it about itself. */
export type UiState = AuthState | 'NOT_RUNNING';

export type UiStatus = Omit<LinkStatus, 'state'> & {
  state: UiState;
  /** Why the status could not be read, if it failed for another reason than the platform not running. */
  error?: string;
};

export type IpcClientOptions = {
  responseTimeoutMs?: number;
}

const NOT_RUNNING: UiStatus = {
  state: 'NOT_RUNNING', serverId: null, apiBaseUrl: '', tokenExpiry: null, linkedAt: null,
};

/**
 * UI server side of the IPC channel. Never touches credentials or the cloud API; it only relays requests
 * to the platform over the IPC socket.
 */
export class IpcClient {
  private readonly storagePath: string;
  private readonly responseTimeoutMs: number;

  constructor(storagePath: string, options: IpcClientOptions = {}) {
    this.storagePath = storagePath;
    this.responseTimeoutMs = options.responseTimeoutMs ?? UI_RESPONSE_TIMEOUT_MS;
  }

  async getStatus(): Promise<UiStatus> {
    try {
      return await this.send({ type: 'status' });
    } catch (err) {
      if (err instanceof LinkError && err.code === 'PLUGIN_NOT_RUNNING') {
        return NOT_RUNNING;
      }
      throw err;
    }
  }

  /**
   * Calls onChange with the current status, then with every status that differs from the last one.
   * Polls without overlapping itself; a failed read is reported as NOT_RUNNING with its error.
   */
  watchStatus(onChange: (status: UiStatus) => void, intervalMs: number = UI_STATUS_POLL_MS): NodeJS.Timeout {
    let last = '';
    let running = false;
    const poll = async () => {
      if (running) {
        return;
      }
      running = true;
      
      const status = await this.getStatus().catch((err: unknown): UiStatus =>
        ({ ...NOT_RUNNING, error: err instanceof Error ? err.message : String(err) }));
      running = false;

      const serialized = JSON.stringify(status);
      if (serialized !== last) {
        last = serialized;
        onChange(status);
      }
    };

    void poll();
    return setInterval(() => void poll(), intervalMs);
  }

  /**
   * Hands a claim/unlink/refresh-subscription request to the platform and returns the resulting status.
   * @throws LinkError
   */
  submit(type: 'claim' | 'unlink' | 'refresh-subscription', registrationToken?: string): Promise<UiStatus> {
    return this.send(registrationToken === undefined ? { type } : { type, registrationToken });
  }

  private async send(request: Omit<IpcRequest, 'v'>): Promise<UiStatus> {
    const socket = await this.connect();
    try {
      socket.setTimeout(this.responseTimeoutMs, () =>
        socket.destroy(new LinkError('TIMEOUT', 'The Homemanager plugin did not respond in time.')));
      const reply = readFrame(socket);
      socket.write(`${JSON.stringify({ v: IPC_PROTOCOL_VERSION, ...request })}\n`);

      let response: IpcResponse;
      try {
        response = JSON.parse(await reply) as IpcResponse;
      } catch (err) {
        if (err instanceof LinkError) {
          throw err;
        }
        throw new LinkError('INTERNAL', 'The Homemanager plugin sent an invalid response.');
      }
      if (!response?.ok) {
        throw new LinkError(response?.error?.code ?? 'INTERNAL', response?.error?.message ?? 'Request failed');
      }
      return response.status;
    } finally {
      socket.destroy();
    }
  }

  private async connect(): Promise<net.Socket> {
    for (const endpoint of ipcEndpoints(this.storagePath)) {
      if (endpoint.shared && !ownedSocket(endpoint.path)) {
        continue;
      }
      try {
        return await connectTo(endpoint.path, IPC_CONNECT_TIMEOUT_MS);
      } catch {
        // Try the next candidate.
      }
    }
    throw new LinkError('PLUGIN_NOT_RUNNING', 'The Homemanager plugin is not running. Start or restart Homebridge and try again.');
  }
}
