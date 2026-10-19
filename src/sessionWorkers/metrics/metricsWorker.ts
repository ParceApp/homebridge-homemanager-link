import { ISessionWorker } from '../sessionWorker.js';
import type { LinkService } from '../../services/link/linkService.js';
import { API, Logging } from 'homebridge';
import { PlatformMetrics } from './platformMetrics.js';
import { UixPlatformMetrics } from './uixPlatformMetrics.js';
import type { PlatformUi } from '../../platformUi/platformUi.js';
import { UixPlatformUi } from '../../platformUi/uixPlatformUi.js';
import { GETServerMetricsConfigDto, ServerSystemInfoDto } from '../../services/api/_gen/homemanagerCloudAPI.js';
import { ApiService } from '../../services/api/apiService.js';
import { Backoff } from '../../util/backoff.js';
import { RETRY_INITIAL_MS, RETRY_MAX_MS } from '../../settings.js';

export class MetricsWorker implements ISessionWorker {
  private _config?: GETServerMetricsConfigDto;
  private _platformMetrics?: PlatformMetrics;
  private _timeout?: NodeJS.Timeout;
  private readonly _backoff = new Backoff(RETRY_INITIAL_MS, RETRY_MAX_MS);
  /** Incremented on every start() and stop(), so a run still in flight from an older session cannot reschedule. */
  private _session = 0;

  constructor(
    private readonly _apiService: ApiService,
    private readonly _linkService: LinkService,
    private readonly _hbApi: API,
    private readonly _platformUi: PlatformUi | undefined,
    private readonly _log: Logging,
  ) {}

  /** Never throws: the config is fetched and metrics are reported in the background, retried with backoff. */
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

    this._session++;
    // The server may hand out a different config after a relink.
    this._config = undefined;
    this._backoff.reset();
    this._schedule(0);
  }

  async stop(): Promise<void> {
    this._session++;
    clearTimeout(this._timeout);
    this._timeout = undefined;
  }

  private _schedule(delayMs: number): void {
    clearTimeout(this._timeout);
    this._timeout = setTimeout(() => void this._run(), delayMs);
  }

  /** Fetches the config if missing, reports metrics, and schedules the next run (normal interval or backoff). */
  private async _run(): Promise<void> {
    const session = this._session;
    let delayMs: number;

    try {
      const config = this._config ?? await this._apiService.getMetricsConfig(await this._linkService.getAccessToken());
      if (session !== this._session) {
        return;
      }
      this._config = config;

      const nextConfig = await this._sendMetrics(config);
      if (session !== this._session) {
        return;
      }

      this._config = nextConfig;
      this._backoff.reset();
      delayMs = nextConfig.updateIntervalSeconds * 1000;
    } catch (err) {
      if (session !== this._session) {
        return;
      }

      delayMs = this._backoff.next();
      this._log.warn(`Metrics reporting failed (${String(err)}). Retrying in ${Math.round(delayMs / 1000)}s.`);
    }

    this._schedule(delayMs);
  }

  private async _sendMetrics(config: GETServerMetricsConfigDto): Promise<GETServerMetricsConfigDto> {
    let systemInfo: ServerSystemInfoDto | undefined;
    if (config.publishSystemInfo && this._platformMetrics) {
      systemInfo = await this._platformMetrics.systemInfo;
    }

    const res = await this._apiService.reportMetrics(await this._linkService.getAccessToken(), {
      systemInfo,
    });

    this._log.debug(`Metrics reported successfully. Next report in ${res.updateIntervalSeconds}s.`);

    return res;
  }
}
