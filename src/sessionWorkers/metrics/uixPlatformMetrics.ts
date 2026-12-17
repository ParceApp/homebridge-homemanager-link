import { PlatformMetrics } from './platformMetrics.ts';
import { platform } from 'node:os';
import { pathExists } from 'fs-extra/esm';
import {
  Bridge,
  ChildBridge,
  ChildBridgesStatusSocket,
  MainBridge,
  StatusSocket,
  UixPlatformUi,
} from '../../platformUi/uix/index.ts';
import {
  ServerBridgeDto,
  ServerBridgeDtoStatus,
  ServerBridgeEventDto,
  ServerBridgeDtoType,
  ServerIntegrationDto,
  ServerSystemInfoDto,
  ServerSystemInfoDtoOsType,
  ServerSystemStatusDto,
} from '../../services/api/_gen/homemanagerCloudAPI.ts';
import { Logging } from 'homebridge';
import { Backoff } from '../../util/backoff.ts';
import { FULL_SHUTDOWN_WAIT_MS } from '../../settings.ts';
import type { Socket } from 'socket.io-client';
import { randomUUID } from 'node:crypto';

const STATUS_POLL_INTERVAL_MS = 3_000;
const SYSTEM_INFO_POLL_INTERVAL_MS = 60_000;
const INTEGRATIONS_POLL_INTERVAL_MS = 10_000;
const MAX_HISTORY_ENTRIES = 200;
const SOCKET_RECONNECT_INITIAL_MS = 1_000;
const SOCKET_RECONNECT_MAX_MS = 60_000;
const MAX_BRIDGE_EVENTS_PER_REPORT = 500;
const BYTES_PER_MB = 1024 * 1024;

type HistoryKeys = 'cpuUsageHistory' | 'cpuUsageHistoryTimestamps' | 'memoryUsageHistory' | 'memoryUsageHistoryTimestamps';
type History = { values: number[]; timestamps: string[] };

export class UixPlatformMetrics extends PlatformMetrics {
  private _latestSystemInfo?: ServerSystemInfoDto;
  private _latestIntegrations?: ServerIntegrationDto[];
  private _integrationsKey?: string;
  private _statusSocket?: StatusSocket;
  private _childBridgesStatusSocket?: ChildBridgesStatusSocket;

  private _mainBridge?: MainBridge;
  private _mainBridgeSeenUp = false;
  private _childBridges?: ChildBridge[];
  private _bridgesKey?: string;
  private _bridgeEvents: ServerBridgeEventDto[] = [];
  private readonly _recordedBridges = new Map<string, string>();

  private _latestStatus?: Omit<ServerSystemStatusDto, HistoryKeys>;
  private readonly _cpuLoadHistory: History = { values: [], timestamps: [] };
  private readonly _cpuTemperatureHistory: History = { values: [], timestamps: [] };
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

    const session = this._session;
    this._statusSocket = this._ui.getStatusSocket();
    this._statusSocket.on('homebridge-status', this._onHomebridgeStatusUpdate);
    this._statusSocket.on('connect_error', this._onHomebridgeStatusSocketConnectionError);
    this._watch(this._statusSocket, session, 'Homebridge status', async (socket) => {
      socket.emit('monitor-server-status');
      this._onHomebridgeStatusUpdate(await socket.emitWithAck('get-homebridge-status'));
    });

    this._childBridgesStatusSocket = this._ui.getChildBridgesStatusSocket();
    this._childBridgesStatusSocket.on('child-bridge-status-update', this._onChildBridgesSingleStatusUpdate);
    this._childBridgesStatusSocket.on('connect_error', this._onChildBridgesStatusSocketConnectionError);
    this._watch(this._childBridgesStatusSocket, session, 'Child bridges status', async (socket) => {
      socket.emit('monitor-child-bridge-status');
      this._onChildBridgesStatusUpdate(await socket.emitWithAck('get-homebridge-child-bridge-status'));
    });

    await this._pollSystemStatus().catch((err) => this._log.debug(`Initial system status not received: ${String(err)}`));
    await this._pollSystemInfo().catch((err) => this._log.debug(`Initial system info not received: ${String(err)}`));
    await this._pollIntegrations().catch((err) => this._log.debug(`Initial integrations not received: ${String(err)}`));
    this._timers = [
      this._every(STATUS_POLL_INTERVAL_MS, 'System status', () => this._pollSystemStatus()),
      this._every(SYSTEM_INFO_POLL_INTERVAL_MS, 'System info', async () => await this._pollSystemInfo()),
      this._every(INTEGRATIONS_POLL_INTERVAL_MS, 'Integrations', () => this._pollIntegrations()),
    ];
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

    for (const history of [this._cpuLoadHistory, this._cpuTemperatureHistory, this._memoryHistory]) {
      history.values.length = 0;
      history.timestamps.length = 0;
    }

    this._statusSocket?.disconnect();
    this._childBridgesStatusSocket?.disconnect();
    this._statusSocket = undefined;
    this._childBridgesStatusSocket = undefined;
    this._mainBridge = undefined;
    this._mainBridgeSeenUp = false;
    this._childBridges = undefined;
    this._bridgesKey = undefined;
    this._bridgeEvents = [];
    this._recordedBridges.clear();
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

  get bridgeEvents(): ServerBridgeEventDto[] {
    return [...this._bridgeEvents];
  }

  acknowledgeBridgeEvents(lastId: string): void {
    this._bridgeEvents.splice(0, this._bridgeEvents.findIndex((event) => event.id === lastId) + 1);
  }

  clearBridgeEvents(): void {
    this._bridgeEvents = [];
  }

  /** Marks every bridge as down on a full shutdown, otherwise only this plugin's own child bridge. */
  async bridgesAtShutdown(): Promise<ServerBridgeDto[]> {
    const known = this._toBridgeDtos();
    if (known.length === 0) {
      return [];
    }

    // Homebridge removes _bridge from a child bridge's config, so only the pid tells which bridge this is.
    const own = known.find((bridge) => bridge.type === ServerBridgeDtoType.CHILD && bridge.pid === process.pid);
    const fullShutdown = await this._waitForFullShutdown();
    this._log.debug(`Reporting shutdown of ${fullShutdown ? 'all bridges' : 'this child bridge'}.`);

    const bridges = this._toBridgeDtos().map((bridge) => (
      fullShutdown || bridge.username === own?.username ? { ...bridge, status: ServerBridgeDtoStatus.DOWN } : bridge
    ));
    this._recordBridgeEvents(bridges);
    return bridges;
  }

  /**
   * The main bridge sends down right after signalling its child bridges. Under hb-service the UI and Homebridge
   * stop together, so a UI socket that is gone means the same, and it may drop before this process gets SIGTERM.
   * Called once at shutdown: the listeners go with the sockets.
   */
  private _waitForFullShutdown(): Promise<boolean> {
    const socket = this._statusSocket;
    // Without hb-service the UI reports down all along, so down only counts after the main bridge was seen up.
    const mainBridgeWentDown = () => this._mainBridgeSeenUp && this._mainBridge?.status === 'down';
    if (!socket?.connected || mainBridgeWentDown()) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      socket.on('homebridge-status', () => {
        if (mainBridgeWentDown()) {
          resolve(true);
        }
      });
      socket.on('disconnect', () => resolve(true));
      setTimeout(() => resolve(false), FULL_SHUTDOWN_WAIT_MS).unref();
    });
  }

  /**
   * Subscribes on every connect: a reconnect lands on a fresh server-side socket without our subscription.
   * The UI drops sockets whose token fails its check ('io server disconnect'), which socket.io never retries itself.
   */
  private _watch<S extends Socket>(
    socket: S,
    session: number,
    what: string,
    subscribe: (socket: S) => Promise<void>,
  ): void {
    const backoff = new Backoff(SOCKET_RECONNECT_INITIAL_MS, SOCKET_RECONNECT_MAX_MS);
    // Only reserved lifecycle events here, which both socket types share.
    const lifecycle: Socket = socket;
    lifecycle.on('connect', () => {
      backoff.reset();
      // emitWithAck rejects when stop() disconnects mid-snapshot; unhandled, that would kill the Homebridge process.
      subscribe(socket).catch((err) => this._log.debug(`${what} snapshot not received: ${String(err)}`));
    });
    lifecycle.on('disconnect', (reason) => {
      if (reason !== 'io server disconnect' || session !== this._session) {
        return;
      }
      const delay = backoff.next();
      this._log.debug(`${what} socket closed by the UI, reconnecting in ${delay} ms`);
      setTimeout(() => {
        if (session === this._session) {
          socket.connect();
        }
      }, delay).unref();
    });
    socket.connect();
  }

  private readonly _onHomebridgeStatusSocketConnectionError = (err: Error): void => {
    this._log.error(`Homebridge status socket connection error: ${err.message}`);
  };

  private readonly _onChildBridgesStatusSocketConnectionError = (err: Error): void => {
    this._log.error(`Child bridges status socket connection error: ${err.message}`);
  };

  private readonly _onHomebridgeStatusUpdate = (status: MainBridge): void => {
    this._mainBridge = status;
    this._mainBridgeSeenUp ||= status.status !== 'down';
    this._checkBridgesChanged();
  };

  /**
   * Update one child bridge in the list, or add it if not present. The UI sends a full list on connect, then single updates.
   * @param bridgeUpdate
   */
  private readonly _onChildBridgesSingleStatusUpdate = (bridgeUpdate: ChildBridge): void => {
    const existingIndex = this._childBridges?.findIndex((bridge) => bridge.username === bridgeUpdate.username);
    if (existingIndex !== undefined && existingIndex >= 0 && this._childBridges) {
      this._childBridges[existingIndex] = bridgeUpdate;
    } else {
      this._childBridges = [...(this._childBridges ?? []), bridgeUpdate];
    }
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
    const bridges = this._toBridgeDtos();
    this._recordBridgeEvents(bridges);
    const key = JSON.stringify(bridges);
    const changed = this._bridgesKey !== undefined && key !== this._bridgesKey;
    this._bridgesKey = key;
    if (changed) {
      this._onBridgesChange();
    }
  }

  /** Appends one event per bridge whose state differs from the last recorded one, the first snapshot included. */
  private _recordBridgeEvents(bridges: ServerBridgeDto[]): void {
    const at = new Date().toISOString();
    for (const { username, status, manuallyStopped, pid } of bridges) {
      const key = JSON.stringify([status, manuallyStopped, pid ?? null]);
      if (this._recordedBridges.get(username) === key) {
        continue;
      }
      this._recordedBridges.set(username, key);
      this._bridgeEvents.push({ id: randomUUID(), at, username, status, manuallyStopped, pid: pid ?? null });
    }
    this._bridgeEvents.splice(0, this._bridgeEvents.length - MAX_BRIDGE_EVENTS_PER_REPORT);
  }

  private _toBridgeDtos(): ServerBridgeDto[] {
    const bridges: Bridge[] = (this._childBridges ?? []).map((child) => ({ ...child, type: 'child' }));
    if (this._mainBridge) {
      bridges.push({
        ...this._mainBridge,
        type: 'main',
        name: this._ui.bridgeConfig.name,
        username: this._ui.bridgeConfig.username,
        manuallyStopped: false,
        pid: this._childBridges?.some((child) => child.pid === process.pid) ? process.ppid : process.pid,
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
        pid: bridge.pid,
      } as ServerBridgeDto))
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
      cpuUsageHistory: [...this._cpuLoadHistory.values],
      cpuUsageHistoryTimestamps: [...this._cpuLoadHistory.timestamps],
      cpuTemperatureHistory: [...this._cpuTemperatureHistory.values],
      cpuTemperatureHistoryTimestamps: [...this._cpuTemperatureHistory.timestamps],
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
    const cpuTemperature = cpuStatus.data.cpuTemperature?.main ?? null;
    const mem = ramStatus.data.mem;
    const memoryUsage = mem && mem.total > 0
      ? mem.active / mem.total
      : null;
    const uptime = UixPlatformUi.uptimeToIsoStrings(uptimeStatus.data);

    const now = new Date().toISOString();
    UixPlatformMetrics._recordHistory(this._cpuLoadHistory, cpuUsage, now);
    UixPlatformMetrics._recordHistory(this._memoryHistory, memoryUsage, now);
    UixPlatformMetrics._recordHistory(this._cpuTemperatureHistory, cpuTemperature, now);

    this._latestStatus = {
      cpuUsage: cpuUsage,
      cpuTemperature: cpuTemperature,
      cpuTemperatureUnit: 'CELSIUS',
      memoryTotalMb: mem ? mem.total / BYTES_PER_MB : undefined,
      memoryFreeMb: mem ? mem.free / BYTES_PER_MB : undefined,
      memoryUsedMb: mem ? mem.used / BYTES_PER_MB : undefined,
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

    this._ui.reloadConfig();
    const showBetasFor = new Set(this._ui.platformConfig?.plugins?.showBetasFor ?? []);

    this._latestIntegrations = plugins.data.concat(homebridgePlugin.data).map((plugin) => ({
      packageName: plugin.name,
      disabled: plugin.disabled || false,
      globalInstall: plugin.globalInstall,
      installedVersion: plugin.installedVersion,
      private: plugin.private,
      publicPackage: plugin.publicPackage,
      updateTag: plugin.updateTag,
      preferBetas: showBetasFor.has(plugin.name),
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