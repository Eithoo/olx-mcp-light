/**
 * @fileoverview Conversational OAuth 2.0 PKCE authentication manager and 24/7 session
 * resilience coordinator for OLX marketplaces (Auth0 Universal Login & AWS Cognito).
 *
 * Orchestrates the two-step MCP login flow (`startLogin` -> `completeLogin`),
 * headless environment bootstrap (`OLX_REFRESH_TOKEN` / `OLX_ACCESS_TOKEN`),
 * live `auth.json` `mtime` hot-reload, single-flight token refresh with external
 * `SessionRefreshProvider` fallback, persisted failure cooldown breaker,
 * SSRF-safe webhook alerts, and optional proactive keep-alive refresh timers.
 */

import crypto from 'node:crypto';
import {
  DEFAULT_DOMAIN,
  getDomainConfig,
  resolveOAuthEndpoints,
  resolveSingleDomain,
  SUPPORTED_DOMAINS,
  type AuthProviderType,
  type DomainConfig,
  type OlxDomain,
} from '../config/domains.js';
import type {
  OlxHttpClient,
  SessionRefreshProvider,
  SessionRefreshReason,
  SessionRefreshResult,
} from '../http/client.js';
import { OlxApiError, OlxAuthError, OlxWafError } from '../http/errors.js';
import { formatSafeIsoDate, redactSensitiveText } from '../utils/formatters.js';
import { logger } from '../utils/logger.js';
import { SessionAlertNotifier } from './alerts.js';
import { ExecFileSessionRefreshProvider } from './refresh-providers.js';
import {
  decodeJwtExpiryMs,
  decodeJwtIssuer,
  generatePkceChallenge,
  parseCallbackInput,
  parseDirectTokenInput,
  validateTokenValue,
  type ParsedDirectTokenInput,
} from './pkce.js';
import { AuthStorage, hashEnvToken, type StoredTokenSet } from './storage.js';

/** Default cooldown after an external refresh failure (30 minutes). */
export const DEFAULT_REFRESH_COOLDOWN_MS = 30 * 60_000;
/** Default threshold (hours) before non-refreshable token expiry to emit `expiry_warning`. */
export const DEFAULT_EXPIRY_ALERT_HOURS = 48;
/** Minimum allowed keep-alive proactive refresh timer interval (15 minutes). */
export const MIN_KEEPALIVE_INTERVAL_MS = 15 * 60_000;
/** Maximum safe signed 32-bit Node.js timer delay (`2^31 - 1` ms). */
export const MAX_TIMER_MS = 2_147_483_647;

/**
 * Optional configuration for {@link AuthManager}.
 */
export interface AuthManagerOptions {
  storage?: AuthStorage;
  alertNotifier?: SessionAlertNotifier;
  sessionRefreshProvider?: SessionRefreshProvider;
  refreshCooldownMs?: number;
  expiryAlertHours?: number;
}

/**
 * Non-secret auto-refresh telemetry surfaced in `get_auth_status`.
 */
export interface AuthStatusAutoRefreshInfo {
  enabled: boolean;
  mode: 'custom' | 'cmd' | 'disabled';
  cooldownActive: boolean;
  cooldownUntil?: string;
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastError?: string;
  requiresManualIntervention?: boolean;
}

/**
 * Output of `AuthManager.startLogin`, providing the user with the browser login URL and steps.
 */
export interface LoginStartResult {
  domain: OlxDomain;
  authProvider: AuthProviderType;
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
  authProvider: AuthProviderType;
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
  source: 'env' | 'stored' | 'none';
  authProvider?: AuthProviderType;
  isExpired: boolean;
  expiresAt?: string;
  expiresInSeconds?: number;
  hasRefreshToken: boolean;
  hasPendingLogin: boolean;
  storagePath: string;
  autoRefresh?: AuthStatusAutoRefreshInfo;
}

/**
 * Wire response from OAuth 2.0 `/oauth/token` (Auth0) or `/oauth2/token` (AWS Cognito).
 */
interface OAuthTokenResponse {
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

interface EnvCredentialsSnapshot {
  domain: OlxDomain;
  accessToken?: string;
  refreshToken?: string;
  fingerprint: string;
}

function resolveRefreshCooldownMs(explicit?: number): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) {
    const truncated = Math.trunc(explicit);
    if (truncated === 0) {
      return 0;
    }
    return Math.min(MAX_TIMER_MS, Math.max(1_000, truncated));
  }

  const rawEnv = process.env.OLX_AUTH_REFRESH_COOLDOWN_MS?.trim();
  if (rawEnv && /^\d+$/.test(rawEnv)) {
    const parsed = Number.parseInt(rawEnv, 10);
    if (parsed === 0) {
      return 0;
    }
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(MAX_TIMER_MS, Math.max(1_000, parsed));
    }
  }
  return DEFAULT_REFRESH_COOLDOWN_MS;
}

function resolveExpiryAlertHours(explicit?: number): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 1) {
    return explicit;
  }
  const rawEnv = process.env.OLX_EXPIRY_ALERT_HOURS?.trim();
  if (rawEnv) {
    const parsed = Number(rawEnv);
    if (Number.isFinite(parsed) && parsed >= 1) {
      return parsed;
    }
  }
  return DEFAULT_EXPIRY_ALERT_HOURS;
}

function resolveKeepAliveIntervalMs(explicit?: number): number | undefined {
  if (explicit !== undefined) {
    if (!Number.isFinite(explicit) || explicit <= 0) {
      return undefined;
    }
    return Math.min(MAX_TIMER_MS, Math.max(MIN_KEEPALIVE_INTERVAL_MS, Math.trunc(explicit)));
  }
  const rawEnv = process.env.OLX_KEEPALIVE_INTERVAL_MS?.trim();
  if (!rawEnv || !/^\d+$/.test(rawEnv)) {
    return undefined;
  }
  const parsed = Number.parseInt(rawEnv, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return undefined;
  }
  return Math.min(MAX_TIMER_MS, Math.max(MIN_KEEPALIVE_INTERVAL_MS, parsed));
}

function computeTokenFingerprint(tokens: StoredTokenSet | undefined): string {
  if (!tokens) {
    return 'none';
  }
  return crypto
    .createHash('sha256')
    .update(
      `${tokens.accessToken}|${tokens.refreshToken ?? ''}|${tokens.expiresAt}|${tokens.authProvider ?? ''}`
    )
    .digest('hex');
}

function detectAuthProviderFromToken(
  accessToken: string | undefined,
  config: Readonly<DomainConfig>
): AuthProviderType {
  if (accessToken) {
    const issuer = decodeJwtIssuer(accessToken);
    if (issuer && issuer.startsWith('https://cognito-idp.')) {
      return 'cognito';
    }
    if (issuer && config.authBaseUrl && issuer.startsWith(config.authBaseUrl)) {
      return config.authProvider ?? 'auth0';
    }
  }
  return config.authProvider ?? 'cognito';
}

function isRejectedRefreshGrantError(error: unknown, seen = new Set<unknown>()): boolean {
  if (!error || typeof error !== 'object' || seen.has(error)) {
    return false;
  }
  seen.add(error);

  if (error instanceof OlxWafError) {
    return false;
  }

  if (error instanceof OlxApiError) {
    if (error.statusCode === 400 || error.statusCode === 401) {
      return true;
    }
    if (
      (error.statusCode >= 400 && error.statusCode < 500 && error.statusCode !== 429) &&
      (/invalid_grant/i.test(error.message) || /invalid_grant/i.test(error.responseBody ?? ''))
    ) {
      return true;
    }
    return false;
  }

  const withCause = error as { cause?: unknown };
  return withCause.cause ? isRejectedRefreshGrantError(withCause.cause, seen) : false;
}

function findWafErrorInChain(error: unknown, seen = new Set<unknown>()): OlxWafError | undefined {
  if (!error || typeof error !== 'object' || seen.has(error)) {
    return undefined;
  }
  seen.add(error);
  if (error instanceof OlxWafError) {
    return error;
  }
  const withCause = error as { cause?: unknown };
  return withCause.cause ? findWafErrorInChain(withCause.cause, seen) : undefined;
}

/**
 * Manages conversational PKCE authentication, headless env bootstrap, live `auth.json`
 * hot-reload, automatic token lifecycle, external refresh providers, and webhook alerts.
 */
export class AuthManager {
  private readonly httpClient: OlxHttpClient;
  private readonly storage: AuthStorage;
  private readonly alertNotifier: SessionAlertNotifier;
  private readonly sessionRefreshProviderOverride?: SessionRefreshProvider;
  private readonly refreshCooldownMs: number;
  private readonly expiryAlertHours: number;

  /** Single-flight mutex map preventing concurrent duplicate token refreshes per domain. */
  private readonly inFlightRefreshes = new Map<OlxDomain, InFlightRefreshEntry>();
  /** Monotonic per-domain generation counter to prevent stale in-flight refreshes from overwriting newer credentials. */
  private readonly credentialGenerations = new Map<OlxDomain, number>();
  /** Per-domain FIFO async mutex serializing credential generation checks and storage mutations. */
  private readonly credentialLocks = new Map<OlxDomain, Promise<void>>();
  /** In-memory token store for headless env bootstrap (`OLX_REFRESH_TOKEN` / `OLX_ACCESS_TOKEN`). */
  private readonly envSessionTokens = new Map<
    OlxDomain,
    { fingerprint: string; tokens: StoredTokenSet }
  >();
  /** In-memory fallback tracking superseded env token hashes (e.g. on read-only filesystems). */
  private readonly supersededEnvHashes = new Map<OlxDomain, Set<string>>();
  /** Last observed `auth.json` modification time per domain for hot-reload detection. */
  private readonly lastKnownFileMtimeMs = new Map<OlxDomain, number>();
  /** Last observed credential SHA-256 fingerprint per domain for hot-reload detection. */
  private readonly lastKnownTokenFingerprint = new Map<OlxDomain, string>();

  private keepAliveTimer?: ReturnType<typeof setInterval>;
  private keepAliveRunning = false;

  constructor(httpClient: OlxHttpClient, storageOrOptions?: AuthStorage | AuthManagerOptions) {
    const options: AuthManagerOptions =
      storageOrOptions instanceof AuthStorage
        ? { storage: storageOrOptions }
        : (storageOrOptions ?? {});

    this.httpClient = httpClient;
    this.storage = options.storage ?? new AuthStorage();
    this.alertNotifier = options.alertNotifier ?? new SessionAlertNotifier();
    this.sessionRefreshProviderOverride = options.sessionRefreshProvider;
    this.refreshCooldownMs = resolveRefreshCooldownMs(options.refreshCooldownMs);
    this.expiryAlertHours = resolveExpiryAlertHours(options.expiryAlertHours);
  }

  private getEffectiveRefreshProvider(): SessionRefreshProvider | undefined {
    return this.sessionRefreshProviderOverride ?? this.httpClient.getSessionRefreshProvider();
  }

  private resolveEnvAuthDomain(): OlxDomain {
    const raw = process.env.OLX_AUTH_DOMAIN?.trim();
    if (!raw) {
      return DEFAULT_DOMAIN;
    }
    try {
      return resolveSingleDomain(raw);
    } catch {
      return DEFAULT_DOMAIN;
    }
  }

  private getEnvCredentials(domain: OlxDomain): EnvCredentialsSnapshot | undefined {
    if (domain !== this.resolveEnvAuthDomain()) {
      return undefined;
    }

    const rawRefresh = process.env.OLX_REFRESH_TOKEN?.trim();
    const rawAccess = process.env.OLX_ACCESS_TOKEN?.trim();
    if (!rawRefresh && !rawAccess) {
      return undefined;
    }

    const accessToken = rawAccess ? validateTokenValue(rawAccess, 'access_token') : undefined;
    const refreshToken = rawRefresh ? validateTokenValue(rawRefresh, 'refresh_token') : undefined;
    if (!accessToken && !refreshToken) {
      return undefined;
    }

    return {
      domain,
      ...(accessToken !== undefined ? { accessToken } : {}),
      ...(refreshToken !== undefined ? { refreshToken } : {}),
      fingerprint: `${accessToken ?? ''}|${refreshToken ?? ''}`,
    };
  }

  private resolveEnvTokenSet(domain: OlxDomain, envSnapshot: EnvCredentialsSnapshot): StoredTokenSet {
    const cached = this.envSessionTokens.get(domain);
    if (cached && cached.fingerprint === envSnapshot.fingerprint) {
      return cached.tokens;
    }

    const config = getDomainConfig(domain);
    const now = Date.now();
    const decodedExpMs = envSnapshot.accessToken
      ? decodeJwtExpiryMs(envSnapshot.accessToken)
      : undefined;
    const expiresAt = envSnapshot.accessToken
      ? this.validateExpiresAtMs(decodedExpMs ?? now + 3600_000, domain)
      : 0;

    const initial: StoredTokenSet = {
      domain,
      accessToken: envSnapshot.accessToken ?? '',
      ...(envSnapshot.refreshToken !== undefined ? { refreshToken: envSnapshot.refreshToken } : {}),
      tokenType: 'Bearer',
      expiresAt,
      obtainedAt: now,
      authProvider: detectAuthProviderFromToken(envSnapshot.accessToken, config),
    };

    this.envSessionTokens.set(domain, {
      fingerprint: envSnapshot.fingerprint,
      tokens: initial,
    });
    return initial;
  }

  private getEnvTokenHash(
    envCreds: Pick<EnvCredentialsSnapshot, 'refreshToken' | 'accessToken'>
  ): string | undefined {
    const target = envCreds.refreshToken ?? envCreds.accessToken;
    return target ? hashEnvToken(target) : undefined;
  }

  /**
   * Returns `true` when `tokenHash` has been recorded in memory as superseded for `domain`.
   */
  public hasSupersededEnvHash(domain: OlxDomain, tokenHash: string): boolean {
    return this.supersededEnvHashes.get(domain)?.has(tokenHash) ?? false;
  }

  /**
   * Returns any in-memory rotated environment token set cached for `domain`, if its
   * fingerprint matches the active `accessToken`/`refreshToken` environment values.
   */
  public getInMemoryEnvTokenSet(
    domain: OlxDomain,
    accessToken?: string,
    refreshToken?: string
  ): StoredTokenSet | undefined {
    const cached = this.envSessionTokens.get(domain);
    if (!cached) {
      return undefined;
    }
    const fingerprint = `${accessToken ?? ''}|${refreshToken ?? ''}`;
    return cached.fingerprint === fingerprint ? cached.tokens : undefined;
  }

  private isEnvSuperseded(
    domain: OlxDomain,
    envCreds: EnvCredentialsSnapshot,
    persistedSupersededHash?: string
  ): boolean {
    const envHash = this.getEnvTokenHash(envCreds);
    if (!envHash) {
      return false;
    }
    if (this.hasSupersededEnvHash(domain, envHash)) {
      return true;
    }
    return persistedSupersededHash === envHash;
  }

  private recordSupersededEnvHash(domain: OlxDomain, tokenHash: string): void {
    let hashes = this.supersededEnvHashes.get(domain);
    if (!hashes) {
      hashes = new Set<string>();
      this.supersededEnvHashes.set(domain, hashes);
    }
    hashes.add(tokenHash);
  }

  private getCurrentEnvHashForDomain(domain: OlxDomain): string | undefined {
    try {
      const envCreds = this.getEnvCredentials(domain);
      return envCreds ? this.getEnvTokenHash(envCreds) : undefined;
    } catch {
      return undefined;
    }
  }

  private async resolveActiveSession(domain: OlxDomain): Promise<{
    tokens: StoredTokenSet | undefined;
    envCreds: EnvCredentialsSnapshot | undefined;
    envActive: boolean;
  }> {
    let envCreds: EnvCredentialsSnapshot | undefined;
    try {
      envCreds = this.getEnvCredentials(domain);
    } catch {
      envCreds = undefined;
    }

    if (!envCreds) {
      const diskTokens = await this.syncFromDiskIfChanged(domain);
      return { tokens: diskTokens, envCreds: undefined, envActive: false };
    }

    const snapshot = await this.storage.getDomainStoreSnapshot(domain);
    if (this.isEnvSuperseded(domain, envCreds, snapshot.supersededEnvTokenHash)) {
      const diskTokens = await this.syncFromDiskIfChanged(domain);
      return { tokens: diskTokens, envCreds: undefined, envActive: false };
    }

    const envRefreshHash = envCreds.refreshToken ? hashEnvToken(envCreds.refreshToken) : undefined;
    const diskTokens = snapshot.tokens;
    const matchesPersistedEnv = Boolean(
      envRefreshHash && diskTokens?.envSourceHash === envRefreshHash
    );

    if (matchesPersistedEnv && diskTokens) {
      const cached = this.envSessionTokens.get(domain);
      const useCached =
        cached &&
        cached.fingerprint === envCreds.fingerprint &&
        cached.tokens.obtainedAt > diskTokens.obtainedAt;
      const resolved = useCached ? cached.tokens : diskTokens;
      if (!useCached) {
        this.envSessionTokens.set(domain, {
          fingerprint: envCreds.fingerprint,
          tokens: diskTokens,
        });
      }
      return { tokens: resolved, envCreds, envActive: true };
    }

    return {
      tokens: this.resolveEnvTokenSet(domain, envCreds),
      envCreds,
      envActive: true,
    };
  }

  /**
   * Returns the active {@link SessionAlertNotifier} instance.
   */
  public getAlertNotifier(): SessionAlertNotifier {
    return this.alertNotifier;
  }

  /**
   * Returns `true` when the proactive keep-alive timer is currently running.
   */
  public isKeepAliveEnabled(): boolean {
    return this.keepAliveTimer !== undefined;
  }

  /**
   * Starts an optional `.unref()`'d keep-alive timer that proactively refreshes
   * authenticated `refresh_token` sessions (clamped to `[15m, 2^31-1 ms]`).
   */
  public startKeepAlive(intervalMs?: number, domain?: OlxDomain): boolean {
    this.stopKeepAlive();
    const effectiveInterval = resolveKeepAliveIntervalMs(intervalMs);
    if (effectiveInterval === undefined) {
      return false;
    }

    const targetDomains: readonly OlxDomain[] = domain
      ? [domain]
      : SUPPORTED_DOMAINS.filter((d) => getDomainConfig(d).supportsAuth);

    this.keepAliveTimer = setInterval(() => {
      if (this.keepAliveRunning) {
        return;
      }
      this.keepAliveRunning = true;
      void (async () => {
        try {
          for (const target of targetDomains) {
            if (!getDomainConfig(target).supportsAuth) {
              continue;
            }
            try {
              const { tokens } = await this.withCredentialLock(target, () =>
                this.resolveActiveSession(target)
              );

              if (!tokens) {
                continue;
              }
              if (tokens.refreshToken) {
                await this.refreshAccessToken(target);
              } else {
                this.maybeNotifyExpiryWarning(target, tokens);
              }
            } catch (error) {
              logger.warn('Keep-alive session refresh tick failed', {
                domain: target,
                error: redactSensitiveText(
                  error instanceof Error ? error.message : String(error)
                ),
              });
            }
          }
        } finally {
          this.keepAliveRunning = false;
        }
      })();
    }, effectiveInterval);

    if (typeof this.keepAliveTimer.unref === 'function') {
      this.keepAliveTimer.unref();
    }
    return true;
  }

  /**
   * Stops the proactive keep-alive timer if running.
   */
  public stopKeepAlive(): void {
    if (this.keepAliveTimer !== undefined) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = undefined;
    }
  }

  private maybeNotifyExpiryWarning(domain: OlxDomain, tokens: StoredTokenSet): void {
    // Only warn for non-refreshable sessions (refresh_token sessions renew automatically)
    if (tokens.refreshToken) {
      return;
    }
    const remainingMs = tokens.expiresAt - Date.now();
    if (remainingMs <= 0 || remainingMs > this.expiryAlertHours * 3_600_000) {
      return;
    }
    const remainingHours = Number((remainingMs / 3_600_000).toFixed(1));
    const expiresAt = formatSafeIsoDate(tokens.expiresAt) ?? 'unknown';
    void this.alertNotifier
      .notify('expiry_warning', domain, {
        message: `OLX access token for ${domain} expires in ~${remainingHours}h (${expiresAt}) and has no refresh_token.`,
        expiresAt,
        remainingHours,
      })
      .catch(() => undefined);
  }

  private async recordDiskSyncState(
    domain: OlxDomain,
    tokens: StoredTokenSet | undefined
  ): Promise<void> {
    const mtime = await this.storage.getFileMtimeMs();
    if (mtime !== undefined) {
      this.lastKnownFileMtimeMs.set(domain, mtime);
    } else {
      this.lastKnownFileMtimeMs.delete(domain);
    }
    this.lastKnownTokenFingerprint.set(domain, computeTokenFingerprint(tokens));
  }

  private async syncFromDiskIfChanged(domain: OlxDomain): Promise<StoredTokenSet | undefined> {
    const diskMtime = await this.storage.getFileMtimeMs();
    const tokens = await this.storage.getTokens(domain);
    const fp = computeTokenFingerprint(tokens);
    const knownMtime = this.lastKnownFileMtimeMs.get(domain);
    const knownFp = this.lastKnownTokenFingerprint.get(domain);

    if (knownMtime === undefined && knownFp === undefined) {
      if (diskMtime !== undefined) {
        this.lastKnownFileMtimeMs.set(domain, diskMtime);
      }
      this.lastKnownTokenFingerprint.set(domain, fp);
      return tokens;
    }

    if (diskMtime !== knownMtime || fp !== knownFp) {
      if (diskMtime !== undefined) {
        this.lastKnownFileMtimeMs.set(domain, diskMtime);
      } else {
        this.lastKnownFileMtimeMs.delete(domain);
      }
      this.lastKnownTokenFingerprint.set(domain, fp);

      if (fp !== knownFp) {
        this.bumpCredentialGeneration(domain);
        if (tokens) {
          logger.info(`Reloaded updated credentials from auth.json for ${domain}`);
        } else {
          logger.debug(`Cleared cached credentials after auth.json removal for ${domain}`);
        }
      }
    }

    return tokens;
  }

  private async buildAutoRefreshInfo(domain: OlxDomain): Promise<AuthStatusAutoRefreshInfo> {
    const provider = this.getEffectiveRefreshProvider();
    const mode: AuthStatusAutoRefreshInfo['mode'] =
      provider instanceof ExecFileSessionRefreshProvider
        ? 'cmd'
        : provider
          ? 'custom'
          : 'disabled';
    const state = await this.storage.getAutoRefreshState(domain);
    const now = Date.now();
    const cooldownActive = Boolean(state?.cooldownUntil && state.cooldownUntil > now);

    const cooldownUntilIso = formatSafeIsoDate(state?.cooldownUntil);
    const lastAttemptIso = formatSafeIsoDate(state?.lastAttemptAt);
    const lastSuccessIso = formatSafeIsoDate(state?.lastSuccessAt);

    return {
      enabled: mode !== 'disabled',
      mode,
      cooldownActive,
      ...(cooldownUntilIso ? { cooldownUntil: cooldownUntilIso } : {}),
      ...(lastAttemptIso ? { lastAttemptAt: lastAttemptIso } : {}),
      ...(lastSuccessIso ? { lastSuccessAt: lastSuccessIso } : {}),
      ...(state?.lastError ? { lastError: redactSensitiveText(state.lastError) } : {}),
      ...(state?.requiresManualIntervention !== undefined
        ? { requiresManualIntervention: state.requiresManualIntervention }
        : {}),
    };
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
    const endpoints = resolveOAuthEndpoints(config);
    if (!endpoints) {
      throw new OlxAuthError(
        `Conversational PKCE authentication is not supported for domain "${domain}".`
      );
    }

    const pkce = generatePkceChallenge();
    await this.storage.savePendingPkce({
      domain,
      codeVerifier: pkce.codeVerifier,
      state: pkce.state,
      redirectUri: endpoints.redirectUri,
      createdAt: Date.now(),
      authProvider: endpoints.provider,
    });

    const authorizeUrl = new URL(endpoints.authorizePath, endpoints.authBaseUrl);
    authorizeUrl.searchParams.set('client_id', endpoints.clientId);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('scope', endpoints.scope);
    authorizeUrl.searchParams.set('redirect_uri', endpoints.redirectUri);
    authorizeUrl.searchParams.set('code_challenge', pkce.codeChallenge);
    authorizeUrl.searchParams.set('code_challenge_method', pkce.codeChallengeMethod);
    authorizeUrl.searchParams.set('state', pkce.state);
    if (endpoints.audience) {
      authorizeUrl.searchParams.set('audience', endpoints.audience);
    }

    const authorizationUrl = authorizeUrl.toString();

    return {
      domain,
      authProvider: endpoints.provider,
      authorizationUrl,
      redirectUri: endpoints.redirectUri,
      state: pkce.state,
      expiresInMinutes: 15,
      instructions: [
        `Note: OLX's ${endpoints.redirectUri} SPA immediately auto-redirects to /, so you usually cannot copy ?code=... from the address bar.`,
        ``,
        `Option 1 (Recommended — Token/Cookie import, no Network Preserve Log needed):`,
        `1. Log in normally on https://www.${domain} (or open: ${authorizationUrl}).`,
        `2. Open DevTools -> Application -> Cookies / Local Storage (for https://www.${domain}) and copy access_token (and refresh_token if present), or copy a JSON token bundle / Bearer <jwt>.`,
        `3. Call login_complete with access_token / refresh_token (or pass the Cookie/JSON/Bearer string as redirect_url_or_code).`,
        ``,
        `Option 2 (PKCE callback URL):`,
        `If you capture ${endpoints.redirectUri}?code=...&state=... before or right after the redirect, call login_complete with that URL or code:`,
        `- Firefox: right after the redirect to /, click the address bar and press Ctrl+Z (Windows/Linux) or Command+Z (macOS) to reliably restore the fleeting ${endpoints.redirectUri}?code=...&state=... URL.`,
        `- Chrome / Chromium: undo (Ctrl+Z / Command+Z) does not restore the URL after redirect — copy it quickly from the address bar mid-redirect, capture it in DevTools -> Network (with Preserve log enabled), or fall back to Option 1.`,
        ``,
        `Headless Linux / Docker daemon option:`,
        `Set OLX_REFRESH_TOKEN (and optional OLX_ACCESS_TOKEN) in your environment for zero-file startup.`,
      ].join('\n'),
    };
  }

  /**
   * Completes login for `domain` either by importing direct tokens (`access_token`, `refresh_token`,
   * JSON token bundle, Cookie string, or `Bearer <jwt>`) without requiring a pending PKCE session,
   * or by exchanging a pending PKCE callback authorization code at the domain's OAuth token endpoint.
   */
  public async completeLogin(
    input: string | DirectTokenInput,
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<LoginCompleteResult> {
    const config = getDomainConfig(domain);
    const primaryEndpoints = resolveOAuthEndpoints(config);
    if (!primaryEndpoints) {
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

    const endpoints =
      resolveOAuthEndpoints(config, pending.authProvider === 'cognito') ?? primaryEndpoints;
    const { code } = parseCallbackInput(rawRedirectOrCode!, pending.state);
    const tokenUrl = `${endpoints.authBaseUrl}${endpoints.tokenPath}`;
    const startGeneration = this.getCredentialGeneration(domain);

    let tokenResponse: OAuthTokenResponse;
    try {
      tokenResponse = await this.httpClient.requestJson<OAuthTokenResponse>({
        url: tokenUrl,
        method: 'POST',
        domain,
        form: {
          grant_type: 'authorization_code',
          client_id: endpoints.clientId,
          code,
          redirect_uri: pending.redirectUri,
          code_verifier: pending.codeVerifier,
        },
      });
    } catch (error) {
      const safeErrorMsg = redactSensitiveText(
        error instanceof Error ? error.message : String(error)
      );
      throw new OlxAuthError(
        `Failed to exchange authorization code for tokens on ${domain}: ${safeErrorMsg}`,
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
      authProvider: endpoints.provider,
    };

    const previousAutoRefresh = await this.withCredentialLock(domain, async () => {
      if (this.getCredentialGeneration(domain) !== startGeneration) {
        throw new OlxAuthError(
          `Login for ${domain} was superseded or logged out while completing authentication.`
        );
      }
      const prevAutoRefresh = await this.storage.getAutoRefreshState(domain);
      const supersededHash = this.getCurrentEnvHashForDomain(domain);
      await this.storage.saveTokens(
        stored,
        supersededHash ? { supersededEnvTokenHash: supersededHash } : undefined
      );
      if (supersededHash) {
        this.recordSupersededEnvHash(domain, supersededHash);
      }
      this.envSessionTokens.delete(domain);
      await this.storage.clearAutoRefreshState(domain);
      this.bumpCredentialGeneration(domain);
      await this.recordDiskSyncState(domain, stored);
      return prevAutoRefresh;
    });

    if (previousAutoRefresh?.requiresManualIntervention) {
      void this.alertNotifier
        .notify('refresh_recovered', domain, {
          message: `OLX session for ${domain} recovered via manual login.`,
          expiresAt: formatSafeIsoDate(stored.expiresAt),
        })
        .catch(() => undefined);
    }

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
    const config = getDomainConfig(domain);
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
          accessToken,
          authProvider: detectAuthProviderFromToken(accessToken, config),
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
          authProvider: detectAuthProviderFromToken(accessToken, config),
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

    const previousAutoRefresh = await this.withCredentialLock(domain, async () => {
      if (ranNetworkGrant && this.getCredentialGeneration(domain) !== startGeneration) {
        throw new OlxAuthError(
          `Login for ${domain} was superseded or logged out while completing authentication.`
        );
      }
      const prevAutoRefresh = await this.storage.getAutoRefreshState(domain);
      const supersededHash = this.getCurrentEnvHashForDomain(domain);
      await this.storage.saveTokens(
        stored,
        supersededHash ? { supersededEnvTokenHash: supersededHash } : undefined
      );
      if (supersededHash) {
        this.recordSupersededEnvHash(domain, supersededHash);
      }
      this.envSessionTokens.delete(domain);
      await this.storage.clearAutoRefreshState(domain);
      this.bumpCredentialGeneration(domain);
      await this.recordDiskSyncState(domain, stored);
      return prevAutoRefresh;
    });

    if (previousAutoRefresh?.requiresManualIntervention) {
      void this.alertNotifier
        .notify('refresh_recovered', domain, {
          message: `OLX session for ${domain} recovered via manual token import.`,
          expiresAt: formatSafeIsoDate(stored.expiresAt),
        })
        .catch(() => undefined);
    }

    logger.info(`Successfully imported authentication tokens for ${domain}`);

    return this.toLoginCompleteResult(stored, stored.obtainedAt);
  }

  /**
   * Formats a `StoredTokenSet` into the public `LoginCompleteResult` summary.
   */
  private toLoginCompleteResult(stored: StoredTokenSet, now = Date.now()): LoginCompleteResult {
    const config = getDomainConfig(stored.domain);
    return {
      domain: stored.domain,
      authProvider: stored.authProvider ?? config.authProvider ?? 'cognito',
      authenticated: true,
      expiresAt: formatSafeIsoDate(stored.expiresAt) ?? '',
      expiresInSeconds: Math.max(0, Math.floor((stored.expiresAt - now) / 1000)),
      hasRefreshToken: Boolean(stored.refreshToken),
      storagePath: this.storage.getFilePath(),
    };
  }

  /**
   * Returns the current authentication state, token expiration, refresh capability,
   * and non-secret `autoRefresh` telemetry for `domain`.
   */
  public async getAuthStatus(domain: OlxDomain = DEFAULT_DOMAIN): Promise<AuthStatusResult> {
    const config = getDomainConfig(domain);
    const storagePath = this.storage.getFilePath();
    const now = Date.now();
    const autoRefresh = await this.buildAutoRefreshInfo(domain);
    const pending = await this.storage.getPendingPkce(domain);
    const hasValidPendingLogin = Boolean(pending && now - pending.createdAt <= PKCE_TTL_MS);

    let envCreds: EnvCredentialsSnapshot | undefined;
    try {
      envCreds = this.getEnvCredentials(domain);
    } catch {
      envCreds = undefined;
    }

    const snapshot = await this.storage.getDomainStoreSnapshot(domain);

    if (envCreds && !this.isEnvSuperseded(domain, envCreds, snapshot.supersededEnvTokenHash)) {
      const envRefreshHash = envCreds.refreshToken
        ? hashEnvToken(envCreds.refreshToken)
        : undefined;
      const persistedMatches = Boolean(
        envRefreshHash && snapshot.tokens?.envSourceHash === envRefreshHash
      );
      const cached = this.envSessionTokens.get(domain);
      const useCached =
        cached &&
        cached.fingerprint === envCreds.fingerprint &&
        (!persistedMatches ||
          !snapshot.tokens ||
          cached.tokens.obtainedAt > snapshot.tokens.obtainedAt);
      const envTokens =
        persistedMatches && snapshot.tokens && !useCached
          ? snapshot.tokens
          : this.resolveEnvTokenSet(domain, envCreds);

      const hasAccessToken = Boolean(envTokens.accessToken);
      const remainingMs = hasAccessToken ? envTokens.expiresAt - now : 0;
      const isExpired = !hasAccessToken || remainingMs <= 0;

      const envExpIso = hasAccessToken ? formatSafeIsoDate(envTokens.expiresAt) : undefined;
      return {
        domain,
        authenticated: (!isExpired && hasAccessToken) || Boolean(envTokens.refreshToken),
        source: 'env',
        authProvider: envTokens.authProvider ?? config.authProvider,
        isExpired,
        ...(envExpIso ? { expiresAt: envExpIso } : {}),
        ...(hasAccessToken
          ? { expiresInSeconds: Math.max(0, Math.floor(remainingMs / 1000)) }
          : {}),
        hasRefreshToken: Boolean(envTokens.refreshToken),
        hasPendingLogin: hasValidPendingLogin,
        storagePath,
        autoRefresh,
      };
    }

    const tokens = snapshot.tokens;
    if (!tokens) {
      return {
        domain,
        authenticated: false,
        source: 'none',
        ...(config.supportsAuth && config.authProvider ? { authProvider: config.authProvider } : {}),
        isExpired: false,
        hasRefreshToken: false,
        hasPendingLogin: hasValidPendingLogin,
        storagePath,
        autoRefresh,
      };
    }

    const remainingMs = tokens.expiresAt - now;
    const isExpired = !tokens.accessToken || remainingMs <= 0;

    const storedExpIso = tokens.accessToken ? formatSafeIsoDate(tokens.expiresAt) : undefined;
    return {
      domain,
      authenticated: (!isExpired && Boolean(tokens.accessToken)) || Boolean(tokens.refreshToken),
      source: 'stored',
      authProvider: tokens.authProvider ?? detectAuthProviderFromToken(tokens.accessToken, config),
      isExpired,
      ...(storedExpIso ? { expiresAt: storedExpIso } : {}),
      ...(tokens.accessToken
        ? { expiresInSeconds: Math.max(0, Math.floor(remainingMs / 1000)) }
        : {}),
      hasRefreshToken: Boolean(tokens.refreshToken),
      hasPendingLogin: hasValidPendingLogin,
      storagePath,
      autoRefresh,
    };
  }

  /**
   * Clears stored authentication tokens for a specific domain or all domains if omitted.
   */
  public async logout(
    domain?: OlxDomain
  ): Promise<{ cleared: boolean; storagePath: string; envSessionActive: boolean }> {
    const envDomain = this.resolveEnvAuthDomain();
    const checkDomain = domain ?? envDomain;
    let envSessionActive = false;
    try {
      const envCreds = this.getEnvCredentials(checkDomain);
      if (envCreds) {
        const snapshot = await this.storage.getDomainStoreSnapshot(checkDomain);
        envSessionActive = !this.isEnvSuperseded(
          checkDomain,
          envCreds,
          snapshot.supersededEnvTokenHash
        );
      }
    } catch {
      envSessionActive = false;
    }

    if (domain) {
      return this.withCredentialLock(domain, async () => {
        const cleared = await this.storage.clearDomain(domain);
        this.envSessionTokens.delete(domain);
        this.supersededEnvHashes.delete(domain);
        this.bumpCredentialGeneration(domain);
        await this.recordDiskSyncState(domain, undefined);
        return { cleared, storagePath: this.storage.getFilePath(), envSessionActive };
      });
    }

    return this.withAllCredentialLocks(async () => {
      await this.storage.clearAll();
      this.envSessionTokens.clear();
      this.supersededEnvHashes.clear();
      for (const d of SUPPORTED_DOMAINS) {
        this.bumpCredentialGeneration(d);
        this.lastKnownFileMtimeMs.delete(d);
        this.lastKnownTokenFingerprint.set(d, 'none');
      }
      return { cleared: true, storagePath: this.storage.getFilePath(), envSessionActive };
    });
  }

  /**
   * Returns a valid, non-expired `access_token` for `domain`, transparently refreshing
   * it via `refresh_token`, env bootstrap, hot-reloaded `auth.json`, or `SessionRefreshProvider`
   * if it is expired or within 60 seconds of expiring.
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

    const { tokens, generation, envActive } = await this.withCredentialLock(domain, async () => {
      const session = await this.resolveActiveSession(domain);
      return {
        tokens: session.tokens,
        generation: this.getCredentialGeneration(domain),
        envActive: session.envActive,
      };
    });

    if (!tokens) {
      if (!envActive && this.getEffectiveRefreshProvider()) {
        const refreshed = await this.refreshAccessTokenWithGeneration(domain, undefined, 'missing');
        return {
          accessToken: refreshed.tokens.accessToken,
          generation: refreshed.generation,
          switched: refreshed.switched || refreshed.generation !== generation,
        };
      }
      throw new OlxAuthError(
        `Not authenticated for ${domain}. Please run login_start and login_complete first.`
      );
    }

    if (tokens.accessToken && Date.now() < tokens.expiresAt - EXPIRY_BUFFER_MS) {
      this.maybeNotifyExpiryWarning(domain, tokens);
      return { accessToken: tokens.accessToken, generation, switched: false };
    }

    if (!tokens.refreshToken) {
      if (!envActive && this.getEffectiveRefreshProvider()) {
        const refreshed = await this.refreshAccessTokenWithGeneration(domain, undefined, 'expired');
        return {
          accessToken: refreshed.tokens.accessToken,
          generation: refreshed.generation,
          switched: refreshed.switched || refreshed.generation !== generation,
        };
      }
      if (envActive) {
        void this.alertNotifier
          .notify('expiry_warning', domain, {
            message: `OLX_ACCESS_TOKEN for ${domain} expired and OLX_REFRESH_TOKEN is not set.`,
          })
          .catch(() => undefined);
      }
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
   * Forces a silent OAuth 2.0 `refresh_token` grant (or external fallback) for `domain`,
   * deduplicating concurrent calls and returning both the resulting token set and generation.
   */
  private async refreshAccessTokenWithGeneration(
    domain: OlxDomain,
    expectedGeneration?: number,
    fallbackReason?: SessionRefreshReason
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

    const refreshPromise = this.performTokenRefresh(
      domain,
      entry,
      expectedGeneration,
      fallbackReason
    ).finally(() => {
      if (this.inFlightRefreshes.get(domain) === entry) {
        this.inFlightRefreshes.delete(domain);
      }
    });

    entry.promise = refreshPromise;
    this.inFlightRefreshes.set(domain, entry);
    return refreshPromise;
  }

  /**
   * Executes the underlying `grant_type=refresh_token` POST request (with optional
   * `SessionRefreshProvider` fallback when `refresh_token` is missing or rejected)
   * while checking per-domain credential generations under `withCredentialLock`.
   */
  private async performTokenRefresh(
    domain: OlxDomain,
    entry: InFlightRefreshEntry,
    expectedGeneration?: number,
    fallbackReason?: SessionRefreshReason
  ): Promise<RefreshWithGenerationResult> {
    const { startGeneration, existing, envCreds } = await this.withCredentialLock(domain, async () => {
      const expectedQueuedGen = expectedGeneration ?? entry.queuedGeneration;
      const preSyncGen = this.getCredentialGeneration(domain);
      if (this.inFlightRefreshes.get(domain) !== entry || preSyncGen !== expectedQueuedGen) {
        throw new OlxAuthError(
          expectedGeneration !== undefined
            ? `Credentials for ${domain} changed during the request; please repeat the operation.`
            : `Authentication session for ${domain} changed before token refresh started; please repeat the operation.`
        );
      }

      const session = await this.resolveActiveSession(domain);

      const startGen = this.getCredentialGeneration(domain);
      if (expectedGeneration !== undefined && startGen !== expectedGeneration) {
        throw new OlxAuthError(
          `Credentials for ${domain} changed during the request; please repeat the operation.`
        );
      }
      if (startGen !== entry.queuedGeneration) {
        entry.queuedGeneration = startGen;
      }
      entry.snapshotTaken = true;
      return {
        startGeneration: startGen,
        existing: session.tokens,
        envCreds: session.envCreds,
      };
    });

    if (!existing?.refreshToken) {
      if (!envCreds && this.getEffectiveRefreshProvider()) {
        return this.attemptExternalSessionRefresh(
          domain,
          fallbackReason ?? (existing ? 'expired' : 'missing'),
          startGeneration,
          existing
        );
      }
      throw new OlxAuthError(
        `Cannot refresh token for ${domain}: no refresh_token stored. Please run login_start.`
      );
    }

    logger.info(`Silently refreshing OLX access token for ${domain}`);
    let updated: StoredTokenSet;
    try {
      updated = await this.requestRefreshTokenGrant(domain, existing.refreshToken, existing);
    } catch (error) {
      if (!isRejectedRefreshGrantError(error)) {
        throw error;
      }

      const safeErr = redactSensitiveText(error instanceof Error ? error.message : String(error));
      void this.alertNotifier
        .notify('session_revoked', domain, {
          message: `OLX refresh_token for ${domain} was rejected: ${safeErr}`,
        })
        .catch(() => undefined);

      if (!envCreds && this.getEffectiveRefreshProvider()) {
        return this.attemptExternalSessionRefresh(domain, 'revoked', startGeneration, existing);
      }
      throw error;
    }

    if (envCreds) {
      return this.withCredentialLock(domain, async () => {
        const currentGeneration = this.getCredentialGeneration(domain);
        if (currentGeneration !== startGeneration) {
          const { tokens: newer } = await this.resolveActiveSession(domain);
          if (!newer) {
            throw new OlxAuthError(
              `Authentication session for ${domain} was cleared while refreshing.`
            );
          }
          return { tokens: newer, generation: currentGeneration, switched: true };
        }
        const envSourceHash = envCreds.refreshToken
          ? hashEnvToken(envCreds.refreshToken)
          : undefined;
        const persistedEnvTokens: StoredTokenSet = {
          ...updated,
          ...(envSourceHash !== undefined ? { envSourceHash } : {}),
        };
        this.envSessionTokens.set(domain, {
          fingerprint: envCreds.fingerprint,
          tokens: persistedEnvTokens,
        });
        if (envSourceHash !== undefined) {
          try {
            await this.storage.saveTokens(persistedEnvTokens);
            await this.recordDiskSyncState(domain, persistedEnvTokens);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') {
              logger.warn(
                `Unable to persist rotated env session tokens for ${domain} (${code}); continuing in memory`,
                { domain, code }
              );
            } else {
              throw error;
            }
          }
        }
        return { tokens: persistedEnvTokens, generation: currentGeneration, switched: false };
      });
    }

    const result = await this.withCredentialLock(domain, async () => {
      const currentGeneration = this.getCredentialGeneration(domain);
      if (currentGeneration !== startGeneration) {
        const newer = await this.storage.getTokens(domain);
        if (!newer) {
          throw new OlxAuthError(
            `Authentication session for ${domain} was cleared while refreshing.`
          );
        }
        return { tokens: newer, generation: currentGeneration, switched: true, recovered: false };
      }

      const prevAutoRefresh = await this.storage.getAutoRefreshState(domain);
      await this.storage.saveTokens(updated);
      if (prevAutoRefresh?.requiresManualIntervention) {
        await this.storage.clearAutoRefreshState(domain);
      }
      await this.recordDiskSyncState(domain, updated);
      return {
        tokens: updated,
        generation: currentGeneration,
        switched: false,
        recovered: Boolean(prevAutoRefresh?.requiresManualIntervention),
      };
    });

    if (result.recovered) {
      void this.alertNotifier
        .notify('refresh_recovered', domain, {
          message: `OLX session for ${domain} recovered via OAuth refresh_token grant.`,
          expiresAt: formatSafeIsoDate(result.tokens.expiresAt),
        })
        .catch(() => undefined);
    }

    return {
      tokens: result.tokens,
      generation: result.generation,
      switched: result.switched,
    };
  }

  private async normalizeExternalRefreshResult(
    domain: OlxDomain,
    refreshed: string | SessionRefreshResult
  ): Promise<StoredTokenSet> {
    const config = getDomainConfig(domain);
    const now = Date.now();

    let accessToken: string | undefined;
    let refreshToken: string | undefined;
    let tokenType: string | undefined;
    let scope: string | undefined;
    let expiresAtMs: number | undefined;

    if (typeof refreshed === 'string') {
      const trimmed = refreshed.trim();
      if (!trimmed) {
        throw new OlxAuthError(
          `Session refresh provider returned an empty credential for ${domain}.`
        );
      }
      const parsed = parseDirectTokenInput(trimmed);
      if (parsed) {
        accessToken = parsed.accessToken;
        refreshToken = parsed.refreshToken;
        tokenType = parsed.tokenType;
        scope = parsed.scope;
        expiresAtMs = parsed.expiresAtMs;
      } else {
        refreshToken = validateTokenValue(trimmed, 'refresh_token');
      }
    } else {
      const explicitAccess = refreshed.accessToken
        ? validateTokenValue(refreshed.accessToken, 'access_token')
        : undefined;
      const explicitRefresh = refreshed.refreshToken
        ? validateTokenValue(refreshed.refreshToken, 'refresh_token')
        : undefined;
      const parsedCred = refreshed.credential?.trim()
        ? parseDirectTokenInput(refreshed.credential.trim())
        : undefined;
      const fallbackCredRefresh =
        refreshed.credential?.trim() && !parsedCred
          ? validateTokenValue(refreshed.credential.trim(), 'refresh_token')
          : undefined;

      accessToken = explicitAccess ?? parsedCred?.accessToken;
      refreshToken = explicitRefresh ?? parsedCred?.refreshToken ?? fallbackCredRefresh;
      tokenType = refreshed.tokenType ?? parsedCred?.tokenType;
      scope = refreshed.scope ?? parsedCred?.scope;
      expiresAtMs =
        refreshed.expiresAtMs ??
        parsedCred?.expiresAtMs ??
        (accessToken ? decodeJwtExpiryMs(accessToken) : undefined);
    }

    if (!accessToken && !refreshToken) {
      throw new OlxAuthError(
        `Session refresh provider output for ${domain} did not contain an access_token or refresh_token.`
      );
    }

    const decodedExpMs = accessToken ? decodeJwtExpiryMs(accessToken) : undefined;
    const effectiveExpiresAtMs = decodedExpMs ?? expiresAtMs;
    const needsGrant =
      !accessToken ||
      (effectiveExpiresAtMs !== undefined && effectiveExpiresAtMs <= now + EXPIRY_BUFFER_MS);

    if (needsGrant) {
      if (!refreshToken) {
        throw new OlxAuthError(
          `Session refresh provider returned an expired access_token for ${domain} without a refresh_token.`
        );
      }
      return this.requestRefreshTokenGrant(domain, refreshToken, {
        tokenType,
        scope,
        accessToken,
        authProvider: detectAuthProviderFromToken(accessToken, config),
      });
    }

    const expiresAt = this.validateExpiresAtMs(effectiveExpiresAtMs ?? now + 3600_000, domain);
    return {
      domain,
      accessToken: accessToken!,
      ...(refreshToken !== undefined ? { refreshToken } : {}),
      tokenType: tokenType ?? 'Bearer',
      expiresAt,
      obtainedAt: now,
      ...(scope !== undefined ? { scope } : {}),
      authProvider: detectAuthProviderFromToken(accessToken, config),
    };
  }

  private async attemptExternalSessionRefresh(
    domain: OlxDomain,
    reason: SessionRefreshReason,
    startGeneration: number,
    priorTokens: StoredTokenSet | undefined
  ): Promise<RefreshWithGenerationResult> {
    const provider = this.getEffectiveRefreshProvider();
    if (!provider) {
      throw new OlxAuthError(
        `Cannot refresh token for ${domain}: no refresh_token stored and no SessionRefreshProvider configured.`
      );
    }

    const nowCheck = Date.now();
    const currentAutoRefresh = await this.storage.getAutoRefreshState(domain);
    if (currentAutoRefresh?.cooldownUntil && currentAutoRefresh.cooldownUntil > nowCheck) {
      const untilIso = formatSafeIsoDate(currentAutoRefresh.cooldownUntil) ?? 'unknown';
      throw new OlxAuthError(
        `Session refresh for ${domain} is in cooldown until ${untilIso}. Re-authenticate via login_start/login_complete or wait before retrying.`
      );
    }

    const mtimeBefore = await this.storage.getFileMtimeMs();
    const priorFp = computeTokenFingerprint(priorTokens);

    try {
      const refreshed = await provider.refreshSession({ domain, reason });
      const now = Date.now();
      let finalTokens: StoredTokenSet;

      if (refreshed !== undefined) {
        finalTokens = await this.normalizeExternalRefreshResult(domain, refreshed);
      } else {
        // Push-style refresh: provider returned undefined after updating auth.json directly
        const mtimeAfter = await this.storage.getFileMtimeMs();
        const storedAfter = await this.storage.getTokens(domain);
        const fpAfter = computeTokenFingerprint(storedAfter);
        const diskUpdated =
          mtimeAfter !== undefined && (mtimeAfter !== mtimeBefore || fpAfter !== priorFp);

        if (!diskUpdated || !storedAfter) {
          throw new OlxAuthError(
            `Session refresh provider for ${domain} (${reason}) returned no credentials and did not update auth.json.`
          );
        }

        const hasValidAccess =
          Boolean(storedAfter.accessToken) && storedAfter.expiresAt > now + EXPIRY_BUFFER_MS;

        if (!hasValidAccess) {
          if (!storedAfter.refreshToken) {
            throw new OlxAuthError(
              `Updated auth.json for ${domain} has no valid access_token or refresh_token.`
            );
          }
          finalTokens = await this.requestRefreshTokenGrant(
            domain,
            storedAfter.refreshToken,
            storedAfter
          );
        } else {
          finalTokens = storedAfter;
        }
      }

      const lockOutcome = await this.withCredentialLock(domain, async () => {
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

        await this.storage.saveTokens(finalTokens);
        await this.storage.saveAutoRefreshState(domain, {
          lastAttemptAt: now,
          lastSuccessAt: now,
          requiresManualIntervention: false,
        });
        await this.recordDiskSyncState(domain, finalTokens);
        return { tokens: finalTokens, generation: currentGeneration, switched: false };
      });

      if (!lockOutcome.switched) {
        void this.alertNotifier
          .notify('refresh_recovered', domain, {
            message: `OLX session for ${domain} was refreshed automatically (${reason}).`,
            expiresAt: formatSafeIsoDate(lockOutcome.tokens.expiresAt),
          })
          .catch(() => undefined);

        logger.info(`Automatically refreshed and saved session for ${domain} (${reason})`);
      }

      return lockOutcome;
    } catch (error) {
      const wafError = findWafErrorInChain(error);
      if (wafError) {
        throw wafError;
      }

      const failNow = Date.now();
      const safeMessage = redactSensitiveText(
        error instanceof Error ? error.message : String(error)
      );

      await this.withCredentialLock(domain, async () => {
        if (this.getCredentialGeneration(domain) !== startGeneration) {
          return;
        }
        await this.storage
          .saveAutoRefreshState(domain, {
            cooldownUntil: failNow + this.refreshCooldownMs,
            lastAttemptAt: failNow,
            lastError: safeMessage.slice(0, 500),
            requiresManualIntervention: true,
          })
          .catch(() => undefined);
        await this.recordDiskSyncState(domain, await this.storage.getTokens(domain)).catch(
          () => undefined
        );
      });

      void this.alertNotifier
        .notify('refresh_failed', domain, {
          message: `Session refresh failed for ${domain} (${reason}): ${safeMessage}`,
        })
        .catch(() => undefined);

      if (error instanceof OlxAuthError) {
        throw new OlxAuthError(safeMessage, { cause: error });
      }
      throw new OlxAuthError(
        `Automatic session refresh failed for ${domain} (${reason}): ${safeMessage}`,
        { cause: error }
      );
    }
  }

  /**
   * Executes a `grant_type=refresh_token` POST at the resolved Auth0 (`/oauth/token`)
   * or legacy Cognito (`/oauth2/token`) endpoint and returns the resulting `StoredTokenSet`.
   */
  private async requestRefreshTokenGrant(
    domain: OlxDomain,
    refreshToken: string,
    fallback?: {
      tokenType?: string | undefined;
      scope?: string | undefined;
      accessToken?: string | undefined;
      authProvider?: AuthProviderType | undefined;
    }
  ): Promise<StoredTokenSet> {
    const config = getDomainConfig(domain);
    const preferLegacyCognito = Boolean(
      config.legacyAuth &&
        (fallback?.authProvider === 'cognito' ||
          (fallback?.accessToken &&
            decodeJwtIssuer(fallback.accessToken)?.startsWith('https://cognito-idp.')))
    );

    const endpoints = resolveOAuthEndpoints(config, preferLegacyCognito);
    if (!endpoints) {
      throw new OlxAuthError(`Domain ${domain} does not have OAuth configuration.`);
    }

    const tokenUrl = `${endpoints.authBaseUrl}${endpoints.tokenPath}`;

    let response: OAuthTokenResponse;
    try {
      response = await this.httpClient.requestJson<OAuthTokenResponse>({
        url: tokenUrl,
        method: 'POST',
        domain,
        form: {
          grant_type: 'refresh_token',
          client_id: endpoints.clientId,
          refresh_token: refreshToken,
        },
      });
    } catch (error) {
      if (error instanceof OlxWafError) {
        throw error;
      }
      const safeErrorMsg = redactSensitiveText(
        error instanceof Error ? error.message : String(error)
      );
      throw new OlxAuthError(
        `Automatic token refresh failed for ${domain}: ${safeErrorMsg}. Please re-authenticate using login_start.`,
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
      authProvider: endpoints.provider,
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
