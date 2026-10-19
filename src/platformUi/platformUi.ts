import { UixPlatformUi } from './uixPlatformUi.js';
import { ServerSystemInfoDtoPlatformKind } from '../services/api/_gen/homemanagerCloudAPI.js';

export type PlatformKind = NonNullable<ServerSystemInfoDtoPlatformKind>;

export type PlatformUiEndpoint = {
  /** e.g. http://127.0.0.1:8581 */
  baseUrl: string;
  /** False when the UI serves https with a self-signed certificate. */
  rejectUnauthorized: boolean;
};

/**
 * Access to the local management UI (Homebridge UI, HOOBS, ...) the plugin runs alongside.
 */
export interface PlatformUi {
  readonly kind: PlatformKind;
  readonly endpoint: PlatformUiEndpoint;
  /** Value for `Authorization: Bearer ...`. Implementations cache and renew it. */
  getServiceToken(): Promise<string>;
}

/**
 * Detects the management UI of this install; undefined if none is usable.
 */
export function resolvePlatformUi(storagePath: string): PlatformUi | undefined {
  return UixPlatformUi.fromStoragePath(storagePath);
}
