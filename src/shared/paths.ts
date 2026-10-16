import path from 'node:path';
import { STORAGE_DIR_NAME } from '../settings.js';

export interface StoragePaths {
  dir: string;
  /** Tokens. Written and read by the platform only. */
  credentials: string;
}

export function resolvePaths(storagePath: string): StoragePaths {
  const dir = path.join(storagePath, STORAGE_DIR_NAME);
  return {
    dir,
    credentials: path.join(dir, 'credentials.json'),
  };
}
