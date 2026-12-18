import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';
import { LinkError } from '../shared/ipc/protocol.ts';
import { IpcClient } from './ipcClient.ts';

/**
 * Plugin UI server. This process lives only as long as the Config UI X websocket session. It holds no
 * credentials: every action is relayed to the platform, whose status it polls only while the session is open
 * and pushes as a 'status' event on change.
 */
class HomemanagerPluginUiServer extends HomebridgePluginUiServer {
  private readonly ipcClient: IpcClient;

  constructor() {
    super();

    const storagePath = this.homebridgeStoragePath;
    if (!storagePath) {
      throw new Error('HOMEBRIDGE_STORAGE_PATH is not set; cannot locate the Homemanager plugin state.');
    }
    this.ipcClient = new IpcClient(storagePath);

    this.onRequest('/status', () => this.relay(() => this.ipcClient.getStatus()));

    this.onRequest('/claim', async (payload: { registrationToken?: unknown }) => {
      const token = payload?.registrationToken;
      if (typeof token !== 'string' || token.trim() === '') {
        throw new RequestError('Missing registrationToken', { code: 'INVALID_REQUEST' });
      }
      return this.relay(() => this.ipcClient.submit('claim', token.trim()));
    });

    this.onRequest('/unlink', () => this.relay(() => this.ipcClient.submit('unlink')));

    // Only triggers the check; a renewed subscription arrives as a 'status' event.
    this.onRequest('/refresh-subscription', () => this.relay(() => this.ipcClient.submit('refresh-subscription')));

    this.ready();
    this.ipcClient.watchStatus((status) => this.pushEvent('status', status));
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
