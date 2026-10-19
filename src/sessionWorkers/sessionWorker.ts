/**
 * Background work that runs only while a Link exists. HomemanagerCore starts it when the Link comes into
 * existence and stops it on Unlink or when Relink is required. Work that must always run is a service instead.
 */
export interface ISessionWorker {
  start(): Promise<void>;
  stop(): Promise<void>;
}
