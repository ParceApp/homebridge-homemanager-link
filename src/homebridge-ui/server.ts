import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';
import { LinkError } from '../shared/protocol.js';
import { LinkClient } from './linkClient.js';

/**
 * Plugin UI server. This process lives only as long as the Config UI X websocket session,
 * so it holds no credentials and runs no timers: every action is relayed to the platform.
 */
class HomemanagerPluginUiServer extends HomebridgePluginUiServer {
  private readonly linkClient: LinkClient;

  constructor() {
    super();

    const storagePath = this.homebridgeStoragePath;
    if (!storagePath) {
      throw new Error('HOMEBRIDGE_STORAGE_PATH is not set; cannot locate the Homemanager plugin state.');
    }
    this.linkClient = new LinkClient(storagePath);

    this.onRequest('/status', () => this.relay(() => this.linkClient.getStatus()));

    this.onRequest('/claim', async (payload: { registrationToken?: unknown }) => {
      const token = payload?.registrationToken;
      if (typeof token !== 'string' || token.trim() === '') {
        throw new RequestError('Missing registrationToken', { code: 'INVALID_REQUEST' });
      }
      return this.relay(() => this.linkClient.submit('claim', token.trim()));
    });

    this.onRequest('/unlink', () => this.relay(() => this.linkClient.submit('unlink')));

    this.ready();
  }

  private async relay<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof LinkError) {
        throw new RequestError(err.message, { code: err.code });
      }
      throw new RequestError('Unexpected error while contacting the Homemanager plugin', { code: 'INTERNAL' });
    }
  }
}

(() => new HomemanagerPluginUiServer())();
