/**
 * Sesson workers only run as long a valid Homemanager Cloud session exists and the server is linked.
 * Start is called when the link is established, and stop is called when the link is removed or relink is required.
 */
export interface ISessionWorker {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** The plugin is about to exit. Best effort; must not reject. */
  beforeShutdown(): Promise<void>;
}
