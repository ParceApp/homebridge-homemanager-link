import { afterEach, describe, expect, it, vi } from 'vitest';
import { HomemanagerApiClient } from '../src/auth/apiClient.js';
import { jsonResponse } from './helpers/index.js';

describe('HomemanagerApiClient', () => {
  const client = new HomemanagerApiClient('http://localhost:3003/v1');

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports the status of a claim that failed with a non-JSON body', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('<html>Bad Gateway</html>', { status: 502 }));
    await expect(client.claimServer('reg')).rejects.toMatchObject({
      statusCode: 502,
      message: expect.stringContaining('status 502: <html>Bad Gateway</html>'),
    });
  });

  it('treats 401 on revoke as already revoked, other errors as failures', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({}, 500));
    await expect(client.revokeToken('ref')).resolves.toBeUndefined();
    await expect(client.revokeToken('ref')).rejects.toMatchObject({ statusCode: 500 });
  });
});
