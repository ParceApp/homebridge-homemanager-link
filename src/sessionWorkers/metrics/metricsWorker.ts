import { ISessionWorker } from '../sessionWorker.js';
import { API, Logging } from 'homebridge';
import { PlatformMetrics } from './platformMetrics.js';
import { UixPlatformMetrics } from './uixPlatformMetrics.js';
import type { PlatformUi } from '../../platformUi/platformUi.js';
import { UixPlatformUi } from '../../platformUi/uixPlatformUi.js';
import {
  ServerMetricsConfigDto,
  ServerBridgeDto,
  ServerBridgeDtoStatus,
  ServerBridgeDtoType,
  ServerIntegrationDto,
  ServerSystemInfoDto,
  ServerSystemStatusDto,
} from '../../services/api/_gen/homemanagerCloudAPI.js';
import { ApiService } from '../../services/api/apiService.js';
import { Backoff } from '../../util/backoff.js';
import { BRIDGE_EVENT_DEBOUNCE_MS, FULL_SHUTDOWN_WAIT_MS, RETRY_INITIAL_MS, RETRY_MAX_MS, SHUTDOWN_REPORT_TIMEOUT_MS } from '../../settings.js';

type EventKind = 'publishBridges' | 'publishIntegrations';

export class MetricsWorker implements ISessionWorker {
  private _config?: ServerMetricsConfigDto;
  private _platformMetrics?: PlatformMetrics;
  private _timeout?: NodeJS.Timeout;
  private readonly _backoff = new Backoff(RETRY_INITIAL_MS, RETRY_MAX_MS);
  /** Incremented on every start() and stop(), so a run still in flight from an older session cannot reschedule. */
  private _session = 0;
  private _eventTimeout?: NodeJS.Timeout;
  /** Event reports sent since the last regular report; capped by maxEventReportsPerUpdateInterval. */
  private _eventReports = 0;
  /** What changed since the last event report; only changes the server wants are worth reporting right away. */
  private readonly _pendingEvents = new Set<EventKind>();
  /** From here on only the shutdown report goes out, while the sockets stay open for it. */
  private _shuttingDown = false;

  constructor(
    private readonly _apiService: ApiService,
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
      this._platformMetrics = new UixPlatformMetrics(
        this._platformUi,
        this._log,
        () => this._onChange('publishBridges'),
        () => this._onChange('publishIntegrations'),
      );
    } else {
      this._log.warn(`Metrics disabled: unsupported management UI ${this._platformUi.kind}.`);
      return;
    }

    await this._platformMetrics.start();
    this._session++;
    // The server may hand out a different config after a relink.
    this._config = undefined;
    this._eventReports = 0;
    this._shuttingDown = false;
    this._backoff.reset();
    this._schedule(0);
  }

  async stop(): Promise<void> {
    await this._platformMetrics?.stop();
    this._stopReporting();
  }

  private _stopReporting(): void {
    this._session++;
    clearTimeout(this._timeout);
    this._timeout = undefined;
    clearTimeout(this._eventTimeout);
    this._eventTimeout = undefined;
    this._pendingEvents.clear();
  }

  /**
   * Sends the latest bridge states with what is going down: every bridge on a full shutdown, otherwise only
   * this plugin's own child bridge. Counts as an event report, so the cap applies.
   */
  async beforeShutdown(): Promise<void> {
    this._shuttingDown = true;
    this._stopReporting();

    const metrics = this._platformMetrics;
    const config = this._config;
    if (!metrics || !config?.publishBridges || this._eventReports >= (config.maxEventReportsPerUpdateInterval ?? 0)) {
      this._log.debug('Shutdown not reported.');
      return;
    }

    try {
      const known = await metrics.bridges;
      if (known.length === 0) {
        return;
      }

      // Homebridge removes _bridge from a child bridge's config, so only the pid tells which bridge this is.
      const own = known.find((bridge) => bridge.type === ServerBridgeDtoType.CHILD && bridge.pid === process.pid);
      const fullShutdown = await metrics.waitForFullShutdown(FULL_SHUTDOWN_WAIT_MS);
      this._log.debug(`Reporting shutdown of ${fullShutdown ? 'all bridges' : 'this child bridge'}.`);

      this._eventReports++;
      const bridges = await metrics.bridges;
      await this._apiService.reportMetrics({
        bridges: bridges.map((bridge) => (
          fullShutdown || bridge.username === own?.username ? { ...bridge, status: ServerBridgeDtoStatus.DOWN } : bridge
        )),
      }, { timeout: SHUTDOWN_REPORT_TIMEOUT_MS });
    } catch (err) {
      this._log.warn(`Shutdown report failed (${String(err)}).`);
    }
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
      const config = this._config ?? await this._apiService.getMetricsConfig();
      if (session !== this._session) {
        return;
      }
      this._config = config;

      const nextConfig = await this._sendMetrics(config);
      if (session !== this._session) {
        return;
      }

      this._config = nextConfig;
      this._eventReports = 0;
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

  /** Bursts (a restart is down, pending, ok) are coalesced into one event report. */
  private _onChange(kind: EventKind): void {
    if (this._shuttingDown) {
      return;
    }
    this._pendingEvents.add(kind);
    clearTimeout(this._eventTimeout);
    this._eventTimeout = setTimeout(() => void this._runEvent(), BRIDGE_EVENT_DEBOUNCE_MS);
  }

  /**
   * Reports right away, outside the regular interval, which it does not move. Failures are not retried:
   * the next regular report carries the same state.
   */
  private async _runEvent(): Promise<void> {
    const session = this._session;
    const config = this._config;
    const kinds = [...this._pendingEvents];
    this._pendingEvents.clear();
    // Before the first config the regular report is about to run anyway. ?? 0: an older server omits the cap.
    if (!config || !kinds.some((kind) => config[kind]) || this._eventReports >= (config.maxEventReportsPerUpdateInterval ?? 0)) {
      this._log.debug('Change not reported right away; the next regular report includes it.');
      return;
    }

    this._eventReports++;
    try {
      const nextConfig = await this._sendMetrics(config);
      if (session === this._session) {
        this._config = nextConfig;
      }
    } catch (err) {
      if (session === this._session) {
        this._log.warn(`Event report failed (${String(err)}). The next regular report includes it.`);
      }
    }
  }

  private async _sendMetrics(config: ServerMetricsConfigDto): Promise<ServerMetricsConfigDto> {
    let systemInfo: ServerSystemInfoDto | undefined;
    let systemStatus: ServerSystemStatusDto | undefined;
    let integrations: ServerIntegrationDto[] | undefined;
    let bridges: ServerBridgeDto[] | undefined;

    if (this._platformMetrics) {
      if (config.publishSystemInfo) {
        systemInfo = await this._platformMetrics.systemInfo;
      }

      if (config.publishSystemStatus) {
        systemStatus = await this._platformMetrics.systemStatus;
      }

      if (config.publishIntegrations) {
        integrations = await this._platformMetrics.integrations;
      }

      if (config.publishBridges) {
        bridges = await this._platformMetrics.bridges;
      }
    }

    const res = await this._apiService.reportMetrics({
      systemInfo,
      systemStatus,
      integrations,
      bridges,
    });

    this._log.debug(`Metrics reported successfully. Next report in ${res.updateIntervalSeconds}s.`);

    return res;
  }
}
