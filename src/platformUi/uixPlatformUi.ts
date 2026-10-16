import { createHash } from 'node:crypto';
import path from 'node:path';
import type { PlatformUi, PlatformUiEndpoint } from './platformUi.js';
import { readJson } from '../shared/fileStore.js';
import { signJwtHs256 } from '../util/jwt.js';
import { PLUGIN_NAME } from '../settings.js';

type UixConfigBlock = {
  platform: string;
  host?: string;
  port?: number;
  ssl?: { key?: string; cert?: string; pfx?: string; selfSigned?: boolean };
};

/** The UI caps service tokens at 300 seconds; stay well inside that. */
const TOKEN_TTL_SECONDS = 60;
const TOKEN_RENEW_BEFORE_SECONDS = 30;

/** Mirrors how the UI itself picks protocol, bind address and port. */
function resolveEndpoint(ui: UixConfigBlock): PlatformUiEndpoint {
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
  ) {}

  static fromStoragePath(storagePath: string): UixPlatformUi | undefined {
    const config = readJson<{ platforms?: UixConfigBlock[] }>(path.join(storagePath, 'config.json'));
    const ui = config.kind === 'ok' && Array.isArray(config.data.platforms)
      ? config.data.platforms.find((p) => p?.platform === 'config')
      : undefined;
    const secrets = readJson<{ secretKey?: string }>(path.join(storagePath, '.uix-secrets'));
    const secretKey = secrets.kind === 'ok' ? secrets.data.secretKey : undefined;
    if (!ui || typeof secretKey !== 'string' || secretKey === '') {
      return undefined;
    }
    return new UixPlatformUi(resolveEndpoint(ui), secretKey);
  }

  async getServiceToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (this._token && this._tokenExp - now > TOKEN_RENEW_BEFORE_SECONDS) {
      return this._token;
    }
    this._tokenExp = now + TOKEN_TTL_SECONDS;
    // The `service` claim tells the UI this is a program, so it skips the user lookup in auth.json.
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
}
