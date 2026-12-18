import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import type { Logging } from 'homebridge';
import { LinkService } from '../src/services/link/linkService.ts';
import { resolvePaths } from '../src/shared/paths.ts';
import { jsonResponse, makeAccessToken, makeLog, makeTempDir } from './helpers/index.ts';
import { ApiService } from '../src/services/api/apiService.ts';
import type { PlatformUi } from '../src/platformUi/platformUi.ts';

describe('LinkService', () => {
  let dir: string;
  let credentialsPath: string;
  let link: LinkService;
  let api: ApiService;
  let log: Logging;
  const onLinkedChange = vi.fn();
  /** Registration token for the configured server. */
  const REG = makeAccessToken('srv_1');
  let platformServerId: string | undefined;
  const platformUi = { getHomemanagerServerId: () => platformServerId, reloadConfig: () => {} } as PlatformUi;

  const readCreds = () => fs.existsSync(credentialsPath) ? JSON.parse(fs.readFileSync(credentialsPath, 'utf8')) : null;

  function writeCreds(creds: unknown) {
    fs.mkdirSync(resolvePaths(dir).dir, { recursive: true });
    fs.writeFileSync(credentialsPath, typeof creds === 'string' ? creds : JSON.stringify(creds));
  }

  function writeLinked() {
    writeCreds({ serverId: 'srv_1', refreshToken: 'ref_old', linkedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
  }

  function mockClaim(accessToken = makeAccessToken('srv_1')) {
    return vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ tokens: { accessToken, refreshToken: 'ref_1' } }, 201),
    );
  }

  function mockRotation(accessToken = makeAccessToken()) {
    return vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ accessToken, refreshToken: 'ref_new' }));
  }

  beforeEach(() => {
    dir = makeTempDir();
    credentialsPath = resolvePaths(dir).credentials;
    platformServerId = 'srv_1';
    api = new ApiService({ axiosInstance: axios.create({ baseURL: 'http://localhost:3003', adapter: 'fetch' }) });
    log = makeLog();
    link = new LinkService(api, dir, log, platformUi, { onLinkedChange });
  });

  afterEach(() => {
    link.stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
    onLinkedChange.mockReset();
    // A failed save test may leave the storage dir read-only.
    if (fs.existsSync(resolvePaths(dir).dir)) {
      fs.chmodSync(resolvePaths(dir).dir, 0o700);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('Claim', () => {
    beforeEach(() => link.start());

    it('claims and takes the server id from the access token subject', async () => {
      const fetchSpy = mockClaim();

      await link.claim(REG);

      expect(readCreds()).toMatchObject({ serverId: 'srv_1', refreshToken: 'ref_1' });
      expect(link.status()).toMatchObject({ state: 'ACTIVE', serverId: 'srv_1' });
      expect(link.status().tokenExpiry).not.toBeNull();
      expect(onLinkedChange).toHaveBeenLastCalledWith(true);
      const req = fetchSpy.mock.calls[0][0] as Request;
      expect(req.url).toBe('http://localhost:3003/v1/auth/server/claim');
      expect(req.headers.get('Authorization')).toBe(`Bearer ${REG}`);
    });

    it('rejects a claim while already linked', async () => {
      const fetchSpy = mockClaim();
      await link.claim(REG);
      fetchSpy.mockClear();

      await expect(link.claim(REG)).rejects.toMatchObject({ code: 'ALREADY_LINKED' });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('persists nothing when the claim fails', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({ message: 'bad token' }, 400));

      await expect(link.claim(REG)).rejects.toMatchObject({ code: 'CLAIM_FAILED' });
      expect(fs.existsSync(credentialsPath)).toBe(false);
      expect(link.status().state).toBe('UNPAIRED');
    });

    it('rejects tokens without a subject', async () => {
      mockClaim(makeAccessToken(''));

      await expect(link.claim(REG)).rejects.toMatchObject({ code: 'CLAIM_FAILED' });
      expect(readCreds()).toBeNull();
    });

    it('reports PAIRING while the claim is in flight', async () => {
      let respond!: (res: Response) => void;
      vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(new Promise((resolve) => (respond = resolve)));

      const claim = link.claim(REG);
      await vi.waitFor(() => expect(link.status().state).toBe('PAIRING'));
      respond(jsonResponse({ tokens: { accessToken: makeAccessToken(), refreshToken: 'ref_1' } }, 201));
      await claim;

      expect(link.status().state).toBe('ACTIVE');
    });
  });

  describe('Server ID verification', () => {
    beforeEach(() => link.start());

    async function expectRejectedClaim(registrationToken: string, code: string) {
      await expect(link.claim(registrationToken)).rejects.toMatchObject({ code });
      expect(readCreds()).toBeNull();
      expect(link.status().state).toBe('UNPAIRED');
      expect(onLinkedChange).not.toHaveBeenCalledWith(true);
    }

    it('rejects a claim without a platform UI, before calling the cloud', async () => {
      link.stop();
      link = new LinkService(api, dir, makeLog(), undefined, { onLinkedChange });
      link.start();
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      await expectRejectedClaim(REG, 'SERVER_ID_MISMATCH');
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('rejects a claim while the platform has no server id, before calling the cloud', async () => {
      platformServerId = undefined;
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      await expectRejectedClaim(REG, 'SERVER_ID_MISMATCH');
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('rejects a registration token without a subject, before calling the cloud', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      await expectRejectedClaim('reg_abc', 'CLAIM_FAILED');
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('rejects a registration token for another server, before calling the cloud', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      await expectRejectedClaim(makeAccessToken('srv_other'), 'SERVER_ID_MISMATCH');
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('persists nothing when the cloud answers with tokens for another server', async () => {
      const fetchSpy = mockClaim(makeAccessToken('srv_other'));

      await expectRejectedClaim(REG, 'SERVER_ID_MISMATCH');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('Relink required', () => {
    it('lets a claim replace it', async () => {
      writeCreds({ serverId: 'srv_old', relinkRequired: true, linkedAt: 'x', updatedAt: 'y' });
      link.start();
      expect(link.status()).toMatchObject({ state: 'RELINK_REQUIRED', serverId: 'srv_old' });
      mockClaim();

      await link.claim(REG);

      expect(readCreds().relinkRequired).toBeUndefined();
      expect(readCreds().serverId).toBe('srv_1');
    });

    it('reports an unreadable credentials file as RELINK_REQUIRED and not linked', () => {
      writeCreds('garbage');
      link.start();

      expect(link.status().state).toBe('RELINK_REQUIRED');
      expect(onLinkedChange).toHaveBeenCalledWith(false);
    });
  });

  describe('Suspended', () => {
    beforeEach(() => vi.useFakeTimers());

    it('reports SUSPENDED for a linked server until the flag is cleared', () => {
      writeLinked();
      link.start();

      link.setSuspended(true);
      expect(link.status()).toMatchObject({ state: 'SUSPENDED', serverId: 'srv_1' });

      link.setSuspended(false);
      expect(link.status().state).toBe('ACTIVE');
    });

    it('is overridden by RELINK_REQUIRED and UNPAIRED', () => {
      link.setSuspended(true);
      link.start();
      expect(link.status().state).toBe('UNPAIRED');

      writeCreds({ serverId: 'srv_old', relinkRequired: true, linkedAt: 'x', updatedAt: 'y' });
      link.start();
      expect(link.status().state).toBe('RELINK_REQUIRED');
    });
  });

  describe('Unlink', () => {
    it('revokes and clears, even when revoke fails', async () => {
      link.start();
      mockClaim();
      await link.claim(REG);
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('offline'));

      await link.unlink();

      expect((fetchSpy.mock.lastCall![0] as Request).url).toBe('http://localhost:3003/v1/auth/server/unlink');
      expect(readCreds()).toBeNull();
      expect(link.status()).toMatchObject({ state: 'UNPAIRED', serverId: null, tokenExpiry: null });
      expect(onLinkedChange).toHaveBeenLastCalledWith(false);
    });

    it('reports NOT_LINKED when there is nothing to unlink', async () => {
      link.start();
      await expect(link.unlink()).rejects.toMatchObject({ code: 'NOT_LINKED' });
    });

    it('removes an unreadable credentials file without calling the cloud', async () => {
      writeCreds('garbage');
      link.start();
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      await link.unlink();

      expect(fs.existsSync(credentialsPath)).toBe(false);
      expect(link.status().state).toBe('UNPAIRED');
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('Rotation', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      writeLinked();
    });

    it('reports ACTIVE before the first Rotation after a restart', () => {
      link.start();

      expect(link.status()).toMatchObject({ state: 'ACTIVE', serverId: 'srv_1', tokenExpiry: null });
      expect(onLinkedChange).toHaveBeenCalledWith(true);
    });

    it('rotates on start and persists the new pair', async () => {
      const newAccess = makeAccessToken();
      const fetchSpy = mockRotation(newAccess);
      link.start();

      await vi.advanceTimersByTimeAsync(0);

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(await (fetchSpy.mock.calls[0][0] as Request).json()).toEqual({ refreshToken: 'ref_old' });
      expect(readCreds()).toMatchObject({ refreshToken: 'ref_new', linkedAt: '2026-01-01T00:00:00.000Z' });
      expect(await link.getAccessToken()).toBe(newAccess);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('shares one Rotation between concurrent callers', async () => {
      const newAccess = makeAccessToken();
      const fetchSpy = mockRotation(newAccess);
      link.start();

      expect(await Promise.all([link.getAccessToken(), link.getAccessToken(), link.getAccessToken()]))
        .toEqual([newAccess, newAccess, newAccess]);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('marks relink required and drops tokens on 401', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({}, 401));
      link.start();

      await expect(link.getAccessToken()).rejects.toThrow();

      expect(readCreds()).toEqual(expect.objectContaining({ serverId: 'srv_1', relinkRequired: true }));
      expect(readCreds().refreshToken).toBeUndefined();
      expect(link.status().state).toBe('RELINK_REQUIRED');
      expect(onLinkedChange).toHaveBeenLastCalledWith(false);
      await expect(link.getAccessToken()).rejects.toThrow('Not linked');
    });

    it('clears only local credentials when the rotated token belongs to another server', async () => {
      const fetchSpy = mockRotation(makeAccessToken('srv_other'));
      link.start();

      await vi.advanceTimersByTimeAsync(0);

      expect(fetchSpy).toHaveBeenCalledTimes(1); // the refresh only, no cloud unlink
      expect(readCreds()).toBeNull();
      expect(link.status().state).toBe('UNPAIRED');
      expect(onLinkedChange).toHaveBeenLastCalledWith(false);
      // Deadlock regression: the lock must be free again.
      await expect(link.unlink()).rejects.toMatchObject({ code: 'NOT_LINKED' });
    });

    it('clears only local credentials when the platform no longer has a server id', async () => {
      platformServerId = undefined;
      const fetchSpy = mockRotation();
      link.start();

      await vi.advanceTimersByTimeAsync(0);

      expect(fetchSpy).toHaveBeenCalledTimes(1); // the refresh only, no cloud unlink
      expect(readCreds()).toBeNull();
      expect(link.status().state).toBe('UNPAIRED');
      await expect(link.unlink()).rejects.toMatchObject({ code: 'NOT_LINKED' });
    });

    it('rotates once when the cloud rejects the current access token', async () => {
      const first = makeAccessToken('srv_1', 900);
      const second = makeAccessToken('srv_1', 901);
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(jsonResponse({ accessToken: first, refreshToken: 'ref_new' }))
        .mockResolvedValueOnce(jsonResponse({ accessToken: second, refreshToken: 'ref_newer' }));
      link.start();
      await vi.advanceTimersByTimeAsync(0);

      expect(await link.rotateRejectedToken('already_replaced')).toBe(first);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Concurrent 401s for the same token share one Rotation.
      expect(await Promise.all([link.rotateRejectedToken(first), link.rotateRejectedToken(first)])).toEqual([second, second]);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(readCreds().refreshToken).toBe('ref_newer');
    });

    it('keeps tokens and retries with backoff on transient failures, warning once', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockRejectedValueOnce(new TypeError('network down'))
        .mockRejectedValueOnce(new TypeError('network down'))
        .mockResolvedValueOnce(jsonResponse({ accessToken: makeAccessToken(), refreshToken: 'ref_new' }));
      link.start();

      await vi.advanceTimersByTimeAsync(0);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(readCreds().refreshToken).toBe('ref_old');
      expect(link.status().state).toBe('ACTIVE');

      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(59_000);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(log.warn).toHaveBeenCalledOnce();
      expect(log.info).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(readCreds().refreshToken).toBe('ref_new');
      expect(log.info).toHaveBeenCalledWith(expect.stringContaining('works again'));
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'retries the save, not the Rotation, when persisting new tokens fails',
      async () => {
        const fetchSpy = mockRotation();
        link.start();
        fs.chmodSync(resolvePaths(dir).dir, 0o500);

        await expect(link.getAccessToken()).rejects.toThrow(/EACCES/);
        fs.chmodSync(resolvePaths(dir).dir, 0o700);
        await link.getAccessToken();

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(readCreds().refreshToken).toBe('ref_new');
      },
    );

    it('does nothing after stop()', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      link.start();
      link.stop();

      await vi.advanceTimersByTimeAsync(0);
      await expect(link.getAccessToken()).rejects.toThrow('Not linked');
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('keeps a valid access token after stop(), but never rotates a rejected one', async () => {
      const access = makeAccessToken();
      const fetchSpy = mockRotation(access);
      link.start();
      await vi.advanceTimersByTimeAsync(0);
      fetchSpy.mockClear();

      link.stop();

      expect(await link.getAccessToken()).toBe(access);
      await expect(link.rotateRejectedToken(access)).rejects.toThrow('Not linked');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(readCreds()).toMatchObject({ refreshToken: 'ref_new' });
    });
  });
});
