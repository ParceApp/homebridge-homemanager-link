import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type ReadResult<T> =
  | { kind: 'missing' }
  | { kind: 'ok'; data: T }
  | { kind: 'error'; error: Error };

/**
 * Reads and parses a JSON file. A missing file is distinguished from an unreadable or corrupt one,
 * so callers never mistake a broken credentials file for "not paired".
 */
export function readJson<T>(filePath: string): ReadResult<T> {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'missing' };
    }
    return { kind: 'error', error: err as Error };
  }
  try {
    return { kind: 'ok', data: JSON.parse(raw) as T };
  } catch (err) {
    return { kind: 'error', error: err as Error };
  }
}

export function ensureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
}

/**
 * Writes JSON with owner-only permissions via temp file + rename, so readers in other processes
 * never observe a partially written file.
 */
export function writeJsonAtomic(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const tempPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tempPath, 0o600);
    } catch {
      // Ignore chmod failures on filesystems not supporting POSIX permissions
    }
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    fs.rmSync(tempPath, { force: true });
    throw err;
  }
}

export function removeFile(filePath: string): void {
  fs.rmSync(filePath, { force: true });
}
