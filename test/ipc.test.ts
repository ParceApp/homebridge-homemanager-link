import { describe, expect, it } from 'vitest';
import { linkEndpoints } from '../src/shared/ipc.js';

describe('linkEndpoints', () => {
  it('uses a single named pipe scoped by the storage path on Windows', () => {
    const [a, ...rest] = linkEndpoints('C:\\hb', 'win32', 'C:\\tmp');
    expect(rest).toEqual([]);
    expect(a).toMatchObject({ pipe: true, shared: false });
    expect(a.path).toMatch(/^\\\\\.\\pipe\\homemanager-[0-9a-f]{16}$/);
    expect(linkEndpoints('C:\\other', 'win32')[0].path).not.toBe(a.path);
  });

  it('prefers the storage directory and falls back to the temp directory', () => {
    expect(linkEndpoints('/var/lib/homebridge', 'linux', '/tmp')).toEqual([
      { path: '/var/lib/homebridge/homemanager/link.sock', pipe: false, shared: false },
      { path: expect.stringMatching(/^\/tmp\/homemanager-[0-9a-f]{16}\.sock$/), pipe: false, shared: true },
    ]);
  });

  it('skips the storage directory when the path exceeds sun_path', () => {
    // 'homemanager/link.sock' plus '/' is 22 bytes; with the NUL, 81 + 22 + 1 = 104 still fits on macOS.
    expect(linkEndpoints(`/${'a'.repeat(80)}`, 'darwin', '/tmp')).toHaveLength(2);
    expect(linkEndpoints(`/${'a'.repeat(81)}`, 'darwin', '/tmp')).toHaveLength(1);
    expect(linkEndpoints(`/${'a'.repeat(81)}`, 'linux', '/tmp')).toHaveLength(2);
  });
});
