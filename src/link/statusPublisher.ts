import type { Logging } from 'homebridge';
import { STATUS_HEARTBEAT_MS } from '../settings.js';
import { readJson, writeJsonAtomic } from '../shared/fileStore.js';
import type { LinkResult, PluginStatus } from '../shared/protocol.js';

const MAX_RECENT_RESULTS = 10;

function withoutHeartbeat(status: PluginStatus): Omit<PluginStatus, 'heartbeatAt'> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { heartbeatAt, ...rest } = status;
  return rest;
}

/**
 * Writes status.json, the only thing the UI server can see of the platform's state.
 * Never contains tokens.
 */
export class StatusPublisher {
  private heartbeat: NodeJS.Timeout | null = null;
  private recentResults: LinkResult[] = [];

  constructor(
    private readonly filePath: string,
    private readonly snapshot: () => Omit<PluginStatus, 'pid' | 'heartbeatAt' | 'recentResults'>,
    private readonly log: Logging,
  ) {}

  start(): void {
    this.publish();
    this.heartbeat = setInterval(() => this.publish({ heartbeat: true }), STATUS_HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  stop(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }

  setResult(result: LinkResult): void {
    this.recentResults = [...this.recentResults, result].slice(-MAX_RECENT_RESULTS);
    this.publish();
  }

  /**
   * Writes status.json if its content changed. heartbeatAt is ignored for that comparison;
   * heartbeat ticks always write, since the UI server uses heartbeatAt to detect a running plugin.
   */
  publish(options: { heartbeat?: boolean } = {}): void {
    const status: PluginStatus = {
      ...this.snapshot(),
      pid: process.pid,
      heartbeatAt: new Date().toISOString(),
      recentResults: this.recentResults,
    };
    if (!options.heartbeat && this.isUnchanged(status)) {
      return;
    }
    try {
      writeJsonAtomic(this.filePath, status);
    } catch (err) {
      this.log.warn(`Could not write status file: ${String(err)}`);
    }
  }

  private isUnchanged(status: PluginStatus): boolean {
    const current = readJson<PluginStatus>(this.filePath);
    if (current.kind !== 'ok') {
      return false;
    }
    return JSON.stringify(withoutHeartbeat(current.data)) === JSON.stringify(withoutHeartbeat(status));
  }
}
