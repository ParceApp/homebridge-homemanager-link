import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CredentialStore, CredentialStoreError } from '../src/auth/credentialStore.js';
import { readJson, writeJsonAtomic } from '../src/shared/fileStore.js';
import { makeTempDir } from './helpers/index.js';

describe('fileStore / CredentialStore', () => {
  let dir: string;

  beforeEach(() => {
    dir = makeTempDir();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('distinguishes missing, ok and corrupt files', () => {
    const file = path.join(dir, 'a.json');
    expect(readJson(file).kind).toBe('missing');

    writeJsonAtomic(file, { a: 1 });
    expect(readJson(file)).toEqual({ kind: 'ok', data: { a: 1 } });

    fs.writeFileSync(file, '{not json');
    expect(readJson(file).kind).toBe('error');
  });

  it('writes owner-only files and leaves no temp files behind', () => {
    const file = path.join(dir, 'nested', 'b.json');
    writeJsonAtomic(file, { b: 2 });

    expect(fs.readdirSync(path.dirname(file))).toEqual(['b.json']);
    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    }
  });

  it('CredentialStore returns null when missing and throws on corrupt files', () => {
    const store = new CredentialStore(path.join(dir, 'credentials.json'));
    expect(store.load()).toBeNull();

    const creds = { serverId: 's', tokens: { accessToken: 'a', refreshToken: 'r' }, linkedAt: 'x', updatedAt: 'y' };
    store.save(creds);
    expect(store.load()).toEqual(creds);

    fs.writeFileSync(store.getFilePath(), 'garbage');
    expect(() => store.load()).toThrow(CredentialStoreError);

    store.clear();
    expect(store.load()).toBeNull();
  });
});
