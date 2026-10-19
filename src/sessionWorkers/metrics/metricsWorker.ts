import { ISessionWorker } from '../sessionWorker.js';
import { buildAuthHeaders, HmCloudApiClient } from '../../api/api.js';
import type { LinkService } from '../../services/link/linkService.js';
import { GETServerMetricsConfigDto, ServerSystemInfoDto } from '../../api/_gen/homemanagerCloudAPI.js';
import { API, Logging } from 'homebridge';
import { PlatformMetrics } from './platformMetrics.js';
import { UixPlatformMetrics } from './uixPlatformMetrics.js';
import type { PlatformUi } from '../../platformUi/platformUi.js';
import { UixPlatformUi } from '../../platformUi/uixPlatformUi.js';

export class MetricsWorker implements ISessionWorker {
  private _config?: GETServerMetricsConfigDto;
  private _platformMetrics?: PlatformMetrics;
  private _timeout?: NodeJS.Timeout;

  // TODO: error handling + backoff if the metrics reporting fails (e.g. network error, server error, etc.)
  constructor(
    private readonly _apiClient: HmCloudApiClient,
    private readonly _linkService: Pick<LinkService, 'getAccessToken'>,
    private readonly _hbApi: API,
    private readonly _platformUi: PlatformUi | undefined,
    private readonly _log: Logging,
  ) {}

  async start(): Promise<void> {
    if (!this._platformUi) {
      this._log.warn('Metrics disabled: no supported management UI (e.g. Homebridge Config UI X) was found.');
      return;
    }

    if (this._platformUi instanceof UixPlatformUi) {
      this._platformMetrics = new UixPlatformMetrics(this._platformUi);
    } else {
      this._log.warn(`Metrics disabled: unsupported management UI ${this._platformUi.kind}.`);
      return;
    }

    if (!this._config) {
      const res = await this._apiClient.serversMeControllerGetMetricsConfigV1({
        headers: buildAuthHeaders(await this._linkService.getAccessToken()),
      });
      this._config = res.data;
    }

    await this._sendMetrics();
    this._scheduleSendMetrics();
  }

  stop(): Promise<void> {
    throw new Error('Method not implemented.');
  }

  private _scheduleSendMetrics(): void {
    if (!this._config) {
      return;
    }

    if (this._timeout) {
      clearTimeout(this._timeout);
    }

    this._timeout = setTimeout(async () => {
      await this._sendMetrics();
      this._scheduleSendMetrics();
    }, this._config.updateIntervalSeconds * 1000);
  }

  private async _sendMetrics(): Promise<void> {
    if (!this._config || !this._platformMetrics) {
      return;
    }

    let systemInfo: ServerSystemInfoDto | undefined;
    if (this._config.publishSystemInfo) {
      systemInfo = await this._platformMetrics.systemInfo;
    }

    const res = await this._apiClient.serversMeControllerReportMetricsV1({
      systemInfo,
    }, { headers: buildAuthHeaders(await this._linkService.getAccessToken()) });
    this._config = res.data;

    console.log(res.data);
  }
}
