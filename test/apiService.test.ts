import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { ApiService } from '../src/services/api/apiService.js';
import { jsonResponse } from './helpers/index.js';

const ME = { linkStatus: 'LINKED', features: ['base'], pollIntervalSeconds: 300, metricsSettings: null };

describe('ApiService authenticated requests', () => {
  let api: ApiService;
  let provider: { getAccessToken: ReturnType<typeof vi.fn>; rotateRejectedToken: ReturnType<typeof vi.fn> };

  const authHeader = (fetchSpy: ReturnType<typeof vi.spyOn>, call: number) =>
    (fetchSpy.mock.calls[call][0] as Request).headers.get('Authorization');

  beforeEach(() => {
    api = new ApiService({ axiosInstance: axios.create({ baseURL: 'http://localhost:3003', adapter: 'fetch' }) });
    provider = {
      getAccessToken: vi.fn().mockResolvedValue('tok_old'),
      rotateRejectedToken: vi.fn().mockResolvedValue('tok_new'),
    };
    api.useAccessTokenProvider(provider);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('retries once with a fresh token after a 401', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse(ME));

    expect(await api.getServerMe()).toEqual(ME);

    expect(provider.rotateRejectedToken).toHaveBeenCalledWith('tok_old');
    expect(authHeader(fetchSpy, 0)).toBe('Bearer tok_old');
    expect(authHeader(fetchSpy, 1)).toBe('Bearer tok_new');
  });

  it('throws a second 401 without retrying again', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({}, 401));

    await expect(api.reportMetrics({})).rejects.toMatchObject({ response: { status: 401 } });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(provider.rotateRejectedToken).toHaveBeenCalledOnce();
  });

  it('does not retry other errors', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({}, 500));

    await expect(api.getServerMe()).rejects.toMatchObject({ response: { status: 500 } });

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(provider.rotateRejectedToken).not.toHaveBeenCalled();
  });

  it('refuses to send without an access token provider', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const bare = new ApiService({ axiosInstance: axios.create({ baseURL: 'http://localhost:3003', adapter: 'fetch' }) });

    await expect(bare.getServerMe()).rejects.toThrow('no access token provider');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
