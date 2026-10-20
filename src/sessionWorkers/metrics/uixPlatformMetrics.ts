import { PlatformMetrics } from './platformMetrics.js';
import { platform } from 'node:os';
import { pathExists } from 'fs-extra/esm';
import {
  Bridge,
  ChildBridge,
  ChildBridgesStatusSocket,
  MainBridge,
  StatusSocket,
  UixPlatformUi,
} from '../../platformUi/uixPlatformUi.js';
import {
  ServerBridgeDto,
  ServerBridgeDtoStatus,
  ServerBridgeDtoType,
  ServerIntegrationDto,
  ServerSystemInfoDto,
  ServerSystemInfoDtoOsType,
  ServerSystemStatusDto,
} from '../../services/api/_gen/homemanagerCloudAPI.js';
import { Logging } from 'homebridge';

const STATUS_POLL_INTERVAL_MS = 3_000;
const SYSTEM_INFO_POLL_INTERVAL_MS = 60_000;
const INTEGRATIONS_POLL_INTERVAL_MS = 10_000;
const MAX_HISTORY_ENTRIES = 200;

type HistoryKeys = 'cpuUsageHistory' | 'cpuUsageHistoryTimestamps' | 'memoryUsageHistory' | 'memoryUsageHistoryTimestamps';
type History = { values: number[]; timestamps: string[] };

export class UixPlatformMetrics extends PlatformMetrics {
  private _latestSystemInfo?: ServerSystemInfoDto;
  private _latestIntegrations?: ServerIntegrationDto[];
  private _integrationsKey?: string;
  private _statusSocket?: StatusSocket;
  private _childBridgesStatusSocket?: ChildBridgesStatusSocket;

  private _mainBridge?: MainBridge;
  private _childBridges?: ChildBridge[];
  private _bridgesKey?: string;

  private _latestStatus?: Omit<ServerSystemStatusDto, HistoryKeys>;
  private readonly _cpuHistory: History = { values: [], timestamps: [] };
  private readonly _memoryHistory: History = { values: [], timestamps: [] };
  private _timers: NodeJS.Timeout[] = [];
  /** Incremented on every start() and stop(), so a poll still in flight from an older session drops its result. */
  private _session = 0;

  constructor(
    protected readonly _ui: UixPlatformUi,
    private readonly _log: Logging,
    private readonly _onBridgesChange: () => void,
    private readonly _onIntegrationsChange: () => void,
  ) {
    super();
  }

  async start(): Promise<void> {
    this._session++;

    this._statusSocket = await this._ui.getStatusSocket();
    this._statusSocket.connect();
    this._statusSocket.on('homebridge-status', this._onHomebridgeStatusUpdate);
    this._statusSocket.on('connect_error', this._onHomebridgeStatusSocketConnectionError);
    this._statusSocket.emit('monitor-server-status');

    this._childBridgesStatusSocket = await this._ui.getChildBridgesStatusSocket();
    this._childBridgesStatusSocket.connect();
    this._childBridgesStatusSocket.on('child-bridge-status-update', this._onChildBridgesStatusUpdate);
    this._childBridgesStatusSocket.on('connect_error', this._onChildBridgesStatusSocketConnectionError);
    this._childBridgesStatusSocket.emit('monitor-child-bridge-status');
    // emitWithAck rejects when stop() disconnects mid-snapshot; unhandled, that would kill the Homebridge process.
    this._initialSocketUpdates().catch((err) => this._log.debug(`Initial bridge status not received: ${String(err)}`));

    await this._pollSystemStatus().catch((err) => this._log.debug(`Initial system status not received: ${String(err)}`));
    await this._pollSystemInfo().catch((err) => this._log.debug(`Initial system info not received: ${String(err)}`));
    await this._pollIntegrations().catch((err) => this._log.debug(`Initial integrations not received: ${String(err)}`));
    this._timers = [
      this._every(STATUS_POLL_INTERVAL_MS, 'System status', () => this._pollSystemStatus()),
      this._every(SYSTEM_INFO_POLL_INTERVAL_MS, 'System info', async () => await this._pollSystemInfo()),
      this._every(INTEGRATIONS_POLL_INTERVAL_MS, 'Integrations', () => this._pollIntegrations()),
    ];

    await super.start();
  }

  /** The sockets are discarded, so their listeners go with them. */
  async stop(): Promise<void> {
    this._session++;
    this._timers.forEach(clearInterval);
    this._timers = [];
    this._latestSystemInfo = undefined;
    this._latestIntegrations = undefined;
    this._integrationsKey = undefined;
    this._latestStatus = undefined;
    for (const history of [this._cpuHistory, this._memoryHistory]) {
      history.values.length = 0;
      history.timestamps.length = 0;
    }
    this._statusSocket?.disconnect();
    this._childBridgesStatusSocket?.disconnect();
    this._statusSocket = undefined;
    this._childBridgesStatusSocket = undefined;
    this._mainBridge = undefined;
    this._childBridges = undefined;
    this._bridgesKey = undefined;
  }

  get systemInfo(): Promise<ServerSystemInfoDto> {
    return this._getSystemInfo();
  }

  get systemStatus(): Promise<ServerSystemStatusDto> {
    return this._getSystemStatus();
  }

  get integrations(): Promise<ServerIntegrationDto[]> {
    return this._getIntegrations();
  }

  get bridges(): Promise<ServerBridgeDto[]> {
    return Promise.resolve(this._toBridgeDtos());
  }

  private async _initialSocketUpdates(): Promise<void> {
    const statusSocket = this._statusSocket;
    const childBridgesSocket = this._childBridgesStatusSocket;
    if (!statusSocket || !childBridgesSocket) {
      return;
    }
    this._onHomebridgeStatusUpdate(await statusSocket.emitWithAck('get-homebridge-status'));
    this._onChildBridgesStatusUpdate(await childBridgesSocket.emitWithAck('get-homebridge-child-bridge-status'));
  }

  private readonly _onHomebridgeStatusSocketConnectionError = (err: Error): void => {
    this._log.error(`Homebridge status socket connection error: ${err.message}`);
  };

  private readonly _onChildBridgesStatusSocketConnectionError = (err: Error): void => {
    this._log.error(`Child bridges status socket connection error: ${err.message}`);
  };

  private readonly _onHomebridgeStatusUpdate = (status: MainBridge): void => {
    this._mainBridge = status;
    this._checkBridgesChanged();
  };

  private readonly _onChildBridgesStatusUpdate = (bridges: ChildBridge[]): void => {
    this._childBridges = bridges;
    this._checkBridgesChanged();
  };

  /**
   * The first full snapshot (both sockets answered) is not a change: the regular report carries it.
   * Without that wait, the child list arriving after the main status would count as a change.
   */
  private _checkBridgesChanged(): void {
    if (!this._mainBridge || !this._childBridges) {
      return;
    }
    const key = JSON.stringify(this._toBridgeDtos());
    const changed = this._bridgesKey !== undefined && key !== this._bridgesKey;
    this._bridgesKey = key;
    if (changed) {
      this._onBridgesChange();
    }
  }

  private _toBridgeDtos(): ServerBridgeDto[] {
    const bridges: Bridge[] = (this._childBridges ?? []).map((child) => ({ ...child, type: 'child' }));
    if (this._mainBridge) {
      bridges.push({
        ...this._mainBridge,
        type: 'main',
        name: this._ui.bridgeConfig.name,
        username: this._ui.bridgeConfig.username,
        // This plugin runs inside the main bridge, so it cannot be stopped from the UI while we report.
        manuallyStopped: false,
      });
    }

    return bridges
      .map((bridge) => ({
        username: bridge.username,
        name: bridge.name,
        type: bridge.type.toUpperCase() as ServerBridgeDtoType,
        status: bridge.status.toUpperCase() as ServerBridgeDtoStatus,
        plugin: bridge.plugin ?? null,
        manuallyStopped: bridge.manuallyStopped,
      }))
      .sort((a, b) => a.username.localeCompare(b.username));
  }

  /** Runs without overlapping itself; a failed run keeps the previous cache and is retried on the next tick. */
  private _every(ms: number, what: string, task: () => Promise<void>): NodeJS.Timeout {
    let running = false;
    return setInterval(() => {
      if (running) {
        return;
      }
      running = true;
      task()
        .catch((err) => this._log.debug(`${what} refresh failed: ${String(err)}`))
        .finally(() => {
          running = false;
        });
    }, ms).unref();
  }

  private async _getSystemStatus(): Promise<ServerSystemStatusDto> {
    if (!this._latestStatus) {
      await this._pollSystemStatus();
    }
    if (!this._latestStatus) {
      throw new Error('System status is not available');
    }

    return {
      ...this._latestStatus,
      cpuUsageHistory: [...this._cpuHistory.values],
      cpuUsageHistoryTimestamps: [...this._cpuHistory.timestamps],
      memoryUsageHistory: [...this._memoryHistory.values],
      memoryUsageHistoryTimestamps: [...this._memoryHistory.timestamps],
    };
  }

  private async _pollSystemStatus(): Promise<void> {
    const session = this._session;
    const [cpuStatus, ramStatus, uptimeStatus] = await Promise.all([
      this._ui.getCpuStatus(),
      this._ui.getRamStatus(),
      this._ui.getUptimeStatus(),
    ]);
    if (session !== this._session) {
      return;
    }

    const cpuUsage = cpuStatus.data.currentLoad != null
      ? cpuStatus.data.currentLoad / 100
      : null;
    const memoryUsage = ramStatus.data.mem && ramStatus.data.mem.total > 0
      ? ramStatus.data.mem.active / ramStatus.data.mem.total
      : null;
    const uptime = UixPlatformUi.uptimeToIsoStrings(uptimeStatus.data);

    const now = new Date().toISOString();
    UixPlatformMetrics._recordHistory(this._cpuHistory, cpuUsage, now);
    UixPlatformMetrics._recordHistory(this._memoryHistory, memoryUsage, now);

    this._latestStatus = {
      cpuUsage: cpuUsage,
      cpuTemperature: cpuStatus.data.cpuTemperature?.main,
      cpuTemperatureUnit: 'CELSIUS',
      memoryTotalMb: ramStatus.data.mem?.total,
      memoryFreeMb: ramStatus.data.mem?.free,
      memoryUsedMb: ramStatus.data.mem?.used,
      memoryUsage: memoryUsage,
      systemUpSince: uptime?.systemUpSince,
      processUpSince: uptime?.processUpSince,
    };
  }

  private async _getSystemInfo(): Promise<ServerSystemInfoDto> {
    if (!this._latestSystemInfo) {
      await this._pollSystemInfo();
    }
    if (!this._latestSystemInfo) {
      throw new Error('System info is not available');
    }

    return this._latestSystemInfo;
  }

  private async _pollSystemInfo(): Promise<void> {
    const session = this._session;
    const [osType, nodeJsInfo, serverInfo] = await Promise.all([
      this._getOperatingSystem(),
      this._ui.getNodeJs(),
      this._ui.getServerInformation(),
    ]);
    if (session !== this._session) {
      return;
    }

    this._latestSystemInfo = {
      osType: osType,
      platformKind: 'UIX',
      glibcVersion: serverInfo.data.glibcVersion || undefined,
      currentNodeVersion: serverInfo.data.nodeVersion,
      latestNodeVersion: nodeJsInfo.data.latestVersion,
      nodeUpdateAvailable: nodeJsInfo.data.updateAvailable,
    };
  }

  private async _getIntegrations(): Promise<ServerIntegrationDto[]> {
    if (!this._latestIntegrations) {
      await this._pollIntegrations();
    }
    if (!this._latestIntegrations) {
      throw new Error('Integrations are not available');
    }

    return this._latestIntegrations;
  }

  private async _pollIntegrations(): Promise<void> {
    const session = this._session;
    const [plugins, homebridgePlugin] = await Promise.all([
      this._ui.getPlugins(),
      this._ui.getHomebridgeVersion(),
    ]);
    if (session !== this._session) {
      return;
    }

    this._latestIntegrations = plugins.data.concat(homebridgePlugin.data).map((plugin) => ({
      packageName: plugin.name,
      disabled: plugin.disabled || false,
      globalInstall: plugin.globalInstall,
      installedVersion: plugin.installedVersion,
      private: plugin.private,
      publicPackage: plugin.publicPackage,
      updateTag: plugin.updateTag,
    } as ServerIntegrationDto));

    const key = JSON.stringify(
      this._latestIntegrations
        .map((integration) => [integration.packageName, integration.installedVersion, integration.updateTag ?? ''])
        .sort(([a], [b]) => a.localeCompare(b)),
    );
    const changed = this._integrationsKey !== undefined && key !== this._integrationsKey;
    this._integrationsKey = key;
    if (changed) {
      this._onIntegrationsChange();
    }
  }

  private async _getOperatingSystem(): Promise<ServerSystemInfoDtoOsType> {
    const runningInDocker = Boolean(process.env.HOMEBRIDGE_CONFIG_UI === '1');
    if (runningInDocker) {
      return 'DOCKER';
    }

    const runningInSynologyPackage = Boolean(process.env.HOMEBRIDGE_SYNOLOGY_PACKAGE === '1');
    if (runningInSynologyPackage) {
      return 'SYNOLOGYPACKAGE';
    }

    if (await this.checkIfRunningOnRaspberryPi()) {
      return 'RASPBERRYPI';
    }

    const runningInPackageMode = Boolean(process.env.HOMEBRIDGE_APT_PACKAGE === '1');
    if (runningInPackageMode) {
      return 'PACKAGEMODE';
    }

    if (!runningInDocker && !runningInSynologyPackage && !runningInPackageMode && platform() === 'linux') {
      return 'LINUX';
    }

    if (platform() === 'freebsd') {
      return 'FREEBSD';
    }

    switch (platform()) {
    case 'darwin':
      return 'MACOS';
    case 'win32':
      return 'WINDOWS';
    case 'android':
      return 'ANDROID';
    default:
      return 'OTHER';
    }
  }

  private async checkIfRunningOnRaspberryPi(): Promise<boolean> {
    try {
      return await pathExists('/usr/bin/vcgencmd') && await pathExists('/usr/bin/raspi-config');
    } catch (e) {
      return false;
    }
  }

  /**
   * Records a value in the history, dropping the oldest entry if the max length is exceeded.
   * @param history
   * @param value
   * @param timestamp
   * @private
   */
  private static _recordHistory(history: History, value: number | null, timestamp: string): void {
    if (value === null) {
      return;
    }
    history.values.push(value);
    history.timestamps.push(timestamp);

    if (history.values.length > MAX_HISTORY_ENTRIES) {
      history.values.shift();
      history.timestamps.shift();
    }
  }
}