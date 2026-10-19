import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HomemanagerCore } from '../src/core.js';
import { MetricsWorker } from '../src/sessionWorkers/metrics/metricsWorker.js';
import { makeAccessToken, makeLog, makeTempDir } from './helpers/index.js';

describe('HomemanagerCore session workers', () => {
  let dir: string;
  let core: HomemanagerCore;

  beforeEach(() => {
    dir = makeTempDir();
    core = new HomemanagerCore({ storagePath: dir, apiBaseUrl: 'http://localhost:3003', log: makeLog(), api: {} });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('starts session workers once on link and stops them on unlink', async () => {
    const start = vi.spyOn(MetricsWorker.prototype, 'start').mockResolvedValue();
    const stop = vi.spyOn(MetricsWorker.prototype, 'stop').mockResolvedValue();
    // eslint-disable-next-line dot-notation -- bracket access is how TS allows reaching a private member
    const api = core['_apiService'];
    const tokens = { accessToken: makeAccessToken(), refreshToken: 'ref_1' };
    vi.spyOn(api, 'claimServer').mockResolvedValue({ tokens } as never);
    vi.spyOn(api, 'unlinkServer').mockResolvedValue({} as never);

    core._linkService.start();
    await core._linkService.claim('reg_abc');
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));

    await core._linkService.unlink();
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    expect(start).toHaveBeenCalledTimes(1);
  });
});
