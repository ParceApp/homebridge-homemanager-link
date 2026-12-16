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
export const DEFAULT_API_BASE_URL = 'https://api.homemanager-app.de';

/**
 * Directory (inside the Homebridge storage path) holding credentials and the IPC socket.
 */
export const STORAGE_DIR_NAME = 'homemanager';

/** Timeout for every request to the Homemanager Cloud API. */
export const HTTP_TIMEOUT_MS = 15_000;

/** Timeout for the shutdown report: with FULL_SHUTDOWN_WAIT_MS, this stays inside Homebridge's force-exit 5 seconds after SIGTERM. */
export const SHUTDOWN_REPORT_TIMEOUT_MS = 3_000;

/** How long a child bridge waits at shutdown to learn whether the whole Homebridge is going down. */
export const FULL_SHUTDOWN_WAIT_MS = 1_000;

/** First retry delay after a failed background request (token refresh, metrics); doubles per failure. */
export const RETRY_INITIAL_MS = 30_000;

/** Upper bound for the retry delay of background requests. */
export const RETRY_MAX_MS = 2 * 60_000;

/**
 * How long the UI server waits for the platform to answer an IPC request. Worst case: waiting for an
 * in-flight refresh + the claim itself (2 x HTTP_TIMEOUT_MS).
 */
export const UI_RESPONSE_TIMEOUT_MS = 35_000;

/** How often the UI server checks the platform's status while a settings session is open; changes are pushed. */
export const UI_STATUS_POLL_MS = 2_000;

/** A platform that does not accept the UI server's connection within this time is treated as not running. */
export const IPC_CONNECT_TIMEOUT_MS = 1_000;

/** Largest message either side of the IPC socket accepts. */
export const IPC_FRAME_BYTES = 64 * 1024;

/** Bridge state changes within this window are sent as one event report (a restart is down, pending, ok). */
export const BRIDGE_EVENT_DEBOUNCE_MS = 2_000;
