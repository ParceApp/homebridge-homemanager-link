import path from 'node:path';
import { STORAGE_DIR_NAME } from '../settings.js';

export interface StoragePaths {
  dir: string;
  /** Tokens. Written and read by the platform only. */
  credentials: string;
  /** Public link state. Written by the platform, read by the UI server. */
  status: string;
  /** Pending link requests. Written by the UI server, consumed by the platform. */
  requests: string;
}

export function resolvePaths(storagePath: string): StoragePaths {
  const dir = path.join(storagePath, STORAGE_DIR_NAME);
  return {
    dir,
    credentials: path.join(dir, 'credentials.json'),
    status: path.join(dir, 'status.json'),
    requests: path.join(dir, 'requests'),
  };
}
