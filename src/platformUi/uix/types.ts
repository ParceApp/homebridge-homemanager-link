import { Socket } from 'socket.io-client';

export type UixConfig = {
  bridge: UixBridgeConfig;
  platforms?: UixPlatformConfig[];
  homemanager?: {
    serverId?: string;
  }
}

export type UixPlatformConfig = {
  platform: string;
  host?: string;
  port?: number;
  ssl?: { key?: string; cert?: string; pfx?: string; selfSigned?: boolean };
  plugins?: UixPlatformPluginConfig;
};

export type UixPlatformPluginConfig = {
  showBetasFor?: string[];
}

export type UixBridgeConfig = {
  name: string,
  username: string;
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
  pid?: number;
}

export type MainBridge = {
  status: 'ok' | 'pending' | 'down';
  paired?: boolean | null;
}

/** A main or child bridge in one shape; see UixPlatformUi.toBridge for the main bridge. */
export type Bridge = Pick<ChildBridge, 'status' | 'username' | 'name' | 'paired' | 'manuallyStopped' | 'pid'> & {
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
  // Returns either all child bridges or a single child bridge,
  'child-bridge-status-update': (bridges: ChildBridge) => void;
}

export type ChildBridgesClientToServerEvents = {
  // This can only be used with emit Ack
  'get-homebridge-child-bridge-status': () => void;
  // This does not return a status update right away, but the server will send a status update when it has one.
  'monitor-child-bridge-status': () => void;
}

export type ChildBridgesStatusSocket = Socket<ChildBridgesServerToClientEvents, ChildBridgesClientToServerEvents>;