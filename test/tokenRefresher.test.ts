import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { createHmCloudApiClient } from '../src/api/api.js';
import { CredentialStore } from '../src/auth/credentialStore.js';
import { AsyncMutex } from '../src/util/mutex.js';
import { TokenRefresher } from '../src/auth/tokenRefresher.js';
import { jsonResponse, makeAccessToken, makeLog, makeTempDir } from './helpers/index.js';

describe('TokenRefresher', () => {
  let dir: string;
  let store: CredentialStore;
  let refresher: TokenRefresher;
  const onRelinkRequired = vi.fn();

  beforeEach(() => {
    dir = makeTempDir();
    store = new CredentialStore(path.join(dir, 'credentials.json'));
    store.save({
      serverId: 'srv_1',
      refreshToken: 'ref_old',
      linkedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    refresher = new TokenRefresher(
      createHmCloudApiClient(axios.create({ baseURL: 'http://localhost:3003', adapter: 'fetch' })),
      store,
      new AsyncMutex(),
      makeLog(),
      { onRelinkRequired },
    );
    refresher.start(makeAccessToken());
  });

  afterEach(() => {
    refresher.stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
    onRelinkRequired.mockReset();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('rotates tokens and persists the new pair', async () => {
    const newAccess = makeAccessToken();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ accessToken: newAccess, refreshToken: 'ref_new' }),
    );

    await refresher.refreshNow();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await (fetchSpy.mock.calls[0][0] as Request).json()).toEqual({ refreshToken: 'ref_old' });
    expect(store.load()?.refreshToken).toBe('ref_new');
    expect(await refresher.getAccessToken()).toBe(newAccess);
    expect(store.load()?.linkedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('shares one in-flight rotation between concurrent callers', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ accessToken: makeAccessToken(), refreshToken: 'ref_new' }),
    );

    await Promise.all([refresher.refreshNow(), refresher.refreshNow(), refresher.refreshNow()]);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('marks relink required and drops tokens on 401', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({}, 401));

    await expect(refresher.refreshNow()).rejects.toThrow();

    const creds = store.load();
    expect(creds?.refreshToken).toBeUndefined();
    expect(creds?.relinkRequired).toBe(true);
    expect(creds?.serverId).toBe('srv_1');
    expect(onRelinkRequired).toHaveBeenCalledOnce();
  });

  it('keeps tokens and retries with backoff on transient failures', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('network down'))
      .mockRejectedValueOnce(new TypeError('network down'))
      .mockResolvedValueOnce(jsonResponse({ accessToken: makeAccessToken(), refreshToken: 'ref_new' }));

    await expect(refresher.refreshNow()).rejects.toThrow('network down');
    expect(store.load()?.refreshToken).toBe('ref_old');

    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(59_000);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(store.load()?.refreshToken).toBe('ref_new');
  });

  it('retries the save, not the rotation, when persisting new tokens fails', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ accessToken: makeAccessToken(), refreshToken: 'ref_new' }),
    );
    vi.spyOn(store, 'save').mockImplementationOnce(() => {
      throw new Error('ENOSPC');
    });

    await expect(refresher.refreshNow()).rejects.toThrow('ENOSPC');
    await refresher.refreshNow();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(store.load()?.refreshToken).toBe('ref_new');
  });

  it('serves the cached access token without a request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const token = makeAccessToken();
    refresher.start(token);

    expect(await refresher.getAccessToken()).toBe(token);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refreshes an expired access token once for concurrent callers', async () => {
    const newAccess = makeAccessToken();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ accessToken: newAccess, refreshToken: 'ref_new' }),
    );
    vi.useFakeTimers(); // keep the scheduled refresh from firing on its own
    refresher.start(makeAccessToken('srv_1', -1));

    expect(await Promise.all([refresher.getAccessToken(), refresher.getAccessToken()])).toEqual([newAccess, newAccess]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('rotates immediately when started without an access token', async () => {
    vi.useFakeTimers();
    const newAccess = makeAccessToken();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ accessToken: newAccess, refreshToken: 'ref_new' }),
    );
    refresher.start();

    await vi.advanceTimersByTimeAsync(0);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(refresher.getAccessTokenExpiry()).not.toBeNull();
    expect(store.load()?.refreshToken).toBe('ref_new');
  });

  it('getAccessToken throws after stop()', async () => {
    refresher.stop();
    await expect(refresher.getAccessToken()).rejects.toThrow('Not linked');
  });

  it('does nothing after stop()', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    refresher.stop();
    await refresher.refreshNow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
