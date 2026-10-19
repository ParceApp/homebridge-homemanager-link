import { getHomemanagerCloudAPI, POSTServerMetricsRequestDto } from './_gen/homemanagerCloudAPI.js';
import axios, { AxiosInstance } from 'axios';
import { HTTP_TIMEOUT_MS } from '../../settings.js';

type HmCloudApi = ReturnType<typeof getHomemanagerCloudAPI>;

export class ApiService {
  private readonly _apiClient: HmCloudApi;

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

  async getMetricsConfig(accessToken: string) {
    return (await this._apiClient.serversMeControllerGetMetricsConfigV1({
      headers: this._buildAuthHeaders(accessToken),
    })).data;
  }

  async reportMetrics(accessToken: string, metrics: POSTServerMetricsRequestDto) {
    return (await this._apiClient.serversMeControllerReportMetricsV1(
      metrics,
      {
        headers: this._buildAuthHeaders(accessToken),
      },
    )).data;
  }

  private _buildAuthHeaders(apiKey: string) {
    return {
      Authorization: `Bearer ${apiKey}`,
    };
  }
}