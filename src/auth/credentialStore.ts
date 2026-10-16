import { readJson, removeFile, writeJsonAtomic } from '../shared/fileStore.js';

/**
 * Persisted credentials. Only stable states are stored: refresh token present (ACTIVE),
 * relinkRequired (RELINK_REQUIRED) or no file at all (UNPAIRED).
 */
export interface StoredCredentials {
  serverId: string;
  /** The access token is never persisted; TokenRefresher holds it in memory. */
  refreshToken?: string;
  relinkRequired?: boolean;
  linkedAt: string;
  updatedAt: string;
}

export class CredentialStoreError extends Error {
  constructor(filePath: string, cause: Error) {
    super(`Credentials file ${filePath} is unreadable: ${cause.message}`);
    this.name = 'CredentialStoreError';
  }
}

/**
 * Owner of credentials.json. Must only be used from the platform process.
 */
export class CredentialStore {
  constructor(private readonly filePath: string) {}

  getFilePath(): string {
    return this.filePath;
  }

  /**
   * @throws CredentialStoreError when the file exists but cannot be read or parsed.
   */
  load(): StoredCredentials | null {
    const result = readJson<StoredCredentials>(this.filePath);
    switch (result.kind) {
    case 'missing':
      return null;
    case 'error':
      throw new CredentialStoreError(this.filePath, result.error);
    case 'ok':
      return result.data;
    }
  }

  save(credentials: StoredCredentials): void {
    writeJsonAtomic(this.filePath, credentials);
  }

  clear(): void {
    removeFile(this.filePath);
  }
}
