import { HTTP_TIMEOUT_MS } from '../settings.js';
import { normalizeApiBaseUrl } from '../shared/apiUrl.js';
import type { AuthTokens } from '../shared/protocol.js';

interface ClaimServerResponse {
  tokens: AuthTokens;
}

interface RefreshTokenResponse {
  accessToken: string;
  refreshToken: string;
}

export class ApiError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(`(${statusCode}) ${message}`);
    this.name = 'ApiError';
  }
}

export class TokenExpiredOrReusedError extends ApiError {
  constructor(message = 'Refresh token expired, revoked, or reused') {
    super(401, message);
    this.name = 'TokenExpiredOrReusedError';
  }
}

export class ClaimFailedError extends ApiError {
  constructor(statusCode: number, message = 'Failed to claim server') {
    super(statusCode, message);
    this.name = 'ClaimFailedError';
  }
}

export class HomemanagerApiClient {
  private readonly baseUrl: string;

  constructor(apiBaseUrl: string) {
    this.baseUrl = normalizeApiBaseUrl(apiBaseUrl);
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  /**
   * Exchanges a registration token for an initial access and refresh token pair.
   * POST /v1/auth/server/claim
   */
  async claimServer(registrationToken: string): Promise<AuthTokens> {
    const url = `${this.baseUrl}/auth/server/claim`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${registrationToken.trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });

    if (response.status === 201) {
      const data = (await response.json()) as ClaimServerResponse;
      if (!data.tokens?.accessToken || !data.tokens?.refreshToken) {
        throw new ClaimFailedError(201, 'Invalid claim response: missing tokens');
      }
      return data.tokens;
    }

    const errorDetail = await response.text().catch(() => '');
    throw new ClaimFailedError(
      response.status,
      `Claim request failed with status ${response.status}: ${errorDetail}`,
    );
  }

  /**
   * Rotates a single-use refresh token for a fresh token pair.
   * POST /v1/auth/server/token
   */
  async refreshToken(refreshToken: string): Promise<AuthTokens> {
    const url = `${this.baseUrl}/auth/server/token`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ refreshToken }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });

    if (response.status === 200) {
      const data = (await response.json()) as RefreshTokenResponse;
      if (!data.accessToken || !data.refreshToken) {
        throw new ApiError(200, 'Invalid token refresh response: missing tokens');
      }
      return {
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
      };
    }

    if (response.status === 401) {
      throw new TokenExpiredOrReusedError('Refresh token expired, revoked, or token reuse was detected');
    }

    throw new ApiError(response.status, `Token refresh failed with HTTP ${response.status}`);
  }

  /**
   * Unlinks a server from the user account using the refresh token.
   * POST /v1/auth/server/unlink
   */
  async unlinkServer(refreshToken: string): Promise<void> {
    const url = `${this.baseUrl}/auth/server/unlink`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ refreshToken }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });

    if (response.status !== 200) {
      const errorDetail = await response.text().catch(() => '');
      throw new ApiError(
        response.status,
        `Unlink request failed with status ${response.status}: ${errorDetail}`,
      );
    }
  }
}
