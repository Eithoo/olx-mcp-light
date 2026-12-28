/**
 * @fileoverview Atomic persistent storage for OLX OAuth 2.0 tokens and pending PKCE sessions.
 *
 * Credentials are stored in `~/.olx/auth.json` (or `process.env.OLX_AUTH_PATH`) with
 * restrictive directory (`0o700`) and file (`0o600`) permissions. Writes are performed
 * atomically via a temporary sibling file followed by `fs.rename` to prevent partial
 * writes or corruption.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_DOMAIN, type AuthProviderType, type OlxDomain } from '../config/domains.js';
import { logger } from '../utils/logger.js';
import { decodeJwtExpiryMs } from './pkce.js';

/**
 * Persisted auto-refresh cooldown and diagnostic telemetry for a domain.
 */
export interface AutoRefreshState {
  cooldownUntil?: number;
  lastAttemptAt?: number;
  lastSuccessAt?: number;
  lastError?: string;
  requiresManualIntervention?: boolean;
}

/**
 * Computes a non-secret SHA-256 hex digest for an environment-supplied token.
 */
export function hashEnvToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * OAuth 2.0 token set persisted for a specific OLX marketplace domain.
 */
export interface StoredTokenSet {
  domain: OlxDomain;
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  /** Epoch timestamp in milliseconds when `accessToken` expires. */
  expiresAt: number;
  /** Epoch timestamp in milliseconds when the token set was acquired. */
  obtainedAt: number;
  scope?: string;
  /** OAuth 2.0 identity provider that issued these credentials (`'auth0'` or `'cognito'`). */
  authProvider?: AuthProviderType;
  /** Non-secret SHA-256 hex digest of the originating env refresh token when persisted across restarts. */
  envSourceHash?: string;
}

/**
 * Ephemeral PKCE state persisted between `login_start` and `login_complete`.
 */
export interface PendingPkceSession {
  domain: OlxDomain;
  codeVerifier: string;
  state: string;
  redirectUri: string;
  /** Epoch timestamp in milliseconds when `login_start` was invoked. */
  createdAt: number;
  /** OAuth 2.0 identity provider bound to this pending PKCE transaction. */
  authProvider?: AuthProviderType;
}

/**
 * On-disk JSON schema for `~/.olx/auth.json`.
 * Includes top-level `access_token`, `refresh_token`, and `expires_at` mirrors for
 * the active domain to maintain backwards compatibility with external scripts.
 */
export interface AuthStoreData {
  version: 1;
  activeDomain?: OlxDomain;
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
  tokens: Partial<Record<OlxDomain, StoredTokenSet>>;
  pendingPkce: Partial<Record<OlxDomain, PendingPkceSession>>;
  autoRefresh?: Partial<Record<OlxDomain, AutoRefreshState>>;
  supersededEnvTokenHashes?: Partial<Record<OlxDomain, string>>;
}

/**
 * Manages reading, writing, and clearing OLX OAuth credentials on disk.
 */
export class AuthStorage {
  private readonly filePath: string;
  /** Sequential async lock preventing concurrent read-modify-write lost updates. */
  private mutationLock: Promise<unknown> = Promise.resolve();
  private pendingCorruptBackup = false;

  /**
   * @param customFilePath - Optional override path for the auth JSON file.
   *                         Defaults to `process.env.OLX_AUTH_PATH` or `~/.olx/auth.json`.
   */
  constructor(customFilePath?: string) {
    this.filePath =
      customFilePath ??
      process.env.OLX_AUTH_PATH ??
      path.join(os.homedir(), '.olx', 'auth.json');
  }

  /**
   * Returns the resolved filesystem path of the credential store.
   */
  public getFilePath(): string {
    return this.filePath;
  }

  /**
   * Returns the credential store file's modification timestamp in ms, or `undefined` when missing.
   */
  public async getFileMtimeMs(): Promise<number | undefined> {
    try {
      const stat = await fs.stat(this.filePath);
      return stat.mtimeMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  }

  /**
   * Loads the credential store from disk, returning an empty initialized store if the file
   * does not exist, is empty, or contains corrupted JSON.
   */
  public async load(): Promise<AuthStoreData> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf-8');
      const trimmed = raw.trim();
      if (!trimmed) {
        this.pendingCorruptBackup = false;
        return {
          version: 1,
          tokens: {},
          pendingPkce: {},
        };
      }

      const parsedUnknown: unknown = JSON.parse(trimmed);
      if (!parsedUnknown || typeof parsedUnknown !== 'object' || Array.isArray(parsedUnknown)) {
        this.pendingCorruptBackup = false;
        return {
          version: 1,
          tokens: {},
          pendingPkce: {},
        };
      }
      this.pendingCorruptBackup = false;

      const parsed = parsedUnknown as Partial<AuthStoreData> & {
        domain?: OlxDomain;
        token_type?: string;
      };

      const data: AuthStoreData = {
        version: 1,
        activeDomain: parsed.activeDomain ?? parsed.domain ?? DEFAULT_DOMAIN,
        access_token: parsed.access_token,
        refresh_token: parsed.refresh_token,
        expires_at: parsed.expires_at,
        tokens:
          parsed.tokens && typeof parsed.tokens === 'object' && !Array.isArray(parsed.tokens)
            ? { ...parsed.tokens }
            : {},
        pendingPkce:
          parsed.pendingPkce &&
          typeof parsed.pendingPkce === 'object' &&
          !Array.isArray(parsed.pendingPkce)
            ? { ...parsed.pendingPkce }
            : {},
      };

      if (
        parsed.autoRefresh &&
        typeof parsed.autoRefresh === 'object' &&
        !Array.isArray(parsed.autoRefresh)
      ) {
        data.autoRefresh = { ...parsed.autoRefresh };
      }

      if (
        parsed.supersededEnvTokenHashes &&
        typeof parsed.supersededEnvTokenHashes === 'object' &&
        !Array.isArray(parsed.supersededEnvTokenHashes)
      ) {
        data.supersededEnvTokenHashes = { ...parsed.supersededEnvTokenHashes };
      }

      // Backwards compatibility when ~/.olx/auth.json contains only flat top-level fields.
      // Derive deterministic timestamps (JWT exp -> file mtime + 1h -> 0) so repeated loads
      // without disk writes do not synthesize changing expiresAt or bump credentialGenerations.
      const fallbackDomain = data.activeDomain ?? DEFAULT_DOMAIN;
      if ((parsed.access_token || parsed.refresh_token) && !data.tokens[fallbackDomain]) {
        const fileStat = await fs.stat(this.filePath).catch(() => undefined);
        const fileMtimeMs = fileStat ? Math.floor(fileStat.mtimeMs) : 0;
        const explicitExpiresAt =
          typeof parsed.expires_at === 'number' && Number.isFinite(parsed.expires_at)
            ? parsed.expires_at
            : undefined;
        const decodedJwtExp = parsed.access_token
          ? decodeJwtExpiryMs(parsed.access_token)
          : undefined;
        const validJwtExp =
          decodedJwtExp !== undefined && decodedJwtExp <= 8_640_000_000_000_000
            ? decodedJwtExp
            : undefined;
        const fallbackAccessExpiresAt = parsed.access_token
          ? (explicitExpiresAt ?? validJwtExp ?? (fileMtimeMs > 0 ? fileMtimeMs + 3600_000 : 0))
          : 0;
        data.tokens[fallbackDomain] = {
          domain: fallbackDomain,
          accessToken: parsed.access_token ?? '',
          refreshToken: parsed.refresh_token,
          tokenType: parsed.token_type ?? 'Bearer',
          expiresAt: fallbackAccessExpiresAt,
          obtainedAt: fileMtimeMs,
        };
      }

      return data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.pendingCorruptBackup = false;
        return {
          version: 1,
          tokens: {},
          pendingPkce: {},
        };
      }
      if (error instanceof SyntaxError) {
        logger.warn('Failed to parse auth storage JSON; backing up before next write', {
          path: this.filePath,
        });
        this.pendingCorruptBackup = true;
        return {
          version: 1,
          tokens: {},
          pendingPkce: {},
        };
      }
      throw error;
    }
  }

  /**
   * Atomically persists the credential store to disk with `0o600` file permissions.
   */
  public async save(data: AuthStoreData): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.chmod(dir, 0o700).catch(() => undefined);

    if (this.pendingCorruptBackup) {
      const backupPath = `${this.filePath}.corrupt.${Date.now()}`;
      try {
        const rawBytes = await fs.readFile(this.filePath);
        await fs.writeFile(backupPath, rawBytes, { mode: 0o600 });
        await fs.chmod(backupPath, 0o600).catch(() => undefined);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          logger.warn('Failed to back up corrupt auth storage JSON', {
            path: this.filePath,
            backupPath,
            code: (error as NodeJS.ErrnoException).code,
          });
        }
      } finally {
        this.pendingCorruptBackup = false;
      }
    }

    const activeDomain = data.activeDomain ?? DEFAULT_DOMAIN;
    const activeToken = data.tokens[activeDomain];

    const payload: AuthStoreData = {
      ...data,
      version: 1,
      activeDomain,
      access_token: activeToken?.accessToken,
      refresh_token: activeToken?.refreshToken,
      expires_at: activeToken?.expiresAt,
      ...(data.autoRefresh && Object.keys(data.autoRefresh).length > 0
        ? { autoRefresh: data.autoRefresh }
        : {}),
      ...(data.supersededEnvTokenHashes && Object.keys(data.supersededEnvTokenHashes).length > 0
        ? { supersededEnvTokenHashes: data.supersededEnvTokenHashes }
        : {}),
    };
    if (!data.autoRefresh || Object.keys(data.autoRefresh).length === 0) {
      delete payload.autoRefresh;
    }
    if (!data.supersededEnvTokenHashes || Object.keys(data.supersededEnvTokenHashes).length === 0) {
      delete payload.supersededEnvTokenHashes;
    }

    const serialized = JSON.stringify(payload, null, 2);
    const randomSuffix = crypto.randomBytes(6).toString('hex');
    const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.${randomSuffix}.tmp`;

    await fs.writeFile(tempPath, serialized, {
      encoding: 'utf-8',
      mode: 0o600,
    });

    try {
      await fs.rename(tempPath, this.filePath);
    } catch {
      // Fallback on Windows filesystems if atomic rename encounters transient lock
      await fs.writeFile(this.filePath, serialized, {
        encoding: 'utf-8',
        mode: 0o600,
      });
      await fs.chmod(this.filePath, 0o600).catch(() => undefined);
      await fs.unlink(tempPath).catch(() => undefined);
    }
  }

  /**
   * Retrieves the stored token set for `domain`, or `undefined` if not authenticated.
   */
  public async getTokens(domain: OlxDomain = DEFAULT_DOMAIN): Promise<StoredTokenSet | undefined> {
    return this.withMutationLock(async () => {
      const store = await this.load();
      return store.tokens[domain];
    });
  }

  /**
   * Retrieves the stored token set and any superseded environment token hash for `domain`.
   */
  public async getDomainStoreSnapshot(
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<{ tokens?: StoredTokenSet; supersededEnvTokenHash?: string }> {
    return this.withMutationLock(async () => {
      const store = await this.load();
      return {
        tokens: store.tokens[domain],
        supersededEnvTokenHash: store.supersededEnvTokenHashes?.[domain],
      };
    });
  }

  /**
   * Saves a newly acquired or refreshed token set for its domain and clears any pending PKCE session.
   */
  public async saveTokens(
    tokenSet: StoredTokenSet,
    options?: { supersededEnvTokenHash?: string }
  ): Promise<void> {
    return this.withMutationLock(async () => {
      const store = await this.load();
      store.activeDomain = tokenSet.domain;
      store.tokens[tokenSet.domain] = tokenSet;
      delete store.pendingPkce[tokenSet.domain];
      if (options?.supersededEnvTokenHash) {
        store.supersededEnvTokenHashes = {
          ...(store.supersededEnvTokenHashes ?? {}),
          [tokenSet.domain]: options.supersededEnvTokenHash,
        };
      }
      await this.save(store);
    });
  }

  /**
   * Saves a pending PKCE session initiated by `login_start` without overwriting
   * `activeDomain` or top-level token mirror fields.
   */
  public async savePendingPkce(session: PendingPkceSession): Promise<void> {
    return this.withMutationLock(async () => {
      const store = await this.load();
      store.pendingPkce[session.domain] = session;
      await this.save(store);
    });
  }

  /**
   * Retrieves the pending PKCE session for `domain`, if any.
   */
  public async getPendingPkce(
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<PendingPkceSession | undefined> {
    return this.withMutationLock(async () => {
      const store = await this.load();
      return store.pendingPkce[domain];
    });
  }

  /**
   * Clears only the pending PKCE login state for `domain` without removing active session tokens.
   */
  public async clearPendingPkce(domain: OlxDomain = DEFAULT_DOMAIN): Promise<boolean> {
    return this.withMutationLock(async () => {
      const store = await this.load();
      const hadPending = Boolean(store.pendingPkce[domain]);
      if (!hadPending) {
        return false;
      }
      delete store.pendingPkce[domain];
      await this.save(store);
      return true;
    });
  }

  /**
   * Clears stored tokens and pending PKCE state for a single domain.
   *
   * @returns `true` if any credentials or pending state existed for `domain`.
   */
  public async clearDomain(domain: OlxDomain = DEFAULT_DOMAIN): Promise<boolean> {
    return this.withMutationLock(async () => {
      const store = await this.load();
      const hadData = Boolean(
        store.tokens[domain] ||
          store.pendingPkce[domain] ||
          store.autoRefresh?.[domain] ||
          store.supersededEnvTokenHashes?.[domain]
      );
      delete store.tokens[domain];
      delete store.pendingPkce[domain];
      if (store.autoRefresh) {
        delete store.autoRefresh[domain];
      }
      if (store.supersededEnvTokenHashes) {
        delete store.supersededEnvTokenHashes[domain];
      }
      await this.save(store);
      return hadData;
    });
  }

  /**
   * Clears all stored tokens and pending PKCE sessions across all domains.
   */
  public async clearAll(): Promise<void> {
    return this.withMutationLock(async () => {
      await this.save({
        version: 1,
        tokens: {},
        pendingPkce: {},
      });
    });
  }

  /**
   * Reads persisted auto-refresh state for `domain`.
   */
  public async getAutoRefreshState(
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<AutoRefreshState | undefined> {
    return this.withMutationLock(async () => {
      const store = await this.load();
      return store.autoRefresh?.[domain];
    });
  }

  /**
   * Persists auto-refresh state for `domain` atomically.
   */
  public async saveAutoRefreshState(domain: OlxDomain, state: AutoRefreshState): Promise<void> {
    return this.withMutationLock(async () => {
      const store = await this.load();
      store.autoRefresh = {
        ...(store.autoRefresh ?? {}),
        [domain]: { ...state },
      };
      await this.save(store);
    });
  }

  /**
   * Removes persisted auto-refresh state for `domain`.
   */
  public async clearAutoRefreshState(domain: OlxDomain = DEFAULT_DOMAIN): Promise<void> {
    return this.withMutationLock(async () => {
      const store = await this.load();
      if (!store.autoRefresh?.[domain]) {
        return;
      }
      delete store.autoRefresh[domain];
      await this.save(store);
    });
  }

  /**
   * Serializes read-modify-write operations in FIFO order so concurrent updates never overwrite each other.
   */
  private withMutationLock<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.mutationLock.then(operation, operation);
    this.mutationLock = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
}
