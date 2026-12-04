import { createHash } from 'node:crypto';
import path from 'node:path';
import type { PlatformUi, PlatformUiEndpoint } from '../platformUi.ts';
import { readJson } from '../../shared/fileStore.ts';
import { signJwtHs256 } from '../../util/jwt.ts';
import { PLUGIN_NAME } from '../../settings.ts';
import axios from 'axios';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import timezone from 'dayjs/plugin/timezone.js';
import { io, type ManagerOptions, type SocketOptions } from 'socket.io-client';
import { Agent } from 'node:https';
import {
  ChildBridgesStatusSocket,
  CpuStatus,
  Integration,
  NodeJsStatus,
  RamStatus,
  ServerInformationStatus,
  StatusSocket,
  UixBridgeConfig,
  UixConfig,
  UixPlatformConfig,
  UptimeStatus,
} from './types.ts';

dayjs.extend(utc);
dayjs.extend(timezone);

/** The UI caps service tokens at 300 seconds; stay well inside that. */
const TOKEN_TTL_SECONDS = 60;
const TOKEN_RENEW_BEFORE_SECONDS = 30;

/** Mirrors how the UI itself picks protocol, bind address and port. */
function resolveEndpoint(ui: UixPlatformConfig): PlatformUiEndpoint {
  const ssl = Boolean(ui.ssl?.key || ui.ssl?.pfx || ui.ssl?.selfSigned);
  const bindHost = ui.host?.trim();

  // Bound to all interfaces: loopback reaches it. 127.0.0.1 avoids `localhost` resolving to ::1 on IPv4-only binds.
  const host = !bindHost || bindHost === '0.0.0.0' || bindHost === '::' ? '127.0.0.1' : bindHost;
  const port = ui.port || Number.parseInt(process.env.HOMEBRIDGE_CONFIG_UI_PORT ?? '', 10) || 8080;
  return {
    baseUrl: `${ssl ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${port}`,
    rejectUnauthorized: !ssl,
  };
}

/**
 * Platform UI adapter for homebridge-config-ui-x.
 * Authenticates with a service token signed with the UI's own secret.
 */
export class UixPlatformUi implements PlatformUi {
  readonly kind = 'UIX';
  private _token?: string;
  private _tokenExp = 0;
  private _platformConfig?: UixPlatformConfig;
  private readonly _httpsAgent: Agent;

  private constructor(
    readonly endpoint: PlatformUiEndpoint,
    private readonly _secretKey: string,
    private _config: UixConfig,
    private readonly _configPath: string,
  ) {
    this._httpsAgent = new Agent({ rejectUnauthorized: endpoint.rejectUnauthorized });
  }

  static fromStoragePath(storagePath: string): UixPlatformUi | undefined {
    const config = this.loadConfig(storagePath);
    if (!config) {
      return undefined;
    }

    const ui = Array.isArray(config.platforms)
      ? config.platforms.find((p) => p?.platform === 'config')
      : undefined;
    const secrets = readJson<{ secretKey?: string }>(path.join(storagePath, '.uix-secrets'));
    const secretKey = secrets.kind === 'ok' ? secrets.data.secretKey : undefined;

    if (!ui || typeof secretKey !== 'string' || secretKey === '' || !config.bridge) {
      return undefined;
    }
    return new UixPlatformUi(resolveEndpoint(ui), secretKey, config, storagePath);
  }

  private static loadConfig(storagePath: string): UixConfig | undefined {
    const config = readJson<UixConfig>(path.join(storagePath, 'config.json'));
    if (config.kind !== 'ok') {
      return undefined;
    }

    return config.data;
  }

  get bridgeConfig(): UixBridgeConfig {
    return this._config.bridge;
  }

  get platformConfig(): UixPlatformConfig | undefined {
    return this._platformConfig ??= this.findPlatformConfig();
  }

  reloadConfig(): void {
    const config = UixPlatformUi.loadConfig(this._configPath);
    if (!config) {
      throw new Error('Failed to reload UI config');
    }
    this._config = config;
    this._platformConfig = this.findPlatformConfig();
  }

  private findPlatformConfig(): UixPlatformConfig | undefined {
    return Array.isArray(this._config.platforms)
      ? this._config.platforms.find((p) => p?.platform === 'config')
      : undefined;
  }

  /**
   * Returns a JWT signed with the UI's secret key, which the UI accepts as a service token.
   * Caches it until it is about to expire.
   */
  async getServiceToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (this._token && this._tokenExp - now > TOKEN_RENEW_BEFORE_SECONDS) {
      return this._token;
    }
    this._tokenExp = now + TOKEN_TTL_SECONDS;
    this._token = signJwtHs256({
      username: PLUGIN_NAME,
      name: PLUGIN_NAME,
      service: PLUGIN_NAME,
      admin: true,
      instanceId: createHash('sha256').update(this._secretKey).digest('hex'),
      iat: now,
      exp: this._tokenExp,
    }, this._secretKey);
    return this._token;
  }

  getHomemanagerServerId(): string | undefined {
    return this._config.homemanager?.serverId;
  }

  getCpuStatus() {
    return this._getRequest<CpuStatus>('/api/status/cpu');
  }

  getRamStatus() {
    return this._getRequest<RamStatus>('/api/status/ram');
  }

  getUptimeStatus() {
    return this._getRequest<UptimeStatus>('/api/status/uptime');
  }

  getServerInformation() {
    return this._getRequest<ServerInformationStatus>('/api/status/server-information');
  }

  getNodeJs() {
    return this._getRequest<NodeJsStatus>('/api/status/nodejs');
  }

  getHomebridgeVersion() {
    return this._getRequest<Integration>('/api/status/homebridge-version');
  }

  getPlugins() {
    return this._getRequest<Integration[]>('/api/plugins');
  }

  getStatusSocket(): StatusSocket {
    return io(`${this.endpoint.baseUrl}/status`, this._socketOptions());
  }

  getChildBridgesStatusSocket(): ChildBridgesStatusSocket {
    return io(`${this.endpoint.baseUrl}/child-bridges`, this._socketOptions());
  }

  private async _getRequest<T>(apiPath: string) {
    return axios.get<T>(`${this.endpoint.baseUrl}${apiPath}`, {
      headers: { Authorization: `Bearer ${await this.getServiceToken()}` },
      httpsAgent: this._httpsAgent,
    });
  }

  /** The UI checks the handshake token on every message, so each (re)connect must carry a fresh one, not a URL-baked one. */
  private _socketOptions(): Partial<ManagerOptions & SocketOptions> {
    return {
      autoConnect: false,
      rejectUnauthorized: this.endpoint.rejectUnauthorized,
      auth: (cb) => {
        this.getServiceToken().then((token) => cb({ token }), () => cb({}));
      },
    };
  }

  static uptimeToIsoStrings(uptime: UptimeStatus): { systemUpSince: string; processUpSince: string } | undefined {
    if (!uptime.time) {
      return;
    }

    const systemUptimeSince = dayjs()
      .subtract(uptime.time.uptime, 'second')
      .tz(uptime.time.timezoneName)
      .format('YYYY-MM-DDTHH:mm:ss.SSSZ');

    const processUptimeSince = dayjs()
      .subtract(uptime.processUptime, 'second')
      .tz(uptime.time.timezoneName)
      .format('YYYY-MM-DDTHH:mm:ss.SSSZ');

    return {
      systemUpSince: systemUptimeSince,
      processUpSince: processUptimeSince,
    };
  }
}
