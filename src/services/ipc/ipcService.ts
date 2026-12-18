import fs from 'node:fs';
import net from 'node:net';
import type { Logging } from 'homebridge';
import { IPC_CONNECT_TIMEOUT_MS } from '../../settings.ts';
import { connectTo, IPC_SOCKET_MODE, ipcEndpoints, ownedSocket, readFrame, type IpcEndpoint } from '../../shared/ipc/socket.ts';
import type { IpcRequest, IpcResponse, LinkErrorCode } from '../../shared/ipc/protocol.ts';
import { IPC_PROTOCOL_VERSION, LinkError } from '../../shared/ipc/protocol.ts';
import type { LinkService } from '../link/index.ts';
import type { ReportWorker } from '../../sessionWorkers/report/reportWorker.ts';

/** A connected client must deliver its request within this time. */
const REQUEST_READ_TIMEOUT_MS = 5_000;

function listenOn(server: net.Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

/**
 * Platform side of the IPC channel: serves claim/unlink/status/refresh-subscription requests from the plugin UI
 * server over a local socket (named pipe on Windows). One request per connection. Never sends tokens.
 */
export class IpcService {
  private server: net.Server | null = null;
  private endpoint: IpcEndpoint | null = null;

  constructor(
    private readonly storagePath: string,
    private readonly linkService: LinkService,
    private readonly reportWorker: ReportWorker,
    /** Reported to the UI alongside the Link status. */
    private readonly apiBaseUrl: string,
    private readonly log: Logging,
  ) {}

  /** Never rejects: without a socket the plugin still works, only the settings UI reports it as not running. */
  async start(): Promise<void> {
    for (const endpoint of ipcEndpoints(this.storagePath)) {
      const server = net.createServer((socket) => this.serve(socket));
      try {
        if (!(await this.listen(server, endpoint))) {
          return;
        }
        server.on('error', (err) => this.log.debug(`IPC socket error: ${String(err)}`));
        server.unref();
        this.server = server;
        this.endpoint = endpoint;
        this.log.debug(`Serving the Homemanager settings UI on ${endpoint.path}`);
        return;
      } catch (err) {
        server.close();
        this.log.debug(`Cannot serve the IPC socket at ${endpoint.path}: ${String(err)}`);
      }
    }
    this.log.error('Could not open the IPC socket; linking from the plugin settings will not be possible.');
  }

  stop(): void {
    this.server?.close();
    if (this.endpoint && !this.endpoint.pipe) {
      fs.rmSync(this.endpoint.path, { force: true });
    }
    this.server = null;
    this.endpoint = null;
  }

  /** Resolves false if another live process already serves this storage path. */
  private async listen(server: net.Server, endpoint: IpcEndpoint): Promise<boolean> {
    try {
      await listenOn(server, endpoint.path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
        throw err;
      }
      if (await this.isServed(endpoint)) {
        this.log.error(`Another Homebridge process already serves Homemanager Link for this storage path (${endpoint.path}).`);
        return false;
      }
      if (endpoint.pipe || (endpoint.shared && !ownedSocket(endpoint.path))) {
        throw err;
      }
      // Left behind by a crashed process.
      fs.rmSync(endpoint.path, { force: true });
      await listenOn(server, endpoint.path);
    }
    if (!endpoint.pipe) {
      fs.chmodSync(endpoint.path, IPC_SOCKET_MODE);
    }
    return true;
  }

  private async isServed(endpoint: IpcEndpoint): Promise<boolean> {
    try {
      (await connectTo(endpoint.path, IPC_CONNECT_TIMEOUT_MS)).destroy();
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ECONNREFUSED' || code === 'ENOENT') {
        return false;
      }
      throw err;
    }
  }

  private serve(socket: net.Socket): void {
    socket.setTimeout(REQUEST_READ_TIMEOUT_MS, () => socket.destroy());
    readFrame(socket)
      .then(
        async (frame) => {
          socket.setTimeout(0);
          const response = await this.handle(frame);
          socket.end(`${JSON.stringify(response)}\n`);
        },
        () => socket.destroy(),
      ).catch(() => socket.destroy());
  }

  private async handle(frame: string): Promise<IpcResponse> {
    let request: Partial<IpcRequest> | null;
    try {
      request = JSON.parse(frame) as Partial<IpcRequest> | null;
    } catch {
      return { ok: false, error: { code: 'INVALID_REQUEST', message: 'Malformed IPC request' } };
    }
    if (request?.v !== IPC_PROTOCOL_VERSION) {
      return {
        ok: false,
        error: { code: 'INVALID_REQUEST', message: 'Plugin and settings UI versions differ. Restart Homebridge and reload this page.' },
      };
    }

    try {
      switch (request.type) {
      case 'claim':
        if (typeof request.registrationToken !== 'string' || request.registrationToken.trim() === '') {
          // noinspection ExceptionCaughtLocallyJS
          throw new LinkError('INVALID_REQUEST', 'Missing registration token');
        }
        await this.linkService.claim(request.registrationToken.trim());
        break;
      case 'unlink':
        await this.linkService.unlink();
        break;
      case 'refresh-subscription':
        await this.reportWorker.refreshSubscription();
        break;
      case 'status':
        break;
      default:
        // noinspection ExceptionCaughtLocallyJS
        throw new LinkError('INVALID_REQUEST', 'Unknown IPC request type');
      }

      return { ok: true, status: { ...this.linkService.status(), apiBaseUrl: this.apiBaseUrl } };
    } catch (err) {
      const error = err instanceof LinkError
        ? { code: err.code, message: err.message }
        : {
          code: 'INTERNAL' as LinkErrorCode,
          message: err instanceof Error
            ? err.message
            : String(err),
        };

      this.log.error(`IPC request (${String(request.type)}) failed: ${error.message}`);
      return { ok: false, error };
    }
  }
}
