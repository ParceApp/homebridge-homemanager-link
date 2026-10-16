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
 * Directory (inside the Homebridge storage path) holding credentials and the link socket.
 */
export const STORAGE_DIR_NAME = 'homemanager';

/** Timeout for every request to the Homemanager Cloud API. */
export const HTTP_TIMEOUT_MS = 15_000;

/**
 * How long the UI server waits for the platform to answer a link request. Worst case: waiting for an
 * in-flight refresh + the claim itself (2 x HTTP_TIMEOUT_MS).
 */
export const UI_RESPONSE_TIMEOUT_MS = 35_000;

/** A platform that does not accept the UI server's connection within this time is treated as not running. */
export const LINK_CONNECT_TIMEOUT_MS = 1_000;

/** Largest message either side of the link socket accepts. */
export const LINK_FRAME_BYTES = 64 * 1024;
