import type net from 'node:net';
import { LINK_CONNECT_TIMEOUT_MS, UI_RESPONSE_TIMEOUT_MS } from '../settings.js';
import { connectTo, linkEndpoints, ownedSocket, readFrame } from '../shared/ipc.js';
import type { LinkRequest, LinkResponse, LinkStatus } from '../shared/protocol.js';
import { LINK_PROTOCOL_VERSION, LinkError } from '../shared/protocol.js';

export type UiStatus = LinkStatus & { pluginRunning: boolean };

export interface LinkClientOptions {
  responseTimeoutMs?: number;
}

const NOT_RUNNING: UiStatus = {
  state: 'UNPAIRED', serverId: null, apiBaseUrl: '', tokenExpiry: null, linkedAt: null, pluginRunning: false,
};

/**
 * UI server side of the link. Never touches credentials or the cloud API; it only relays requests
 * to the platform over the link socket.
 */
export class LinkClient {
  private readonly storagePath: string;
  private readonly responseTimeoutMs: number;

  constructor(storagePath: string, options: LinkClientOptions = {}) {
    this.storagePath = storagePath;
    this.responseTimeoutMs = options.responseTimeoutMs ?? UI_RESPONSE_TIMEOUT_MS;
  }

  /** @throws LinkError, except PLUGIN_NOT_RUNNING which is reported as pluginRunning: false */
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
   * Hands a claim/unlink request to the platform and returns the resulting status.
   * @throws LinkError
   */
  submit(type: 'claim' | 'unlink', registrationToken?: string): Promise<UiStatus> {
    return this.send(registrationToken === undefined ? { type } : { type, registrationToken });
  }

  private async send(request: Omit<LinkRequest, 'v'>): Promise<UiStatus> {
    const socket = await this.connect();
    try {
      socket.setTimeout(this.responseTimeoutMs, () =>
        socket.destroy(new LinkError('TIMEOUT', 'The Homemanager plugin did not respond in time.')));
      const reply = readFrame(socket);
      socket.write(`${JSON.stringify({ v: LINK_PROTOCOL_VERSION, ...request })}\n`);

      let response: LinkResponse;
      try {
        response = JSON.parse(await reply) as LinkResponse;
      } catch (err) {
        if (err instanceof LinkError) {
          throw err;
        }
        throw new LinkError('INTERNAL', 'The Homemanager plugin sent an invalid response.');
      }
      if (!response?.ok) {
        throw new LinkError(response?.error?.code ?? 'INTERNAL', response?.error?.message ?? 'Request failed');
      }
      return { ...response.status, pluginRunning: true };
    } finally {
      socket.destroy();
    }
  }

  private async connect(): Promise<net.Socket> {
    for (const endpoint of linkEndpoints(this.storagePath)) {
      if (endpoint.shared && !ownedSocket(endpoint.path)) {
        continue;
      }
      try {
        return await connectTo(endpoint.path, LINK_CONNECT_TIMEOUT_MS);
      } catch {
        // Try the next candidate.
      }
    }
    throw new LinkError('PLUGIN_NOT_RUNNING', 'The Homemanager plugin is not running. Start or restart Homebridge and try again.');
  }
}
