import { ISessionWorker } from '../sessionWorker.js';
import { Logging } from 'homebridge';
import { PlatformMetrics } from './platformMetrics.js';
import { UixPlatformMetrics } from './uixPlatformMetrics.js';
import type { PlatformUi } from '../../platformUi/platformUi.js';
import { UixPlatformUi } from '../../platformUi/uixPlatformUi.js';
import {
  ReportServerMetricsRequestDto,
  ServerMetricsSettingsDto,
} from '../../services/api/_gen/homemanagerCloudAPI.js';
import { BRIDGE_EVENT_DEBOUNCE_MS } from '../../settings.js';

export type EventKind = 'publishBridges' | 'publishIntegrations';

export class MetricsWorker implements ISessionWorker {
  private _platformMetrics?: PlatformMetrics;
  private _eventTimeout?: NodeJS.Timeout;
  private readonly _pendingEvents = new Set<EventKind>();
  private _onEvent?: (kinds: EventKind[]) => void;

  constructor(
    private readonly _platformUi: PlatformUi | undefined,
    private readonly _log: Logging,
  ) {}

  /**
   * Called on events that should be reported right away instead of waiting for the next metrics report.
   */
  registerOnEventListener(listener: (kinds: EventKind[]) => void): void {
    this._onEvent = listener;
  }

  async start(): Promise<void> {
    if (!this._platformUi) {
      this._log.warn('Metrics disabled: no supported management UI was found.');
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
  }

  async stop(): Promise<void> {
    await this._platformMetrics?.stop();

    clearTimeout(this._eventTimeout);
    this._eventTimeout = undefined;
    this._pendingEvents.clear();
  }

  async beforeShutdown(): Promise<void> {}

  async collect(settings: ServerMetricsSettingsDto): Promise<ReportServerMetricsRequestDto> {
    const metrics = this._platformMetrics;
    if (!metrics) {
      return {};
    }

    if (!settings.publishBridges) {
      metrics.clearBridgeEvents();
    }

    return {
      systemInfo: settings.publishSystemInfo ? await metrics.systemInfo : undefined,
      systemStatus: settings.publishSystemStatus ? await metrics.systemStatus : undefined,
      integrations: settings.publishIntegrations ? await metrics.integrations : undefined,
      bridges: settings.publishBridges ? await metrics.bridges : undefined,
      bridgeEvents: settings.publishBridges ? metrics.bridgeEvents : undefined,
      sentAt: new Date().toISOString(),
    };
  }

  /** The bridges at shutdown with the events leading there, or undefined without bridge data. */
  async shutdownReport(): Promise<ReportServerMetricsRequestDto | undefined> {
    const metrics = this._platformMetrics;
    const bridges = await metrics?.bridgesAtShutdown();
    if (!metrics || !bridges?.length) {
      return undefined;
    }
    return { bridges, bridgeEvents: metrics.bridgeEvents, sentAt: new Date().toISOString() };
  }

  /** Called after the API accepted the report: its bridge events need not be sent again. */
  acknowledge(report: ReportServerMetricsRequestDto): void {
    const lastId = report.bridgeEvents?.at(-1)?.id;
    if (lastId) {
      this._platformMetrics?.acknowledgeBridgeEvents(lastId);
    }
  }

  private _onChange(kind: EventKind): void {
    this._pendingEvents.add(kind);
    clearTimeout(this._eventTimeout);

    //Bursts of events are coalesced into one announcement.
    this._eventTimeout = setTimeout(() => {
      const kinds = [...this._pendingEvents];
      this._pendingEvents.clear();
      this._onEvent?.(kinds);
    }, BRIDGE_EVENT_DEBOUNCE_MS);
  }
}
