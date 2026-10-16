import { afterEach, describe, expect, it, vi } from 'vitest';
import { HomemanagerApiClient } from '../src/auth/apiClient.js';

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
});
