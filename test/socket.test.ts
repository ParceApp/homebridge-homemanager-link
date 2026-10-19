import { describe, expect, it } from 'vitest';
import { ipcEndpoints } from '../src/shared/ipc/socket.js';

describe('ipcEndpoints', () => {
  it('uses a single named pipe scoped by the storage path on Windows', () => {
    const [a, ...rest] = ipcEndpoints('C:\\hb', 'win32', 'C:\\tmp');
    expect(rest).toEqual([]);
    expect(a).toMatchObject({ pipe: true, shared: false });
    expect(a.path).toMatch(/^\\\\\.\\pipe\\homemanager-[0-9a-f]{16}$/);
    expect(ipcEndpoints('C:\\other', 'win32')[0].path).not.toBe(a.path);
  });

  it('prefers the storage directory and falls back to the temp directory', () => {
    expect(ipcEndpoints('/var/lib/homebridge', 'linux', '/tmp')).toEqual([
      { path: '/var/lib/homebridge/homemanager/ipc.sock', pipe: false, shared: false },
      { path: expect.stringMatching(/^\/tmp\/homemanager-[0-9a-f]{16}\.sock$/), pipe: false, shared: true },
    ]);
  });

  it('skips the storage directory when the path exceeds sun_path', () => {
    // 'homemanager/ipc.sock' plus '/' is 21 bytes; with the NUL, 82 + 21 + 1 = 104 still fits on macOS.
    expect(ipcEndpoints(`/${'a'.repeat(81)}`, 'darwin', '/tmp')).toHaveLength(2);
    expect(ipcEndpoints(`/${'a'.repeat(82)}`, 'darwin', '/tmp')).toHaveLength(1);
    expect(ipcEndpoints(`/${'a'.repeat(82)}`, 'linux', '/tmp')).toHaveLength(2);
  });
});
