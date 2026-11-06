/**
 * Background work that runs only while a Link exists. HomemanagerCore starts it when the Link comes into
 * existence and stops it on Unlink or when Relink is required.
 */
export interface ISessionWorker {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** The plugin is about to exit. Best effort; must not reject. */
  beforeShutdown(): Promise<void>;
}
