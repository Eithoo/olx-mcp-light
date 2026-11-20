/**
 * @fileoverview Conversational OAuth 2.0 PKCE authentication manager for OLX marketplaces.
 *
 * Orchestrates the two-step MCP login flow (`startLogin` -> `completeLogin`),
 * inspects session status (`getAuthStatus`), clears sessions (`logout`), and
 * performs single-flight background token refresh (`getValidAccessToken` / `withAuth`).
 */

import { DEFAULT_DOMAIN, getDomainConfig, type OlxDomain } from '../config/domains.js';
import type { OlxHttpClient } from '../http/client.js';
import { OlxApiError, OlxAuthError } from '../http/errors.js';
import { logger } from '../utils/logger.js';
import { generatePkceChallenge, parseCallbackInput } from './pkce.js';
import { AuthStorage, type StoredTokenSet } from './storage.js';

/**
 * Output of `AuthManager.startLogin`, providing the user with the browser login URL and steps.
 */
export interface LoginStartResult {
  domain: OlxDomain;
  authorizationUrl: string;
  redirectUri: string;
  state: string;
  expiresInMinutes: number;
  instructions: string;
}

/**
 * Output of `AuthManager.completeLogin` after exchanging the authorization code for tokens.
 */
export interface LoginCompleteResult {
  domain: OlxDomain;
  authenticated: boolean;
  expiresAt: string;
  expiresInSeconds: number;
  hasRefreshToken: boolean;
  storagePath: string;
}

/**
 * Output of `AuthManager.getAuthStatus` describing current authentication health.
 */
export interface AuthStatusResult {
  domain: OlxDomain;
  authenticated: boolean;
  isExpired: boolean;
  expiresAt?: string;
  expiresInSeconds?: number;
  hasRefreshToken: boolean;
  hasPendingLogin: boolean;
  storagePath: string;
}

/**
 * Wire response from AWS Cognito `/oauth2/token`.
 */
interface CognitoTokenResponse {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
}

/**
 * Proactive safety window (60 seconds) before token expiration at which a silent refresh is triggered.
 */
const EXPIRY_BUFFER_MS = 60_000;

/**
 * Maximum lifetime (15 minutes) of a pending PKCE login session before it is considered stale.
 */
const PKCE_TTL_MS = 15 * 60_000;

/**
 * Default OAuth 2.0 scopes requested from OLX AWS Cognito endpoints.
 */
const DEFAULT_OAUTH_SCOPE = 'openid profile email aws.cognito.signin.user.admin';

/**
 * Manages conversational PKCE authentication and automatic token lifecycle for OLX marketplaces.
 */
export class AuthManager {
  private readonly httpClient: OlxHttpClient;
  private readonly storage: AuthStorage;
  /** Single-flight mutex map preventing concurrent duplicate token refreshes per domain. */
  private readonly inFlightRefreshes = new Map<OlxDomain, Promise<StoredTokenSet>>();

  constructor(httpClient: OlxHttpClient, storage = new AuthStorage()) {
    this.httpClient = httpClient;
    this.storage = storage;
  }

  /**
   * Initiates an OAuth 2.0 PKCE authorization flow for `domain`.
   * Persists the `code_verifier` and `state` in `~/.olx/auth.json` and returns the browser login URL.
   */
  public async startLogin(domain: OlxDomain = DEFAULT_DOMAIN): Promise<LoginStartResult> {
    const config = getDomainConfig(domain);
    if (
      !config.supportsAuth ||
      !config.authBaseUrl ||
      !config.cognitoClientId ||
      !config.redirectUri
    ) {
      throw new OlxAuthError(
        `Conversational PKCE authentication is not supported for domain "${domain}".`
      );
    }

    const pkce = generatePkceChallenge();
    await this.storage.savePendingPkce({
      domain,
      codeVerifier: pkce.codeVerifier,
      state: pkce.state,
      redirectUri: config.redirectUri,
      createdAt: Date.now(),
    });

    const authorizeUrl = new URL('/oauth2/authorize', config.authBaseUrl);
    authorizeUrl.searchParams.set('client_id', config.cognitoClientId);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('scope', DEFAULT_OAUTH_SCOPE);
    authorizeUrl.searchParams.set('redirect_uri', config.redirectUri);
    authorizeUrl.searchParams.set('code_challenge', pkce.codeChallenge);
    authorizeUrl.searchParams.set('code_challenge_method', pkce.codeChallengeMethod);
    authorizeUrl.searchParams.set('state', pkce.state);

    const authorizationUrl = authorizeUrl.toString();

    return {
      domain,
      authorizationUrl,
      redirectUri: config.redirectUri,
      state: pkce.state,
      expiresInMinutes: 15,
      instructions: [
        `1. Open the authorization URL in your browser: ${authorizationUrl}`,
        `2. Log in to your ${domain} account naturally.`,
        `3. Once redirected to ${config.redirectUri}?code=..., copy the full URL from your browser address bar.`,
        `4. Call login_complete with that redirect URL (or just the code value).`,
      ].join('\n'),
    };
  }

  /**
   * Completes a pending PKCE login flow by exchanging the callback authorization code
   * for an `access_token` and `refresh_token` at `/oauth2/token`.
   */
  public async completeLogin(
    redirectUrlOrCode: string,
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<LoginCompleteResult> {
    const config = getDomainConfig(domain);
    if (!config.supportsAuth || !config.authBaseUrl || !config.cognitoClientId) {
      throw new OlxAuthError(`Authentication is not supported for domain "${domain}".`);
    }

    const pending = await this.storage.getPendingPkce(domain);
    if (!pending) {
      throw new OlxAuthError(
        `No pending login session found for ${domain}. Call login_start first to generate a PKCE challenge.`
      );
    }

    if (Date.now() - pending.createdAt > PKCE_TTL_MS) {
      await this.storage.clearPendingPkce(domain);
      throw new OlxAuthError(
        `The pending PKCE session for ${domain} expired (>15 minutes). Please run login_start again.`
      );
    }

    const { code } = parseCallbackInput(redirectUrlOrCode, pending.state);
    const tokenUrl = `${config.authBaseUrl}/oauth2/token`;

    let tokenResponse: CognitoTokenResponse;
    try {
      tokenResponse = await this.httpClient.requestJson<CognitoTokenResponse>({
        url: tokenUrl,
        method: 'POST',
        domain,
        form: {
          grant_type: 'authorization_code',
          client_id: config.cognitoClientId,
          code,
          redirect_uri: pending.redirectUri,
          code_verifier: pending.codeVerifier,
        },
      });
    } catch (error) {
      throw new OlxAuthError(
        `Failed to exchange authorization code for tokens on ${domain}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error }
      );
    }

    if (!tokenResponse.access_token) {
      throw new OlxAuthError(`Token response from ${tokenUrl} did not contain an access_token.`);
    }

    const expiresInSeconds = tokenResponse.expires_in ?? 3600;
    const now = Date.now();
    const expiresAt = now + expiresInSeconds * 1000;

    const stored: StoredTokenSet = {
      domain,
      accessToken: tokenResponse.access_token,
      refreshToken: tokenResponse.refresh_token,
      tokenType: tokenResponse.token_type ?? 'Bearer',
      expiresAt,
      obtainedAt: now,
      scope: tokenResponse.scope,
    };

    await this.storage.saveTokens(stored);
    logger.info(`Successfully authenticated and saved tokens for ${domain}`);

    return {
      domain,
      authenticated: true,
      expiresAt: new Date(expiresAt).toISOString(),
      expiresInSeconds,
      hasRefreshToken: Boolean(stored.refreshToken),
      storagePath: this.storage.getFilePath(),
    };
  }

  /**
   * Returns the current authentication state, token expiration, and refresh readiness for `domain`.
   */
  public async getAuthStatus(domain: OlxDomain = DEFAULT_DOMAIN): Promise<AuthStatusResult> {
    const tokens = await this.storage.getTokens(domain);
    const pending = await this.storage.getPendingPkce(domain);
    const storagePath = this.storage.getFilePath();
    const now = Date.now();
    const hasValidPendingLogin = Boolean(pending && now - pending.createdAt <= PKCE_TTL_MS);

    if (!tokens) {
      return {
        domain,
        authenticated: false,
        isExpired: false,
        hasRefreshToken: false,
        hasPendingLogin: hasValidPendingLogin,
        storagePath,
      };
    }

    const remainingMs = tokens.expiresAt - now;
    const isExpired = remainingMs <= 0;

    return {
      domain,
      authenticated: !isExpired || Boolean(tokens.refreshToken),
      isExpired,
      expiresAt: new Date(tokens.expiresAt).toISOString(),
      expiresInSeconds: Math.max(0, Math.floor(remainingMs / 1000)),
      hasRefreshToken: Boolean(tokens.refreshToken),
      hasPendingLogin: hasValidPendingLogin,
      storagePath,
    };
  }

  /**
   * Clears stored authentication tokens for a specific domain or all domains if omitted.
   */
  public async logout(domain?: OlxDomain): Promise<{ cleared: boolean; storagePath: string }> {
    if (domain) {
      const cleared = await this.storage.clearDomain(domain);
      return { cleared, storagePath: this.storage.getFilePath() };
    }
    await this.storage.clearAll();
    return { cleared: true, storagePath: this.storage.getFilePath() };
  }

  /**
   * Returns a valid, non-expired `access_token` for `domain`, transparently refreshing
   * it via `refresh_token` if it is expired or within 60 seconds of expiring.
   */
  public async getValidAccessToken(domain: OlxDomain = DEFAULT_DOMAIN): Promise<string> {
    const config = getDomainConfig(domain);
    if (!config.supportsAuth) {
      throw new OlxAuthError(
        `Authenticated account operations are not supported for domain "${domain}" (public API only).`
      );
    }

    const tokens = await this.storage.getTokens(domain);
    if (!tokens) {
      throw new OlxAuthError(
        `Not authenticated for ${domain}. Please run login_start and login_complete first.`
      );
    }

    if (Date.now() < tokens.expiresAt - EXPIRY_BUFFER_MS) {
      return tokens.accessToken;
    }

    if (!tokens.refreshToken) {
      throw new OlxAuthError(
        `Access token for ${domain} has expired and no refresh_token is available. Please re-authenticate via login_start.`
      );
    }

    const refreshed = await this.refreshAccessToken(domain);
    return refreshed.accessToken;
  }

  /**
   * Forces a silent OAuth 2.0 `refresh_token` grant for `domain`, deduplicating concurrent calls.
   */
  public async refreshAccessToken(domain: OlxDomain = DEFAULT_DOMAIN): Promise<StoredTokenSet> {
    const existingPromise = this.inFlightRefreshes.get(domain);
    if (existingPromise) {
      return existingPromise;
    }

    const refreshPromise = this.performTokenRefresh(domain).finally(() => {
      this.inFlightRefreshes.delete(domain);
    });

    this.inFlightRefreshes.set(domain, refreshPromise);
    return refreshPromise;
  }

  /**
   * Executes the underlying `grant_type=refresh_token` POST request against AWS Cognito.
   */
  private async performTokenRefresh(domain: OlxDomain): Promise<StoredTokenSet> {
    const config = getDomainConfig(domain);
    const existing = await this.storage.getTokens(domain);

    if (!existing?.refreshToken) {
      throw new OlxAuthError(
        `Cannot refresh token for ${domain}: no refresh_token stored. Please run login_start.`
      );
    }

    if (!config.authBaseUrl || !config.cognitoClientId) {
      throw new OlxAuthError(`Domain ${domain} does not have OAuth configuration.`);
    }

    const tokenUrl = `${config.authBaseUrl}/oauth2/token`;
    logger.info(`Silently refreshing OLX access token for ${domain}`);

    let response: CognitoTokenResponse;
    try {
      response = await this.httpClient.requestJson<CognitoTokenResponse>({
        url: tokenUrl,
        method: 'POST',
        domain,
        form: {
          grant_type: 'refresh_token',
          client_id: config.cognitoClientId,
          refresh_token: existing.refreshToken,
        },
      });
    } catch (error) {
      throw new OlxAuthError(
        `Automatic token refresh failed for ${domain}: ${
          error instanceof Error ? error.message : String(error)
        }. Please re-authenticate using login_start.`,
        { cause: error }
      );
    }

    if (!response.access_token) {
      throw new OlxAuthError(`Refresh response for ${domain} did not include an access_token.`);
    }

    const now = Date.now();
    const expiresInSeconds = response.expires_in ?? 3600;
    const updated: StoredTokenSet = {
      domain,
      accessToken: response.access_token,
      refreshToken: response.refresh_token ?? existing.refreshToken,
      tokenType: response.token_type ?? existing.tokenType ?? 'Bearer',
      expiresAt: now + expiresInSeconds * 1000,
      obtainedAt: now,
      scope: response.scope ?? existing.scope,
    };

    await this.storage.saveTokens(updated);
    return updated;
  }

  /**
   * Executes an authenticated operation with a valid Bearer token, automatically
   * refreshing the token and retrying once if the upstream API responds with HTTP 401.
   */
  public async withAuth<T>(
    domain: OlxDomain,
    operation: (accessToken: string) => Promise<T>
  ): Promise<T> {
    const token = await this.getValidAccessToken(domain);
    try {
      return await operation(token);
    } catch (error) {
      if (error instanceof OlxApiError && error.statusCode === 401) {
        logger.warn(`Received 401 Unauthorized on ${domain}, attempting token refresh and retry`);
        const refreshed = await this.refreshAccessToken(domain);
        return await operation(refreshed.accessToken);
      }
      throw error;
    }
  }
}
