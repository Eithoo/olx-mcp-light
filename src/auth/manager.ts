/**
 * @fileoverview Conversational OAuth 2.0 PKCE authentication manager for OLX marketplaces.
 *
 * Orchestrates the two-step MCP login flow (`startLogin` -> `completeLogin`),
 * inspects session status (`getAuthStatus`), clears sessions (`logout`), and
 * performs single-flight background token refresh (`getValidAccessToken` / `withAuth`).
 */

import {
  DEFAULT_DOMAIN,
  getDomainConfig,
  SUPPORTED_DOMAINS,
  type OlxDomain,
} from '../config/domains.js';
import type { OlxHttpClient } from '../http/client.js';
import { OlxApiError, OlxAuthError } from '../http/errors.js';
import { logger } from '../utils/logger.js';
import {
  decodeJwtExpiryMs,
  generatePkceChallenge,
  parseCallbackInput,
  parseDirectTokenInput,
  validateTokenValue,
  type ParsedDirectTokenInput,
} from './pkce.js';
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
 * Input for `AuthManager.completeLogin`, supporting either a PKCE callback URL/code
 * or direct token/cookie/JSON import.
 */
export interface DirectTokenInput {
  redirectUrlOrCode?: string;
  accessToken?: string;
  refreshToken?: string;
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
 * Maximum absolute epoch millisecond value representable by ECMAScript `Date`.
 */
const MAX_VALID_DATE_MS = 8_640_000_000_000_000;

/**
 * Default OAuth 2.0 scopes requested from OLX AWS Cognito endpoints.
 */
const DEFAULT_OAUTH_SCOPE = 'openid profile email aws.cognito.signin.user.admin';

interface RefreshWithGenerationResult {
  tokens: StoredTokenSet;
  generation: number;
  switched: boolean;
}

interface InFlightRefreshEntry {
  promise?: Promise<RefreshWithGenerationResult>;
  snapshotTaken: boolean;
  queuedGeneration: number;
  expectedGeneration?: number | undefined;
}

/**
 * Manages conversational PKCE authentication and automatic token lifecycle for OLX marketplaces.
 */
export class AuthManager {
  private readonly httpClient: OlxHttpClient;
  private readonly storage: AuthStorage;
  /** Single-flight mutex map preventing concurrent duplicate token refreshes per domain. */
  private readonly inFlightRefreshes = new Map<OlxDomain, InFlightRefreshEntry>();
  /** Monotonic per-domain generation counter to prevent stale in-flight refreshes from overwriting newer credentials. */
  private readonly credentialGenerations = new Map<OlxDomain, number>();
  /** Per-domain FIFO async mutex serializing credential generation checks and storage mutations. */
  private readonly credentialLocks = new Map<OlxDomain, Promise<void>>();

  constructor(httpClient: OlxHttpClient, storage = new AuthStorage()) {
    this.httpClient = httpClient;
    this.storage = storage;
  }

  /**
   * Returns the current credential generation counter for `domain`.
   */
  public getCredentialGeneration(domain: OlxDomain): number {
    return this.credentialGenerations.get(domain) ?? 0;
  }

  /**
   * Increments the credential generation counter for `domain` when credentials are replaced or cleared,
   * and evicts any stale in-flight refresh entry (already snapshotted or queued in an earlier generation).
   */
  private bumpCredentialGeneration(domain: OlxDomain): void {
    const nextGen = this.getCredentialGeneration(domain) + 1;
    this.credentialGenerations.set(domain, nextGen);
    const entry = this.inFlightRefreshes.get(domain);
    if (entry && (entry.snapshotTaken || entry.queuedGeneration < nextGen)) {
      this.inFlightRefreshes.delete(domain);
    }
  }

  /**
   * Validates that `expiresAt` is a finite timestamp within ECMAScript `Date` bounds (`±8.64e15` ms).
   *
   * @throws {OlxAuthError} If `expiresAt` is out of range or produces an invalid `Date`.
   */
  private validateExpiresAtMs(expiresAt: number, domain: OlxDomain): number {
    if (
      !Number.isFinite(expiresAt) ||
      Math.abs(expiresAt) > MAX_VALID_DATE_MS ||
      Number.isNaN(new Date(expiresAt).getTime())
    ) {
      throw new OlxAuthError(
        `Invalid token expiration timestamp for ${domain}: out of valid Date range.`
      );
    }
    return expiresAt;
  }

  /**
   * Serializes per-domain credential generation checks and `AuthStorage` mutations.
   */
  private async withCredentialLock<T>(domain: OlxDomain, fn: () => Promise<T>): Promise<T> {
    const previous = this.credentialLocks.get(domain) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.credentialLocks.set(domain, current);

    try {
      await previous;
      return await fn();
    } finally {
      release();
      if (this.credentialLocks.get(domain) === current) {
        this.credentialLocks.delete(domain);
      }
    }
  }

  /**
   * Acquires all per-domain credential locks in canonical `SUPPORTED_DOMAINS` order.
   */
  private async withAllCredentialLocks<T>(fn: () => Promise<T>): Promise<T> {
    const runAt = (index: number): Promise<T> => {
      const domain = SUPPORTED_DOMAINS[index];
      if (!domain) {
        return fn();
      }
      return this.withCredentialLock(domain, () => runAt(index + 1));
    };
    return runAt(0);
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
        `Note: OLX's ${config.redirectUri} SPA immediately auto-redirects to /, so you usually cannot copy ?code=... from the address bar.`,
        ``,
        `Option 1 (Recommended — Token/Cookie import, no Network Preserve Log needed):`,
        `1. Log in normally on https://www.${domain} (or open: ${authorizationUrl}).`,
        `2. Open DevTools -> Application -> Cookies (for https://www.${domain}) and copy access_token (and refresh_token if present), or copy a JSON token bundle / Bearer <jwt>.`,
        `3. Call login_complete with access_token / refresh_token (or pass the Cookie/JSON/Bearer string as redirect_url_or_code).`,
        ``,
        `Option 2 (PKCE callback URL):`,
        `If you capture ${config.redirectUri}?code=...&state=... before or right after the redirect, call login_complete with that URL or code:`,
        `- Firefox: right after the redirect to /, click the address bar and press Ctrl+Z (Windows/Linux) or Command+Z (macOS) to reliably restore the fleeting ${config.redirectUri}?code=...&state=... URL.`,
        `- Chrome / Chromium: undo (Ctrl+Z / Command+Z) does not restore the URL after redirect — copy it quickly from the address bar mid-redirect, capture it in DevTools -> Network (with Preserve log enabled), or fall back to Option 1 (DevTools -> Application -> Cookies).`,
      ].join('\n'),
    };
  }

  /**
   * Completes login for `domain` either by importing direct tokens (`access_token`, `refresh_token`,
   * JSON token bundle, Cookie string, or `Bearer <jwt>`) without requiring a pending PKCE session,
   * or by exchanging a pending PKCE callback authorization code at `/oauth2/token`.
   */
  public async completeLogin(
    input: string | DirectTokenInput,
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<LoginCompleteResult> {
    const config = getDomainConfig(domain);
    if (!config.supportsAuth || !config.authBaseUrl || !config.cognitoClientId) {
      throw new OlxAuthError(`Authentication is not supported for domain "${domain}".`);
    }

    const isStringInput = typeof input === 'string';
    const rawRedirectOrCode = isStringInput ? input : input.redirectUrlOrCode;
    const trimmedRedirectOrCode = rawRedirectOrCode?.trim() || undefined;

    if (
      !isStringInput &&
      trimmedRedirectOrCode &&
      (input.accessToken?.trim() || input.refreshToken?.trim())
    ) {
      throw new OlxAuthError(
        'Provide either redirect_url_or_code OR explicit access_token/refresh_token, not both.'
      );
    }

    const explicitAccessToken =
      !isStringInput && input.accessToken
        ? validateTokenValue(input.accessToken, 'access_token')
        : undefined;
    const explicitRefreshToken =
      !isStringInput && input.refreshToken
        ? validateTokenValue(input.refreshToken, 'refresh_token')
        : undefined;

    if (!isStringInput && !trimmedRedirectOrCode && !explicitAccessToken && !explicitRefreshToken) {
      throw new OlxAuthError(
        'Provide either redirect_url_or_code, access_token, or refresh_token to complete login.'
      );
    }

    const parsedDirect: ParsedDirectTokenInput | undefined = trimmedRedirectOrCode
      ? parseDirectTokenInput(trimmedRedirectOrCode)
      : undefined;

    const directAccessToken = explicitAccessToken ?? parsedDirect?.accessToken;
    const directRefreshToken = explicitRefreshToken ?? parsedDirect?.refreshToken;

    if (directAccessToken || directRefreshToken) {
      return this.completeDirectTokenImport(
        domain,
        directAccessToken,
        directRefreshToken,
        parsedDirect
      );
    }

    if (!trimmedRedirectOrCode) {
      throw new OlxAuthError(
        'Provide either redirect_url_or_code, access_token, or refresh_token to complete login.'
      );
    }

    const pending = await this.storage.getPendingPkce(domain);
    if (!pending) {
      throw new OlxAuthError(
        `No pending login session found for ${domain}. Call login_start first to generate a PKCE challenge, or pass access_token / refresh_token directly.`
      );
    }

    if (Date.now() - pending.createdAt > PKCE_TTL_MS) {
      await this.storage.clearPendingPkce(domain);
      throw new OlxAuthError(
        `The pending PKCE session for ${domain} expired (>15 minutes). Please run login_start again.`
      );
    }

    const { code } = parseCallbackInput(rawRedirectOrCode!, pending.state);
    const tokenUrl = `${config.authBaseUrl}/oauth2/token`;
    const startGeneration = this.getCredentialGeneration(domain);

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
    const expiresAt = this.validateExpiresAtMs(now + expiresInSeconds * 1000, domain);

    const stored: StoredTokenSet = {
      domain,
      accessToken: tokenResponse.access_token,
      refreshToken: tokenResponse.refresh_token,
      tokenType: tokenResponse.token_type ?? 'Bearer',
      expiresAt,
      obtainedAt: now,
      scope: tokenResponse.scope,
    };

    await this.withCredentialLock(domain, async () => {
      if (this.getCredentialGeneration(domain) !== startGeneration) {
        throw new OlxAuthError(
          `Login for ${domain} was superseded or logged out while completing authentication.`
        );
      }
      await this.storage.saveTokens(stored);
      this.bumpCredentialGeneration(domain);
    });
    logger.info(`Successfully authenticated and saved tokens for ${domain}`);

    return this.toLoginCompleteResult(stored, now);
  }

  /**
   * Completes login via directly imported tokens (JWT, Cookie, JSON bundle, or explicit params),
   * exchanging `refresh_token` if `access_token` is absent, expired, or within `EXPIRY_BUFFER_MS`.
   */
  private async completeDirectTokenImport(
    domain: OlxDomain,
    accessToken: string | undefined,
    refreshToken: string | undefined,
    parsedDirect: ParsedDirectTokenInput | undefined
  ): Promise<LoginCompleteResult> {
    const now = Date.now();
    const startGeneration = this.getCredentialGeneration(domain);
    let ranNetworkGrant = false;
    let stored: StoredTokenSet;

    if (accessToken) {
      const decodedExpMs = decodeJwtExpiryMs(accessToken);
      const effectiveExpiresAtMs = decodedExpMs ?? parsedDirect?.expiresAtMs;
      const isExpiredOrExpiringSoon =
        effectiveExpiresAtMs !== undefined && effectiveExpiresAtMs <= now + EXPIRY_BUFFER_MS;

      if (isExpiredOrExpiringSoon) {
        if (!refreshToken) {
          throw new OlxAuthError(
            `Provided access_token for ${domain} is already expired or expiring within 60 seconds and no refresh_token was provided. Please log in again or include refresh_token.`
          );
        }
        ranNetworkGrant = true;
        stored = await this.requestRefreshTokenGrant(domain, refreshToken, {
          tokenType: parsedDirect?.tokenType,
          scope: parsedDirect?.scope,
        });
      } else {
        const expiresAt = this.validateExpiresAtMs(
          effectiveExpiresAtMs ?? now + 3600_000,
          domain
        );
        stored = {
          domain,
          accessToken,
          refreshToken,
          tokenType: parsedDirect?.tokenType ?? 'Bearer',
          expiresAt,
          obtainedAt: now,
          scope: parsedDirect?.scope,
        };
      }
    } else if (refreshToken) {
      ranNetworkGrant = true;
      stored = await this.requestRefreshTokenGrant(domain, refreshToken, {
        tokenType: parsedDirect?.tokenType,
        scope: parsedDirect?.scope,
      });
    } else {
      throw new OlxAuthError(
        'Provide either redirect_url_or_code, access_token, or refresh_token to complete login.'
      );
    }

    await this.withCredentialLock(domain, async () => {
      if (ranNetworkGrant && this.getCredentialGeneration(domain) !== startGeneration) {
        throw new OlxAuthError(
          `Login for ${domain} was superseded or logged out while completing authentication.`
        );
      }
      await this.storage.saveTokens(stored);
      this.bumpCredentialGeneration(domain);
    });
    logger.info(`Successfully imported authentication tokens for ${domain}`);

    return this.toLoginCompleteResult(stored, stored.obtainedAt);
  }

  /**
   * Formats a `StoredTokenSet` into the public `LoginCompleteResult` summary.
   */
  private toLoginCompleteResult(stored: StoredTokenSet, now = Date.now()): LoginCompleteResult {
    return {
      domain: stored.domain,
      authenticated: true,
      expiresAt: new Date(stored.expiresAt).toISOString(),
      expiresInSeconds: Math.max(0, Math.floor((stored.expiresAt - now) / 1000)),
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
      return this.withCredentialLock(domain, async () => {
        const cleared = await this.storage.clearDomain(domain);
        this.bumpCredentialGeneration(domain);
        return { cleared, storagePath: this.storage.getFilePath() };
      });
    }

    return this.withAllCredentialLocks(async () => {
      await this.storage.clearAll();
      for (const d of SUPPORTED_DOMAINS) {
        this.bumpCredentialGeneration(d);
      }
      return { cleared: true, storagePath: this.storage.getFilePath() };
    });
  }

  /**
   * Returns a valid, non-expired `access_token` for `domain`, transparently refreshing
   * it via `refresh_token` if it is expired or within 60 seconds of expiring.
   */
  public async getValidAccessToken(domain: OlxDomain = DEFAULT_DOMAIN): Promise<string> {
    const { accessToken } = await this.getValidAccessTokenWithGeneration(domain);
    return accessToken;
  }

  /**
   * Resolves a valid `access_token` alongside the credential generation at the time it was obtained
   * and whether credentials were switched mid-refresh.
   */
  private async getValidAccessTokenWithGeneration(
    domain: OlxDomain
  ): Promise<{ accessToken: string; generation: number; switched: boolean }> {
    const config = getDomainConfig(domain);
    if (!config.supportsAuth) {
      throw new OlxAuthError(
        `Authenticated account operations are not supported for domain "${domain}" (public API only).`
      );
    }

    const { tokens, generation } = await this.withCredentialLock(domain, async () => ({
      tokens: await this.storage.getTokens(domain),
      generation: this.getCredentialGeneration(domain),
    }));

    if (!tokens) {
      throw new OlxAuthError(
        `Not authenticated for ${domain}. Please run login_start and login_complete first.`
      );
    }

    if (Date.now() < tokens.expiresAt - EXPIRY_BUFFER_MS) {
      return { accessToken: tokens.accessToken, generation, switched: false };
    }

    if (!tokens.refreshToken) {
      throw new OlxAuthError(
        `Access token for ${domain} has expired and no refresh_token is available. Please re-authenticate via login_start.`
      );
    }

    const refreshed = await this.refreshAccessTokenWithGeneration(domain);
    return {
      accessToken: refreshed.tokens.accessToken,
      generation: refreshed.generation,
      switched: refreshed.switched || refreshed.generation !== generation,
    };
  }

  /**
   * Forces a silent OAuth 2.0 `refresh_token` grant for `domain`, deduplicating concurrent calls.
   */
  public async refreshAccessToken(domain: OlxDomain = DEFAULT_DOMAIN): Promise<StoredTokenSet> {
    const { tokens } = await this.refreshAccessTokenWithGeneration(domain);
    return tokens;
  }

  /**
   * Forces a silent OAuth 2.0 `refresh_token` grant for `domain`, deduplicating concurrent calls
   * and returning both the resulting token set and the credential generation from the final lock scope.
   */
  private async refreshAccessTokenWithGeneration(
    domain: OlxDomain,
    expectedGeneration?: number
  ): Promise<RefreshWithGenerationResult> {
    const currentGeneration = this.getCredentialGeneration(domain);
    const existingEntry = this.inFlightRefreshes.get(domain);
    if (existingEntry?.promise) {
      if (
        expectedGeneration !== undefined &&
        (existingEntry.queuedGeneration !== expectedGeneration ||
          (existingEntry.expectedGeneration !== undefined &&
            existingEntry.expectedGeneration !== expectedGeneration) ||
          currentGeneration !== expectedGeneration)
      ) {
        throw new OlxAuthError(
          `Credentials for ${domain} changed during the request; please repeat the operation.`
        );
      }
      if (existingEntry.queuedGeneration !== currentGeneration) {
        if (this.inFlightRefreshes.get(domain) === existingEntry) {
          this.inFlightRefreshes.delete(domain);
        }
      } else {
        return existingEntry.promise;
      }
    }

    const entry: InFlightRefreshEntry = {
      snapshotTaken: false,
      queuedGeneration: currentGeneration,
      expectedGeneration,
    };

    const refreshPromise = this.performTokenRefresh(domain, entry, expectedGeneration).finally(
      () => {
        if (this.inFlightRefreshes.get(domain) === entry) {
          this.inFlightRefreshes.delete(domain);
        }
      }
    );

    entry.promise = refreshPromise;
    this.inFlightRefreshes.set(domain, entry);
    return refreshPromise;
  }

  /**
   * Executes the underlying `grant_type=refresh_token` POST request against AWS Cognito
   * using the currently stored `refresh_token` for `domain`.
   * Checks the per-domain credential generation inside the credential lock before saving
   * so a stale refresh never overwrites credentials imported or cleared while in flight.
   */
  private async performTokenRefresh(
    domain: OlxDomain,
    entry: InFlightRefreshEntry,
    expectedGeneration?: number
  ): Promise<RefreshWithGenerationResult> {
    const { startGeneration, existing } = await this.withCredentialLock(domain, async () => {
      const expectedQueuedGen = expectedGeneration ?? entry.queuedGeneration;
      const startGeneration = this.getCredentialGeneration(domain);
      if (
        this.inFlightRefreshes.get(domain) !== entry ||
        startGeneration !== expectedQueuedGen
      ) {
        throw new OlxAuthError(
          expectedGeneration !== undefined
            ? `Credentials for ${domain} changed during the request; please repeat the operation.`
            : `Authentication session for ${domain} changed before token refresh started; please repeat the operation.`
        );
      }
      entry.snapshotTaken = true;
      return {
        startGeneration,
        existing: await this.storage.getTokens(domain),
      };
    });

    if (!existing?.refreshToken) {
      throw new OlxAuthError(
        `Cannot refresh token for ${domain}: no refresh_token stored. Please run login_start.`
      );
    }

    logger.info(`Silently refreshing OLX access token for ${domain}`);
    const updated = await this.requestRefreshTokenGrant(domain, existing.refreshToken, existing);

    return this.withCredentialLock(domain, async () => {
      const currentGeneration = this.getCredentialGeneration(domain);
      if (currentGeneration !== startGeneration) {
        const newer = await this.storage.getTokens(domain);
        if (!newer) {
          throw new OlxAuthError(
            `Authentication session for ${domain} was cleared while refreshing.`
          );
        }
        return { tokens: newer, generation: currentGeneration, switched: true };
      }

      await this.storage.saveTokens(updated);
      return { tokens: updated, generation: currentGeneration, switched: false };
    });
  }

  /**
   * Executes a `grant_type=refresh_token` POST at `${config.authBaseUrl}/oauth2/token`
   * and returns the resulting `StoredTokenSet` without persisting it.
   */
  private async requestRefreshTokenGrant(
    domain: OlxDomain,
    refreshToken: string,
    fallback?: { tokenType?: string | undefined; scope?: string | undefined }
  ): Promise<StoredTokenSet> {
    const config = getDomainConfig(domain);

    if (!config.authBaseUrl || !config.cognitoClientId) {
      throw new OlxAuthError(`Domain ${domain} does not have OAuth configuration.`);
    }

    const tokenUrl = `${config.authBaseUrl}/oauth2/token`;

    let response: CognitoTokenResponse;
    try {
      response = await this.httpClient.requestJson<CognitoTokenResponse>({
        url: tokenUrl,
        method: 'POST',
        domain,
        form: {
          grant_type: 'refresh_token',
          client_id: config.cognitoClientId,
          refresh_token: refreshToken,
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
    const expiresAt = this.validateExpiresAtMs(now + expiresInSeconds * 1000, domain);
    return {
      domain,
      accessToken: response.access_token,
      refreshToken: response.refresh_token ?? refreshToken,
      tokenType: response.token_type ?? fallback?.tokenType ?? 'Bearer',
      expiresAt,
      obtainedAt: now,
      scope: response.scope ?? fallback?.scope,
    };
  }

  /**
   * Executes an authenticated operation with a valid Bearer token and the captured credential
   * generation, automatically refreshing the token and retrying once if the upstream API responds
   * with HTTP 401.
   * Aborts the retry if credentials for `domain` were replaced or cleared during the request.
   */
  public async withAuth<T>(
    domain: OlxDomain,
    operation: (accessToken: string, generation: number) => Promise<T>
  ): Promise<T> {
    const initial = await this.getValidAccessTokenWithGeneration(domain);
    if (initial.switched) {
      throw new OlxAuthError(
        `Credentials for ${domain} changed during the request; please repeat the operation.`
      );
    }
    try {
      return await operation(initial.accessToken, initial.generation);
    } catch (error) {
      if (error instanceof OlxApiError && error.statusCode === 401) {
        if (this.getCredentialGeneration(domain) !== initial.generation) {
          throw new OlxAuthError(
            `Credentials for ${domain} changed during the request; please repeat the operation.`
          );
        }
        logger.warn(`Received 401 Unauthorized on ${domain}, attempting token refresh and retry`);
        const refreshed = await this.refreshAccessTokenWithGeneration(domain, initial.generation);
        if (
          refreshed.generation !== initial.generation ||
          this.getCredentialGeneration(domain) !== initial.generation
        ) {
          throw new OlxAuthError(
            `Credentials for ${domain} changed during the request; please repeat the operation.`
          );
        }
        return await operation(refreshed.tokens.accessToken, refreshed.generation);
      }
      throw error;
    }
  }
}
