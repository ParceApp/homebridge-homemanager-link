import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StatusPublisher } from '../src/link/statusPublisher.js';
import type { AuthState, PluginStatus } from '../src/shared/protocol.js';
import { makeLog, makeTempDir } from './helpers/index.js';

describe('StatusPublisher', () => {
  let dir: string;
  let file: string;
  let state: AuthState;
  let publisher: StatusPublisher;

  const read = () => JSON.parse(fs.readFileSync(file, 'utf8')) as PluginStatus;

  beforeEach(() => {
    vi.useFakeTimers();
    dir = makeTempDir();
    file = path.join(dir, 'status.json');
    state = 'UNPAIRED';
    publisher = new StatusPublisher(file, () => ({
      state, serverId: null, apiBaseUrl: 'http://localhost:3003/v1', tokenExpiry: null, linkedAt: null,
    }), makeLog());
    publisher.start();
  });

  afterEach(() => {
    publisher.stop();
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('skips the write when nothing but the heartbeat would change', () => {
    const first = read().heartbeatAt;
    vi.advanceTimersByTime(1_000);

    publisher.publish();

    expect(read().heartbeatAt).toBe(first);
  });

  it('writes when the content changed', () => {
    const first = read().heartbeatAt;
    vi.advanceTimersByTime(1_000);
    state = 'ACTIVE';

    publisher.publish();

    expect(read().state).toBe('ACTIVE');
    expect(read().heartbeatAt).not.toBe(first);
  });

  it('writes when a new request result arrives', () => {
    publisher.setResult({ requestId: 'r1', ok: true });
    expect(read().recentResults).toEqual([{ requestId: 'r1', ok: true }]);
  });

  it('always refreshes the heartbeat on the heartbeat interval', () => {
    const first = read().heartbeatAt;

    vi.advanceTimersByTime(30_000);

    expect(Date.parse(read().heartbeatAt)).toBe(Date.parse(first) + 30_000);
  });

  it('rewrites the file if it was removed or corrupted externally', () => {
    fs.rmSync(file);
    publisher.publish();
    expect(read().state).toBe('UNPAIRED');

    fs.writeFileSync(file, 'garbage');
    publisher.publish();
    expect(read().state).toBe('UNPAIRED');
  });
});
