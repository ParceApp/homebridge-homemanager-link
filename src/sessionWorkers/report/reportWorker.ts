import { Logging } from 'homebridge';
import { isAxiosError } from 'axios';
import { ISessionWorker } from '../sessionWorker.ts';
import type { EventKind, MetricsWorker } from '../metrics/metricsWorker.ts';
import {
  ReportServerMetricsRequestDto,
  ServerMeDto,
  ServerMeDtoFeaturesItem,
  ServerMeDtoLinkStatus,
  ServerMetricsSettingsDto,
} from '../../services/api/_gen/homemanagerCloudAPI.ts';
import { ApiService } from '../../services/api/index.ts';
import type { LinkService } from '../../services/link/index.ts';
import { Backoff } from '../../util/backoff.ts';
import { AsyncMutex } from '../../util/mutex.ts';
import { RETRY_INITIAL_MS, RETRY_MAX_MS, SHUTDOWN_REPORT_TIMEOUT_MS } from '../../settings.ts';

export class ReportWorker implements ISessionWorker {
  private _me?: ServerMeDto;
  private _timeout?: NodeJS.Timeout;
  private readonly _backoff = new Backoff(RETRY_INITIAL_MS, RETRY_MAX_MS);
  /** Incremented on every start() and stop(), so a run still in flight from an older session cannot reschedule. */
  private _session = 0;
  private _eventReportsInCurrentUpdateInterval = 0;
  private _shuttingDown = false;
  /** One report at a time: an older, shorter bridge event list must not reach the API after a newer one. */
  private readonly _reportMutex = new AsyncMutex();

  constructor(
    private readonly _apiService: ApiService,
    private readonly _linkService: LinkService,
    private readonly _metrics: MetricsWorker,
    private readonly _log: Logging,
  ) {}

  async start(): Promise<void> {
    this._session++;

    this._me = undefined;
    this._eventReportsInCurrentUpdateInterval = 0;
    this._shuttingDown = false;
    this._backoff.reset();
    this._schedule(0);
  }

  async stop(): Promise<void> {
    this._stopReporting();
    this._me = undefined;
    this._linkService.setSuspended(false);
  }

  private _stopReporting(): void {
    this._session++;
    clearTimeout(this._timeout);
    this._timeout = undefined;
  }

  async beforeShutdown(): Promise<void> {
    this._shuttingDown = true;
    this._stopReporting();

    const metricsSettings = this._shouldReportMetrics(this._me);
    if (!metricsSettings?.publishBridges || this._eventReportsInCurrentUpdateInterval >= (metricsSettings.maxEventReportsPerUpdateInterval ?? 0)) {
      this._log.debug('Shutdown not reported.');
      return;
    }

    // Homebridge kills the process soon; the next start still shows the restart through the new pid
    if (this._reportMutex.isLocked()) {
      this._log.debug('Shutdown not reported: a report is still running.');
      return;
    }

    try {
      const report = await this._metrics.shutdownReport();
      if (!report) {
        return;
      }

      this._eventReportsInCurrentUpdateInterval++;
      await this._report(() => Promise.resolve(report), { timeout: SHUTDOWN_REPORT_TIMEOUT_MS });
    } catch (err) {
      this._log.warn(`Shutdown report failed (${String(err)}).`);
    }
  }

  async reportEvent(kinds: EventKind[]): Promise<void> {
    const session = this._session;
    const metricsSettings = this._shouldReportMetrics(this._me);

    // Before the first state the regular report is about to run anyway. ?? 0: an older server omits the cap.
    if (
      this._shuttingDown
      || !metricsSettings
      || !kinds.some((kind) => metricsSettings[kind])
      || this._eventReportsInCurrentUpdateInterval >= (metricsSettings.maxEventReportsPerUpdateInterval ?? 0)
    ) {
      this._log.debug('Change not reported right away; the next regular report includes it.');
      return;
    }

    this._eventReportsInCurrentUpdateInterval++;
    try {
      const me = await this._report(() => this._metrics.collect(metricsSettings));
      if (session === this._session) {
        this._applyServerMe(me);
      }
    } catch (err) {
      if (session === this._session) {
        this._log.warn(`Event report failed (${String(err)}). The next regular report includes it.`);
      }
    }
  }

  /** Checks right away, instead of at the next poll, whether the subscription is valid. Does nothing while stopped. */
  async refreshSubscription(): Promise<void> {
    if (this._timeout) {
      await this._linkService.rotateNow();
      this._schedule(0);
    }
  }

  private _schedule(delayMs: number): void {
    clearTimeout(this._timeout);
    this._timeout = setTimeout(() => void this._run(), delayMs);
  }

  private async _run(): Promise<void> {
    const session = this._session;
    let delayMs: number;

    try {
      let me = this._me;
      let metricsSettings = this._shouldReportMetrics(me);

      if (!me || !metricsSettings) {
        me = await this._apiService.getServerMe();
        metricsSettings = this._shouldReportMetrics(me);
        if (session !== this._session) {
          return;
        }
        this._applyServerMe(me);
      }

      if (metricsSettings) {
        me = await this._report(() => this._metrics.collect(metricsSettings));
        if (session !== this._session) {
          return;
        }
        this._applyServerMe(me);
      }

      this._eventReportsInCurrentUpdateInterval = 0;
      this._backoff.reset();
      delayMs = me.pollIntervalSeconds * 1000;
      this._log.debug(`${metricsSettings ? 'Metrics reported' : 'Server state fetched'}. Next call in ${me.pollIntervalSeconds}s.`);
    } catch (err) {
      if (session !== this._session) {
        return;
      }

      // Monitoring was revoked since the last state; the retry fetches the current one instead of reporting.
      if (isAxiosError(err) && err.response?.status === 403) {
        this._me = undefined;
      }
      delayMs = this._backoff.next();
      this._log.warn(`Reporting failed (${String(err)}). Retrying in ${Math.round(delayMs / 1000)}s.`);
    }

    this._schedule(delayMs);
  }

  /** Collects inside the lock, so the report carries the latest events. */
  private _report(collect: () => Promise<ReportServerMetricsRequestDto>, options?: { timeout?: number }): Promise<ServerMeDto> {
    return this._reportMutex.runExclusive(async () => {
      const report = await collect();
      const me = await this._apiService.reportMetrics(report, options);
      this._metrics.acknowledge(report);
      return me;
    });
  }

  private _applyServerMe(me: ServerMeDto): void {
    const previous = this._me?.linkStatus;
    this._me = me;
    this._linkService.setSuspended(me.linkStatus === ServerMeDtoLinkStatus.SUSPENDED);
    if (me.linkStatus === previous) {
      return;
    }

    if (me.linkStatus === ServerMeDtoLinkStatus.SUSPENDED) {
      this._log.warn('Server suspended: there is no Homemanager subscription anymore. No metrics are reported until it is renewed.');
    } else if (previous === ServerMeDtoLinkStatus.SUSPENDED) {
      this._log.info('Homemanager subscription renewed; the server is no longer suspended.');
    }
  }

  /** The metrics settings if the server may report metrics, i.e. 'monitoring' is granted. */
  private _shouldReportMetrics(me: ServerMeDto | undefined): ServerMetricsSettingsDto | undefined {
    return me?.features.includes(ServerMeDtoFeaturesItem.monitoring) ? me.metricsSettings ?? undefined : undefined;
  }
}
