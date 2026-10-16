import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { LINK_FRAME_BYTES } from '../settings.js';
import { resolvePaths } from './paths.js';

/** Mode of a link socket on disk: only the Homebridge user may connect. */
export const LINK_SOCKET_MODE = 0o600;

/** sun_path size including the terminating NUL; longer socket paths fail with EINVAL. */
const SUN_PATH_BYTES: Partial<Record<NodeJS.Platform, number>> = { darwin: 104, freebsd: 104, openbsd: 104, linux: 108 };

export interface LinkEndpoint {
  path: string;
  /** Windows named pipe: no file system entry, nothing to chmod or unlink. */
  pipe: boolean;
  /** Lives in a directory other local users can write to, so an existing entry must be proven ours before use. */
  shared: boolean;
}

/**
 * Addresses of the link socket, in the order the platform tries to listen and the UI server tries to connect.
 * Both processes derive them from the same storage path, so they always agree without a rendezvous file.
 */
export function linkEndpoints(
  storagePath: string,
  platform: NodeJS.Platform = process.platform,
  tmpDir: string = os.tmpdir(),
): LinkEndpoint[] {
  const scope = createHash('sha256').update(storagePath).digest('hex').slice(0, 16);
  if (platform === 'win32') {
    return [{ path: `\\\\.\\pipe\\homemanager-${scope}`, pipe: true, shared: false }];
  }
  const endpoints: LinkEndpoint[] = [];
  const preferred = path.posix.join(resolvePaths(storagePath).dir, 'link.sock');
  if (Buffer.byteLength(preferred) + 1 <= (SUN_PATH_BYTES[platform] ?? 104)) {
    endpoints.push({ path: preferred, pipe: false, shared: false });
  }
  // Also covers storage paths on file systems that cannot hold sockets (some Docker bind mounts, network shares).
  endpoints.push({ path: path.posix.join(tmpDir, `homemanager-${scope}.sock`), pipe: false, shared: true });
  return endpoints;
}

/** Whether an existing entry is an owner-only socket of this user, i.e. not planted by someone else. */
export function ownedSocket(socketPath: string): boolean {
  try {
    const entry = fs.lstatSync(socketPath);
    return entry.isSocket() && entry.uid === process.getuid?.() && (entry.mode & 0o777) === LINK_SOCKET_MODE;
  } catch {
    return false;
  }
}

export function connectTo(socketPath: string, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(Object.assign(new Error(`Connecting to ${socketPath} timed out`), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.removeAllListeners('error');
      resolve(socket);
    });
  });
}

/**
 * Resolves with the first newline-terminated frame. Rejects if the peer closes first, the socket errors
 * (with that error), or the frame exceeds the limit.
 */
export function readFrame(socket: net.Socket, limit: number = LINK_FRAME_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (!settled) {
        settled = true;
        fn();
      }
    };
    // Stays attached after settling so a late error cannot crash the process.
    socket.on('error', (err) => finish(() => reject(err)));
    socket.on('close', () => finish(() => reject(new Error('Link connection closed before a complete frame'))));
    socket.on('data', (chunk: Buffer) => {
      if (settled) {
        return;
      }
      buffer += decoder.write(chunk);
      const newline = buffer.indexOf('\n');
      const length = newline === -1 ? buffer.length : newline;
      if (length > limit) {
        finish(() => reject(new Error('Link frame too large')));
      } else if (newline !== -1) {
        finish(() => resolve(buffer.slice(0, newline)));
      }
    });
  });
}
