import fs from 'node:fs';
import path from 'node:path';
import type { Logging } from 'homebridge';
import { POLL_INTERVAL_MS, REQUEST_TTL_MS } from '../settings.js';
import { ensureDir, readJson, removeFile } from '../shared/fileStore.js';
import type { LinkRequest, LinkResult } from '../shared/protocol.js';
import { LinkError } from '../shared/protocol.js';
import type { LinkService } from './linkService.js';

/**
 * Platform side of the UI relay: picks up request files written by the UI server,
 * executes them one at a time and reports the result via the status publisher.
 */
export class RequestInbox {
  private watcher: fs.FSWatcher | null = null;
  private poller: NodeJS.Timeout | null = null;
  private draining: Promise<void> | null = null;
  private drainAgain = false;

  constructor(
    private readonly dir: string,
    private readonly linkService: LinkService,
    private readonly onResult: (result: LinkResult) => void,
    private readonly log: Logging,
  ) {}

  start(): void {
    ensureDir(this.dir);
    try {
      this.watcher = fs.watch(this.dir, () => this.trigger());
      this.watcher.on('error', (err) => this.log.debug(`Request watcher error: ${String(err)}`));
    } catch (err) {
      this.log.debug(`fs.watch unavailable, relying on polling: ${String(err)}`);
    }
    this.poller = setInterval(() => this.trigger(), POLL_INTERVAL_MS);
    this.poller.unref();
    this.trigger();
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.poller) {
      clearInterval(this.poller);
      this.poller = null;
    }
  }

  /** Resolves once all currently pending requests have been processed. */
  trigger(): Promise<void> {
    if (this.draining) {
      this.drainAgain = true;
      return this.draining;
    }
    this.draining = this.drain().finally(() => {
      this.draining = null;
      // A trigger that arrived after drain() finished its last pass would otherwise wait for the next poll.
      if (this.drainAgain) {
        this.trigger();
      }
    });
    return this.draining;
  }

  private async drain(): Promise<void> {
    do {
      this.drainAgain = false;
      for (const file of this.pendingFiles()) {
        await this.process(file);
      }
    } while (this.drainAgain);
  }

  private pendingFiles(): string[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir).filter((name) => name.endsWith('.json'));
    } catch {
      return [];
    }
    return names
      .map((name) => {
        const file = path.join(this.dir, name);
        try {
          return { file, mtime: fs.statSync(file).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((entry): entry is { file: string; mtime: number } => entry !== null)
      .sort((a, b) => a.mtime - b.mtime)
      .map((entry) => entry.file);
  }

  private async process(file: string): Promise<void> {
    const read = readJson<LinkRequest>(file);
    // Remove first: the registration token must not stay on disk, and a crash must not replay the request.
    removeFile(file);
    if (read.kind !== 'ok') {
      return;
    }

    const request = read.data;
    if (typeof request?.id !== 'string' || (request.type !== 'claim' && request.type !== 'unlink')) {
      this.log.warn(`Ignoring malformed link request ${path.basename(file)}`);
      return;
    }

    const age = Date.now() - Date.parse(request.createdAt);
    if (!(age <= REQUEST_TTL_MS)) {
      this.log.warn(`Ignoring expired link request ${request.id}`);
      return;
    }

    try {
      if (request.type === 'claim') {
        if (typeof request.registrationToken !== 'string' || request.registrationToken.trim() === '') {
          throw new LinkError('INVALID_REQUEST', 'Missing registration token');
        }
        await this.linkService.claim(request.registrationToken.trim());
      } else {
        await this.linkService.unlink();
      }
      this.onResult({ requestId: request.id, ok: true });
    } catch (err) {
      const error = err instanceof LinkError
        ? { code: err.code, message: err.message }
        : { code: 'INTERNAL' as const, message: err instanceof Error ? err.message : String(err) };
      this.log.error(`Link request (${request.type}) failed: ${error.message}`);
      this.onResult({ requestId: request.id, ok: false, error });
    }
  }
}
