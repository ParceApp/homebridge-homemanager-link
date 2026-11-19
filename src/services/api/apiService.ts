import { getHomemanagerCloudAPI, ReportServerMetricsRequestDto } from './_gen/homemanagerCloudAPI.js';
import axios, { AxiosInstance, AxiosResponse, isAxiosError } from 'axios';
import { HTTP_TIMEOUT_MS } from '../../settings.js';

type HmCloudApi = ReturnType<typeof getHomemanagerCloudAPI>;
type AuthHeaders = { Authorization: string };

/** Source of the server access token for authenticated requests (LinkService). */
export type AccessTokenProvider = {
  getAccessToken(): Promise<string>;
  /** The cloud rejected this token; rotates and returns a fresh one (or the current one if already replaced). */
  rotateRejectedToken(token: string): Promise<string>;
};

export class ApiService {
  private readonly _apiClient: HmCloudApi;
  private _tokens?: AccessTokenProvider;

  constructor(options: ({ baseUrl: string } | { axiosInstance: AxiosInstance })) {
    if ('axiosInstance' in options) {
      this._apiClient = getHomemanagerCloudAPI(options.axiosInstance);
      return;
    }
    
    this._apiClient = getHomemanagerCloudAPI(axios.create({ baseURL: options.baseUrl, timeout: HTTP_TIMEOUT_MS }));
  }

  async claimServer(registrationToken: string) {
    return (await this._apiClient.serverAuthControllerClaimServerV1({
      headers: this._buildAuthHeaders(registrationToken),
    })).data;
  }

  async unlinkServer(refreshToken: string) {
    return (await this._apiClient.serverAuthControllerUnlinkServerV1({
      refreshToken,
    })).data;
  }

  async refreshToken(refreshToken: string) {
    return (await this._apiClient.serverAuthControllerRefreshTokenV1(
      {
        refreshToken,
      },
    )).data;
  }

  /** Set after construction, since the provider (LinkService) itself depends on this ApiService. */
  useAccessTokenProvider(provider: AccessTokenProvider): void {
    this._tokens = provider;
  }

  getMetricsConfig() {
    return this._authed((headers) => this._apiClient.serversMeControllerGetMetricsSettingsV1({ headers }));
  }

  reportMetrics(metrics: ReportServerMetricsRequestDto, options?: { timeout?: number }) {
    return this._authed((headers) => this._apiClient.serversMeControllerReportMetricsV1(metrics, { ...options, headers }));
  }

  /**
   * Sends a request with the server access token. On 401 the token is rotated and the request retried once
   * with the fresh one; a second 401 is thrown, since only a rejected Rotation means Relink required.
   */
  private async _authed<T>(call: (headers: AuthHeaders) => Promise<AxiosResponse<T>>): Promise<T> {
    if (!this._tokens) {
      throw new Error('ApiService has no access token provider.');
    }
    const token = await this._tokens.getAccessToken();
    try {
      return (await call(this._buildAuthHeaders(token))).data;
    } catch (err) {
      if (!isAxiosError(err) || (err.response?.status !== 401 && err.response?.status !== 404)) {
        throw err;
      }
      return (await call(this._buildAuthHeaders(await this._tokens.rotateRejectedToken(token)))).data;
    }
  }

  private _buildAuthHeaders(apiKey: string): AuthHeaders {
    return {
      Authorization: `Bearer ${apiKey}`,
    };
  }
}