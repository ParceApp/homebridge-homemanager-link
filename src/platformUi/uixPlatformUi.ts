import { createHash } from 'node:crypto';
import path from 'node:path';
import type { PlatformUi, PlatformUiEndpoint } from './platformUi.js';
import { readJson } from '../shared/fileStore.js';
import { signJwtHs256 } from '../util/jwt.js';
import { PLUGIN_NAME } from '../settings.js';
import axios from 'axios';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import timezone from 'dayjs/plugin/timezone.js';
import { io } from 'socket.io-client';
import { Socket } from 'socket.io-client';

dayjs.extend(utc);
dayjs.extend(timezone);

type UixConfig = {
  bridge: UixBridgeConfig;
  platforms?: UixPlatformConfig[];
}

type UixPlatformConfig = {
  platform: string;
  host?: string;
  port?: number;
  ssl?: { key?: string; cert?: string; pfx?: string; selfSigned?: boolean };
};

type UixBridgeConfig = {
  name: string,
  username: string;
}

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

export type CpuStatus = {
  cpuTemperature: {
    main: null | undefined | number,
  },
  currentLoad: number | null | undefined;
}

export type RamStatus = {
  mem: {
    total: number,
    free: number,
    used: number,
    active: number,
  } | null | undefined;
}

export type UptimeStatus = {
  time: {
    current: number;
    /** Uptime in seconds. */
    uptime: number;
    timezone: string;
    timezoneName: string;
  } | null | undefined;
  /** Uptime in seconds. */
  processUptime: number;
}

export type ServerInformationStatus = {
  nodeVersion: string;
  glibcVersion: string | null | undefined;
}

export type NodeJsStatus = {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
}

export type Integration = {
  name: string;
  displayName: string;
  private: boolean;
  disabled?: boolean;
  publicPackage: boolean;
  globalInstall: boolean;
  installedVersion: string;
  installPath?: string;
  updateTag?: string | null;
}

export type ChildBridge = {
  status: 'ok' | 'pending' | 'down';
  username: string;
  name: string;
  plugin: string;
  identifier: string;
  manuallyStopped: boolean;
  paired?: boolean | null;
}

export type MainBridge = {
  status: 'ok' | 'pending' | 'down';
  paired?: boolean | null;
}

/** A main or child bridge in one shape; see UixPlatformUi.toBridge for the main bridge. */
export type Bridge = Pick<ChildBridge, 'status' | 'username' | 'name' | 'paired' | 'manuallyStopped'> & {
  type: 'main' | 'child';
  plugin?: string;
}

export type StatusServerToClientEvents = {
  'homebridge-status': (bridges: MainBridge) => void;
}

export type StatusBridgesClientToServerEvents = {
  // This can only be used with emit Ack
  'get-homebridge-status': () => void;
  // This does not return a status update right away, but the server will send a status update when it has one.
  'monitor-server-status': () => void;
}

export type StatusSocket = Socket<StatusServerToClientEvents, StatusBridgesClientToServerEvents>;

export type ChildBridgesServerToClientEvents = {
  'child-bridge-status-update': (bridges: ChildBridge[]) => void;
}

export type ChildBridgesClientToServerEvents = {
  // This can only be used with emit Ack
  'get-homebridge-child-bridge-status': () => void;
  // This does not return a status update right away, but the server will send a status update when it has one.
  'monitor-child-bridge-status': () => void;
}

export type ChildBridgesStatusSocket = Socket<ChildBridgesServerToClientEvents, ChildBridgesClientToServerEvents>;

/**
 * homebridge-config-ui-x. Authenticates with a service token signed with the UI's own secret,
 * which is readable because the plugin runs on the same host as the same user.
 */
export class UixPlatformUi implements PlatformUi {
  readonly kind = 'UIX';
  private _token?: string;
  private _tokenExp = 0;

  private constructor(
    readonly endpoint: PlatformUiEndpoint,
    // shortcut: a secret rotated while Homebridge runs needs a restart
    private readonly _secretKey: string,
    private readonly _bridgeConfig: UixBridgeConfig,
  ) {}

  static fromStoragePath(storagePath: string): UixPlatformUi | undefined {
    const config = readJson<UixConfig>(path.join(storagePath, 'config.json'));
    if (config.kind !== 'ok') {
      return undefined;
    }
    const ui = config.kind === 'ok' && Array.isArray(config.data.platforms)
      ? config.data.platforms.find((p) => p?.platform === 'config')
      : undefined;
    const secrets = readJson<{ secretKey?: string }>(path.join(storagePath, '.uix-secrets'));
    const secretKey = secrets.kind === 'ok' ? secrets.data.secretKey : undefined;
    if (!ui || typeof secretKey !== 'string' || secretKey === '' || !config.data.bridge) {
      return undefined;
    }
    return new UixPlatformUi(resolveEndpoint(ui), secretKey, config.data.bridge);
  }

  get bridgeConfig(): UixBridgeConfig {
    return this._bridgeConfig;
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

  async getCpuStatus() {
    return axios.get<CpuStatus>(`${this.endpoint.baseUrl}/api/status/cpu`, {
      headers: {
        Authorization: `Bearer ${await this.getServiceToken()}`,
      },
    });
  }

  async getRamStatus() {
    return axios.get<RamStatus>(`${this.endpoint.baseUrl}/api/status/ram`, {
      headers: {
        Authorization: `Bearer ${await this.getServiceToken()}`,
      },
    });
  }

  async getUptimeStatus() {
    return axios.get<UptimeStatus>(`${this.endpoint.baseUrl}/api/status/uptime`, {
      headers: {
        Authorization: `Bearer ${await this.getServiceToken()}`,
      },
    });
  }

  async getServerInformation() {
    return axios.get<ServerInformationStatus>(`${this.endpoint.baseUrl}/api/status/server-information`, {
      headers: {
        Authorization: `Bearer ${await this.getServiceToken()}`,
      },
    });
  }

  async getNodeJs() {
    return axios.get<NodeJsStatus>(`${this.endpoint.baseUrl}/api/status/nodejs`, {
      headers: {
        Authorization: `Bearer ${await this.getServiceToken()}`,
      },
    });
  }

  async getHomebridgeVersion() {
    return axios.get<Integration >(`${this.endpoint.baseUrl}/api/status/homebridge-version`, {
      headers: {
        Authorization: `Bearer ${await this.getServiceToken()}`,
      },
    });
  }

  async getPlugins() {
    return axios.get<Integration[]>(`${this.endpoint.baseUrl}/api/plugins`, {
      headers: {
        Authorization: `Bearer ${await this.getServiceToken()}`,
      },
    });
  }

  async getChildBridges() {
    return axios.get<ChildBridge[]>(`${this.endpoint.baseUrl}/api/status/homebridge/child-bridges`, {
      headers: {
        Authorization: `Bearer ${await this.getServiceToken()}`,
      },
    });
  }

  async getStatusSocket(): Promise<StatusSocket> {
    return io(`${this.endpoint.baseUrl}/status?token=${await this.getServiceToken()}`, {
      autoConnect: false,
    });
  }

  async getChildBridgesStatusSocket(): Promise<ChildBridgesStatusSocket> {
    return io(`${this.endpoint.baseUrl}/child-bridges?token=${await this.getServiceToken()}`, {
      autoConnect: false,
    });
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
