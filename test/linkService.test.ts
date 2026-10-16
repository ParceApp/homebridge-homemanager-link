import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { createHmCloudApiClient } from '../src/api/api.js';
import { CredentialStore } from '../src/auth/credentialStore.js';
import { AsyncMutex } from '../src/util/mutex.js';
import { TokenRefresher } from '../src/auth/tokenRefresher.js';
import { LinkService } from '../src/link/linkService.js';
import { jsonResponse, makeAccessToken, makeLog, makeTempDir } from './helpers/index.js';

describe('LinkService', () => {
  let dir: string;
  let store: CredentialStore;
  let refresher: TokenRefresher;
  let service: LinkService;

  beforeEach(() => {
    dir = makeTempDir();
    store = new CredentialStore(path.join(dir, 'credentials.json'));
    const apiClient = createHmCloudApiClient(axios.create({ baseURL: 'http://localhost:3003', adapter: 'fetch' }));
    const mutex = new AsyncMutex();
    const log = makeLog();
    refresher = new TokenRefresher(apiClient, store, mutex, log);
    service = new LinkService(apiClient, store, refresher, mutex, log);
  });

  afterEach(() => {
    refresher.stop();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function mockClaim(accessToken = makeAccessToken('srv_from_token')) {
    return vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ tokens: { accessToken, refreshToken: 'ref_1' } }, 201),
    );
  }

  it('claims and takes the server id from the access token subject', async () => {
    const fetchSpy = mockClaim();

    await service.claim('reg_abc');

    const creds = store.load();
    expect(creds?.serverId).toBe('srv_from_token');
    expect(creds?.refreshToken).toBe('ref_1');
    const req = fetchSpy.mock.calls[0][0] as Request;
    expect(req.url).toBe('http://localhost:3003/v1/auth/server/claim');
    expect(req.headers.get('Authorization')).toBe('Bearer reg_abc');
  });

  it('rejects a claim while already linked', async () => {
    const fetchSpy = mockClaim();
    await service.claim('reg_abc');
    fetchSpy.mockClear();

    await expect(service.claim('reg_other')).rejects.toMatchObject({ code: 'ALREADY_LINKED' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('allows claiming again after relink is required', async () => {
    store.save({ serverId: 'srv_old', relinkRequired: true, linkedAt: 'x', updatedAt: 'y' });
    mockClaim();

    await service.claim('reg_abc');

    expect(store.load()?.relinkRequired).toBeUndefined();
    expect(store.load()?.serverId).toBe('srv_from_token');
  });

  it('persists nothing when the claim fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({ message: 'bad token' }, 400));

    await expect(service.claim('reg_bad')).rejects.toMatchObject({ code: 'CLAIM_FAILED' });
    expect(fs.existsSync(store.getFilePath())).toBe(false);
  });

  it('rejects tokens without a subject', async () => {
    mockClaim(makeAccessToken(''));

    await expect(service.claim('reg_abc')).rejects.toMatchObject({ code: 'CLAIM_FAILED' });
    expect(store.load()).toBeNull();
  });

  it('unlinks: revokes and clears, even when revoke fails', async () => {
    mockClaim();
    await service.claim('reg_abc');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('offline'));

    await service.unlink();

    expect((fetchSpy.mock.lastCall![0] as Request).url).toBe('http://localhost:3003/v1/auth/server/unlink');
    expect(store.load()).toBeNull();
  });

  it('unlink reports NOT_LINKED when there is nothing to unlink', async () => {
    await expect(service.unlink()).rejects.toMatchObject({ code: 'NOT_LINKED' });
  });

  it('unlink removes an unreadable credentials file', async () => {
    fs.writeFileSync(store.getFilePath(), 'garbage');
    await service.unlink();
    expect(fs.existsSync(store.getFilePath())).toBe(false);
  });
});
