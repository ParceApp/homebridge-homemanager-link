import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { STATUS_STALE_MS, UI_RESPONSE_TIMEOUT_MS } from '../settings.js';
import { readJson, writeJsonAtomic } from '../shared/fileStore.js';
import { resolvePaths, type StoragePaths } from '../shared/paths.js';
import type { LinkRequest, LinkRequestType, LinkResult, PluginStatus } from '../shared/protocol.js';
import { LinkError } from '../shared/protocol.js';

export type UiStatus = Omit<PluginStatus, 'pid' | 'heartbeatAt' | 'recentResults'> & { pluginRunning: boolean };

export interface LinkClientOptions {
  responseTimeoutMs?: number;
  pollIntervalMs?: number;
}

function isAlive(status: PluginStatus): boolean {
  if (Date.now() - Date.parse(status.heartbeatAt) > STATUS_STALE_MS) {
    return false;
  }
  try {
    process.kill(status.pid, 0);
    return true;
  } catch (err) {
    // EPERM: process exists but belongs to another user
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * UI server side of the relay. Never touches credentials or the cloud API; it only
 * writes request files and reads status.json written by the platform.
 */
export class LinkClient {
  private readonly paths: StoragePaths;
  private readonly responseTimeoutMs: number;
  private readonly pollIntervalMs: number;

  constructor(storagePath: string, options: LinkClientOptions = {}) {
    this.paths = resolvePaths(storagePath);
    this.responseTimeoutMs = options.responseTimeoutMs ?? UI_RESPONSE_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
  }

  getStatus(): UiStatus {
    const status = this.readStatus();
    if (!status) {
      return { state: 'UNPAIRED', serverId: null, apiBaseUrl: '', tokenExpiry: null, linkedAt: null, pluginRunning: false };
    }
    return {
      state: status.state,
      serverId: status.serverId,
      apiBaseUrl: status.apiBaseUrl,
      tokenExpiry: status.tokenExpiry,
      linkedAt: status.linkedAt,
      pluginRunning: isAlive(status),
    };
  }

  /**
   * Hands a claim/unlink request to the platform and waits for its result.
   * @throws LinkError
   */
  async submit(type: LinkRequestType, registrationToken?: string): Promise<UiStatus> {
    const current = this.readStatus();
    if (!current || !isAlive(current)) {
      throw new LinkError('PLUGIN_NOT_RUNNING', 'The Homemanager plugin is not running. Start or restart Homebridge and try again.');
    }

    const request: LinkRequest = { id: randomUUID(), type, createdAt: new Date().toISOString() };
    if (registrationToken !== undefined) {
      request.registrationToken = registrationToken;
    }
    const requestFile = path.join(this.paths.requests, `${request.id}.json`);
    writeJsonAtomic(requestFile, request);

    try {
      const result = await this.waitForResult(request.id);
      if (!result.ok) {
        throw new LinkError(result.error?.code ?? 'INTERNAL', result.error?.message ?? 'Request failed');
      }
      return this.getStatus();
    } finally {
      // If the platform never picked it up, do not leave the registration token on disk.
      fs.rmSync(requestFile, { force: true });
    }
  }

  private readStatus(): PluginStatus | null {
    const result = readJson<PluginStatus>(this.paths.status);
    return result.kind === 'ok' ? result.data : null;
  }

  /**
   * Polls status.json for the request's result. Polling (rather than fs.watch) keeps this
   * short-lived wait simple and immune to dropped or coalesced file system events.
   */
  private waitForResult(requestId: string): Promise<LinkResult> {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + this.responseTimeoutMs;
      const check = () => {
        const result = this.readStatus()?.recentResults?.find((r) => r.requestId === requestId);
        if (result) {
          resolve(result);
        } else if (Date.now() >= deadline) {
          reject(new LinkError('TIMEOUT', 'The Homemanager plugin did not respond in time.'));
        } else {
          setTimeout(check, this.pollIntervalMs);
        }
      };
      check();
    });
  }

}
