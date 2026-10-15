/**
 * This is the name of the platform that users will use to register the plugin in the Homebridge config.json
 */
export const PLATFORM_NAME = 'Homemanager';

/**
 * This must match the name of your plugin as defined the package.json `name` property
 */
export const PLUGIN_NAME = 'homebridge-homemanager-link';

/**
 * Production Homemanager Cloud API. Plain http is only accepted for loopback hosts (local development).
 */
export const DEFAULT_API_BASE_URL = 'https://api.homemanager-app.de/v1';

/**
 * Directory (inside the Homebridge storage path) holding credentials, status and pending link requests.
 */
export const STORAGE_DIR_NAME = 'homemanager';

/** Timeout for every request to the Homemanager Cloud API. */
export const HTTP_TIMEOUT_MS = 15_000;

/** Link requests older than this are discarded unprocessed so registration tokens never linger on disk. */
export const REQUEST_TTL_MS = 2 * 60_000;

/**
 * How long the UI server waits for the platform to answer a link request. Worst case: request pickup
 * by polling (POLL_INTERVAL_MS) + waiting for an in-flight refresh + the claim itself (2 x HTTP_TIMEOUT_MS).
 */
export const UI_RESPONSE_TIMEOUT_MS = 40_000;

/** Interval at which the platform refreshes the heartbeat in status.json. */
export const STATUS_HEARTBEAT_MS = 30_000;

/** A status.json heartbeat older than this means the platform is not running. */
export const STATUS_STALE_MS = 90_000;

/** Fallback polling interval for environments where fs.watch is unreliable (Docker volumes, network shares). */
export const POLL_INTERVAL_MS = 5_000;
