import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAlertSafeDnsLookup,
  DEFAULT_ALERT_MIN_INTERVAL_MS,
  MAX_ALERT_TIMEOUT_MS,
  SessionAlertNotifier,
  validateAlertWebhookUrl,
} from '../../src/auth/alerts.js';
import {
  AuthManager,
  MAX_TIMER_MS,
  MIN_KEEPALIVE_INTERVAL_MS,
} from '../../src/auth/manager.js';
import {
  createDefaultRefreshProviderFromEnv,
  ExecFileSessionRefreshProvider,
  MAX_REFRESH_TIMEOUT_MS,
  parseRefreshCommandSpec,
  type ExecFileExecutor,
} from '../../src/auth/refresh-providers.js';
import { AuthStorage, hashEnvToken } from '../../src/auth/storage.js';
import {
  AUTH0_DEFAULT_SCOPE,
  COGNITO_DEFAULT_SCOPE,
  DOMAIN_CONFIGS,
  type OlxDomain,
} from '../../src/config/domains.js';
import {
  OlxHttpClient,
  type HttpRequester,
  type SessionRefreshProvider,
} from '../../src/http/client.js';
import { OlxApiError, OlxAuthError, OlxError } from '../../src/http/errors.js';
import { createOlxMcpServer } from '../../src/server.js';
import { performHealthCheck } from '../../src/tools/health.tools.js';
import { maskProxyUrl, redactSensitiveText } from '../../src/utils/formatters.js';

function createJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' }), 'utf8').toString(
    'base64url'
  );
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${header}.${body}.sig-test`;
}

const RESILIENCE_ENV_KEYS = [
  'OLX_REFRESH_TOKEN',
  'OLX_ACCESS_TOKEN',
  'OLX_AUTH_DOMAIN',
  'OLX_AUTH_REFRESH_CMD',
  'OLX_AUTH_REFRESH_TIMEOUT_MS',
  'OLX_AUTH_REFRESH_COOLDOWN_MS',
  'OLX_ALERT_WEBHOOK_URL',
  'OLX_EXPIRY_ALERT_HOURS',
  'OLX_KEEPALIVE_INTERVAL_MS',
  'OLX_LOG_LEVEL',
] as const;

describe('Session Resilience — Auth0 Migration, Env Bootstrap, mtime Reload, Fallback, Alerts & Keep-Alive', () => {
  let tempDir: string;
  let tempAuthPath: string;
  let authStorage: AuthStorage;
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
  let httpClient: OlxHttpClient;
  const savedEnv: Partial<Record<(typeof RESILIENCE_ENV_KEYS)[number], string | undefined>> = {};

  beforeEach(async () => {
    for (const key of RESILIENCE_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'olx-resilience-'));
    tempAuthPath = path.join(tempDir, 'auth.json');
    authStorage = new AuthStorage(tempAuthPath);
    mockRequester = vi.fn<HttpRequester>();
    httpClient = new OlxHttpClient({
      requester: mockRequester,
      baseRetryDelayMs: 0,
      maxRetries: 0,
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    httpClient.destroy();
    for (const key of RESILIENCE_ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  });

  describe('1. Auth0 Universal Login Migration & Legacy Cognito Compatibility', () => {
    it('routes all 5 EU atlas-v1 domains to Auth0 with per-domain client_ids and offline_access scope', async () => {
      const expectedAuth0: Array<[OlxDomain, string]> = [
        ['olx.pl', 'JkcMrs31dVPp7d6o6mribrVC26wZgbag'],
        ['olx.pt', '8nbjeeGtq5hNPpf7hLsEi8o5Y0uTLivP'],
        ['olx.ro', 'dw3D30a6jvixBTU9DbLG5zMEaXvsLBoO'],
        ['olx.bg', 'hWkqXunVUGVP9N7yL0FcdWWevYfMfVU0'],
        ['olx.ua', 'nmfsvRsnoqQCd2AWREGFS2i0ln3zecyN'],
      ];

      const authManager = new AuthManager(httpClient, authStorage);

      for (const [domain, clientId] of expectedAuth0) {
        const res = await authManager.startLogin(domain);
        const url = new URL(res.authorizationUrl);
        expect(res.authProvider).toBe('auth0');
        expect(url.origin).toBe(`https://auth.${domain}`);
        expect(url.pathname).toBe('/authorize');
        expect(url.searchParams.get('client_id')).toBe(clientId);
        expect(url.searchParams.get('scope')).toBe(AUTH0_DEFAULT_SCOPE);
        expect(url.searchParams.get('redirect_uri')).toBe(`https://www.${domain}/d/callback/`);
      }
    });

    it('keeps olx.kz and olx.uz on AWS Cognito with per-domain client_ids', async () => {
      const expectedCognito: Array<[OlxDomain, string]> = [
        ['olx.kz', '7jl3ccvll42i5dp6gb1jj98hpg'],
        ['olx.uz', '4b7edpvrarh6co2rp6lhae0jva'],
      ];

      const authManager = new AuthManager(httpClient, authStorage);

      for (const [domain, clientId] of expectedCognito) {
        const res = await authManager.startLogin(domain);
        const url = new URL(res.authorizationUrl);
        expect(res.authProvider).toBe('cognito');
        expect(url.origin).toBe(`https://login.${domain}`);
        expect(url.pathname).toBe('/oauth2/authorize');
        expect(url.searchParams.get('client_id')).toBe(clientId);
        expect(url.searchParams.get('scope')).toBe(COGNITO_DEFAULT_SCOPE);
        expect(DOMAIN_CONFIGS[domain].cognitoClientId).toBe(clientId);
      }
    });

    it('routes refresh_token grant for legacy Cognito JWT on olx.pl to login.olx.pl/oauth2/token with Cognito client_id', async () => {
      const expiredCognitoJwt = createJwt({
        iss: 'https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_dUjFuvTf4',
        exp: Math.floor(Date.now() / 1000) - 60,
      });

      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: expiredCognitoJwt,
        refreshToken: 'legacy-cognito-refresh',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 60_000,
        obtainedAt: Date.now() - 3600_000,
        authProvider: 'cognito',
      });

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'new-cognito-access',
          refresh_token: 'legacy-cognito-refresh',
          expires_in: 3600,
        }),
      });

      const authManager = new AuthManager(httpClient, authStorage);
      const token = await authManager.getValidAccessToken('olx.pl');

      expect(token).toBe('new-cognito-access');
      expect(mockRequester).toHaveBeenCalledTimes(1);
      const req = mockRequester.mock.calls[0]![0];
      expect(req.url).toBe('https://login.olx.pl/oauth2/token');
      expect(req.body).toContain('client_id=6j7elk01p32o648o1io8lvhhab');
      expect(req.body).toContain('refresh_token=legacy-cognito-refresh');
    });
  });

  describe('2. Headless Env Bootstrap (OLX_REFRESH_TOKEN / OLX_ACCESS_TOKEN / OLX_AUTH_DOMAIN)', () => {
    it('persists rotated OLX_REFRESH_TOKEN across fresh AuthManager instances with source=env and preserves domain isolation', async () => {
      process.env.OLX_REFRESH_TOKEN = 'env-refresh-initial';

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'env-access-1',
          refresh_token: 'env-refresh-rotated',
          expires_in: 3600,
        }),
      });

      const authManager = new AuthManager(httpClient, authStorage);
      const token = await authManager.getValidAccessToken('olx.pl');
      expect(token).toBe('env-access-1');
      expect(mockRequester).toHaveBeenCalledTimes(1);
      expect(mockRequester.mock.calls[0]![0].url).toBe('https://auth.olx.pl/oauth/token');
      expect(mockRequester.mock.calls[0]![0].body).toContain('refresh_token=env-refresh-initial');

      // Rotated env tokens are persisted to auth.json keyed by non-secret envSourceHash
      const rawPersisted = await fs.readFile(tempAuthPath, 'utf-8');
      expect(rawPersisted).not.toContain('env-refresh-initial');
      const storedAfterFirst = await authStorage.getTokens('olx.pl');
      expect(storedAfterFirst?.refreshToken).toBe('env-refresh-rotated');
      expect(storedAfterFirst?.envSourceHash).toBe(hashEnvToken('env-refresh-initial'));

      // Subsequent forced refresh uses the rotated refresh token and updates auth.json
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'env-access-2',
          refresh_token: 'env-refresh-rotated-2',
          expires_in: 3600,
        }),
      });
      const refreshed = await authManager.refreshAccessToken('olx.pl');
      expect(refreshed.accessToken).toBe('env-access-2');
      expect(mockRequester.mock.calls[1]![0].body).toContain('refresh_token=env-refresh-rotated');

      // Fresh AuthManager instance with the same static OLX_REFRESH_TOKEN reuses persisted rotated tokens
      // without replaying the dead initial token, while preserving source: 'env'
      const restartedManager = new AuthManager(httpClient, new AuthStorage(tempAuthPath));
      const restartedToken = await restartedManager.getValidAccessToken('olx.pl');
      expect(restartedToken).toBe('env-access-2');
      expect(mockRequester).toHaveBeenCalledTimes(2);

      const restartedStatus = await restartedManager.getAuthStatus('olx.pl');
      expect(restartedStatus.authenticated).toBe(true);
      expect(restartedStatus.source).toBe('env');
      expect(restartedStatus.hasRefreshToken).toBe(true);

      const restartedHealth = await performHealthCheck({
        httpClient,
        authStorage: new AuthStorage(tempAuthPath),
        authManager: restartedManager,
      });
      expect(restartedHealth.authStatus['olx.pl']?.source).toBe('env');
      expect(restartedHealth.authStatus['olx.pl']?.authenticated).toBe(true);

      // Domain isolation: olx.ro is NOT authenticated by olx.pl env bootstrap
      const statusPl = await authManager.getAuthStatus('olx.pl');
      const statusRo = await authManager.getAuthStatus('olx.ro');
      expect(statusPl.authenticated).toBe(true);
      expect(statusPl.source).toBe('env');
      expect(statusRo.authenticated).toBe(false);
      expect(statusRo.source).toBe('none');

      // logout reports envSessionActive: true
      const logoutRes = await authManager.logout('olx.pl');
      expect(logoutRes.envSessionActive).toBe(true);
    });

    it.each(['EROFS', 'EACCES'] as const)(
      'falls back cleanly to in-memory env session when persisting rotated OLX_REFRESH_TOKEN fails with %s',
      async (fsErrorCode) => {
        process.env.OLX_REFRESH_TOKEN = 'env-ro-fs-initial';
        process.env.OLX_LOG_LEVEL = 'warn';
        const stderrChunks: string[] = [];
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
          stderrChunks.push(
            typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
          );
          return true;
        });

        const readOnlyStorage = new AuthStorage(tempAuthPath);
        vi.spyOn(readOnlyStorage, 'saveTokens').mockRejectedValue(
          Object.assign(new Error(`${fsErrorCode}: read-only filesystem`), { code: fsErrorCode })
        );

        mockRequester
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              access_token: 'ro-fs-access-1',
              refresh_token: 'ro-fs-refresh-rotated-1',
              expires_in: 3600,
            }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              access_token: 'ro-fs-access-2',
              refresh_token: 'ro-fs-refresh-rotated-2',
              expires_in: 3600,
            }),
          });

        const authManager = new AuthManager(httpClient, readOnlyStorage);
        expect(await authManager.getValidAccessToken('olx.pl')).toBe('ro-fs-access-1');

        const refreshed = await authManager.refreshAccessToken('olx.pl');
        expect(refreshed.accessToken).toBe('ro-fs-access-2');
        expect(mockRequester.mock.calls[1]![0].body).toContain('refresh_token=ro-fs-refresh-rotated-1');

        const status = await authManager.getAuthStatus('olx.pl');
        expect(status.authenticated).toBe(true);
        expect(status.source).toBe('env');
        expect(stderrChunks.join('')).toContain(fsErrorCode);
      }
    );

    it('supersedes a revoked OLX_REFRESH_TOKEN after direct token import, re-enables SessionRefreshProvider, and honors a brand-new env token', async () => {
      process.env.OLX_REFRESH_TOKEN = 'revoked-env-refresh-1';

      const providerSpy = vi.fn<SessionRefreshProvider['refreshSession']>().mockResolvedValue({
        accessToken: createJwt({
          iss: 'https://auth.olx.pl/',
          exp: Math.floor(Date.now() / 1000) + 3600,
        }),
        refreshToken: 'provider-recovered-refresh',
      });
      const authManager = new AuthManager(httpClient, {
        storage: authStorage,
        sessionRefreshProvider: { refreshSession: providerSpy },
      });

      const importedJwt = createJwt({
        iss: 'https://auth.olx.pl/',
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      await authManager.completeLogin(
        { accessToken: importedJwt, refreshToken: 'manual-import-refresh' },
        'olx.pl'
      );

      // Superseded static OLX_REFRESH_TOKEN switches source to 'stored' across restarts
      const restartedManager = new AuthManager(httpClient, {
        storage: new AuthStorage(tempAuthPath),
        sessionRefreshProvider: { refreshSession: providerSpy },
      });
      const status = await restartedManager.getAuthStatus('olx.pl');
      expect(status.authenticated).toBe(true);
      expect(status.source).toBe('stored');

      const health = await performHealthCheck({
        httpClient,
        authStorage: new AuthStorage(tempAuthPath),
        authManager: restartedManager,
      });
      expect(health.authStatus['olx.pl']?.source).toBe('stored');

      // Because env is superseded, SessionRefreshProvider is re-enabled on invalid_grant
      mockRequester.mockResolvedValueOnce({
        statusCode: 400,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'invalid_grant' }),
      });
      const recovered = await restartedManager.refreshAccessToken('olx.pl');
      expect(providerSpy).toHaveBeenCalledTimes(1);
      expect(providerSpy).toHaveBeenCalledWith({ domain: 'olx.pl', reason: 'revoked' });
      expect(recovered.refreshToken).toBe('provider-recovered-refresh');

      // A brand-new OLX_REFRESH_TOKEN value still takes precedence cleanly
      process.env.OLX_REFRESH_TOKEN = 'brand-new-env-refresh-2';
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'brand-new-env-access-2',
          refresh_token: 'brand-new-env-refresh-rotated-2',
          expires_in: 3600,
        }),
      });
      const newEnvToken = await restartedManager.getValidAccessToken('olx.pl');
      expect(newEnvToken).toBe('brand-new-env-access-2');
      expect(mockRequester.mock.calls[1]![0].body).toContain(
        'refresh_token=brand-new-env-refresh-2'
      );
      expect((await restartedManager.getAuthStatus('olx.pl')).source).toBe('env');
    });

    it('uses OLX_ACCESS_TOKEN fast path without network calls and gives env precedence over stale disk auth.json', async () => {
      const freshEnvJwt = createJwt({
        iss: 'https://auth.olx.ro/',
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      process.env.OLX_AUTH_DOMAIN = 'RO';
      process.env.OLX_ACCESS_TOKEN = freshEnvJwt;
      process.env.OLX_REFRESH_TOKEN = 'env-ro-refresh';

      await authStorage.saveTokens({
        domain: 'olx.ro',
        accessToken: 'stale-disk-token',
        refreshToken: 'stale-disk-refresh',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 10_000,
        obtainedAt: Date.now() - 3600_000,
      });

      const authManager = new AuthManager(httpClient, authStorage);
      const token = await authManager.getValidAccessToken('olx.ro');
      expect(token).toBe(freshEnvJwt);
      expect(mockRequester).not.toHaveBeenCalled();

      const health = await performHealthCheck({ httpClient, authStorage, authManager });
      expect(health.authStatus['olx.ro']?.source).toBe('env');
      expect(health.authStatus['olx.ro']?.authenticated).toBe(true);
      expect(health.authStatus['olx.ro']?.hasRefreshToken).toBe(true);
    });
  });

  describe('3. Live auth.json mtime Hot-Reload & Concurrency Safety', () => {
    it('immediately picks up externally overwritten auth.json without restarting AuthManager', async () => {
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'initial-disk-token',
        refreshToken: 'initial-disk-refresh',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 300_000,
        obtainedAt: Date.now(),
      });

      const authManager = new AuthManager(httpClient, authStorage);
      expect(await authManager.getValidAccessToken('olx.pl')).toBe('initial-disk-token');
      expect(authManager.getCredentialGeneration('olx.pl')).toBe(0);

      // External writer overwrites auth.json via a second AuthStorage instance
      const externalStorage = new AuthStorage(tempAuthPath);
      await externalStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'externally-synced-token-v2',
        refreshToken: 'externally-synced-refresh-v2',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 600_000,
        obtainedAt: Date.now(),
      });

      const reloadedToken = await authManager.getValidAccessToken('olx.pl');
      expect(reloadedToken).toBe('externally-synced-token-v2');
      expect(authManager.getCredentialGeneration('olx.pl')).toBe(1);
    });

    it('recovers cleanly when an expired session is overwritten externally before next request', async () => {
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'expired-disk-token',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 10_000,
        obtainedAt: Date.now() - 3600_000,
      });

      const authManager = new AuthManager(httpClient, authStorage);
      await expect(authManager.getValidAccessToken('olx.pl')).rejects.toThrow(OlxAuthError);

      const externalStorage = new AuthStorage(tempAuthPath);
      await externalStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'fresh-external-token',
        refreshToken: 'fresh-external-refresh',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 1800_000,
        obtainedAt: Date.now(),
      });

      expect(await authManager.getValidAccessToken('olx.pl')).toBe('fresh-external-token');
      expect(mockRequester).not.toHaveBeenCalled();
    });
  });

  describe('4. Pluggable SessionRefreshProvider & Persisted 30-Min Cooldown Breaker', () => {
    it('invokes SessionRefreshProvider on missing credentials and on Auth0 invalid_grant/400, deduplicated single-flight', async () => {
      const providerSpy = vi.fn<SessionRefreshProvider['refreshSession']>().mockResolvedValue({
        accessToken: createJwt({ exp: Math.floor(Date.now() / 1000) + 3600 }),
        refreshToken: 'provider-refresh-1',
      });
      const provider: SessionRefreshProvider = { refreshSession: providerSpy };

      const authManager = new AuthManager(httpClient, {
        storage: authStorage,
        sessionRefreshProvider: provider,
      });

      // Concurrent calls with empty auth.json -> single-flight provider call with reason 'missing'
      const [t1, t2] = await Promise.all([
        authManager.getValidAccessToken('olx.pl'),
        authManager.getValidAccessToken('olx.pl'),
      ]);
      expect(t1).toBe(t2);
      expect(providerSpy).toHaveBeenCalledTimes(1);
      expect(providerSpy).toHaveBeenCalledWith({ domain: 'olx.pl', reason: 'missing' });

      // Simulate Auth0 rejecting refresh_token with 400 invalid_grant
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'expired-tok',
        refreshToken: 'revoked-refresh',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 5_000,
        obtainedAt: Date.now() - 3600_000,
      });

      mockRequester.mockResolvedValueOnce({
        statusCode: 400,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'invalid_grant', error_description: 'Unknown or invalid refresh token.' }),
      });
      providerSpy.mockResolvedValueOnce({
        accessToken: 'recovered-after-revocation',
        refreshToken: 'fresh-refresh-2',
        expiresAtMs: Date.now() + 3600_000,
      });

      const recovered = await authManager.getValidAccessToken('olx.pl');
      expect(recovered).toBe('recovered-after-revocation');
      expect(providerSpy).toHaveBeenCalledTimes(2);
      expect(providerSpy).toHaveBeenLastCalledWith({ domain: 'olx.pl', reason: 'revoked' });
    });

    it('does NOT invoke SessionRefreshProvider or set cooldown on transient 503 or network errors', async () => {
      const providerSpy = vi.fn<SessionRefreshProvider['refreshSession']>();
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'expired-tok',
        refreshToken: 'valid-refresh',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 5_000,
        obtainedAt: Date.now() - 3600_000,
      });

      mockRequester.mockResolvedValueOnce({
        statusCode: 503,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'temporarily_unavailable' }),
      });

      const authManager = new AuthManager(httpClient, {
        storage: authStorage,
        sessionRefreshProvider: { refreshSession: providerSpy },
      });

      await expect(authManager.getValidAccessToken('olx.pl')).rejects.toThrow(OlxAuthError);
      expect(providerSpy).not.toHaveBeenCalled();
      expect(await authStorage.getAutoRefreshState('olx.pl')).toBeUndefined();
    });

    it('persists 30-min cooldown across AuthManager instances, clamps OLX_AUTH_REFRESH_COOLDOWN_MS, and clears on completeLogin', async () => {
      process.env.OLX_AUTH_REFRESH_COOLDOWN_MS = '999999999999';
      const notifySpy = vi.fn().mockResolvedValue(true);
      const fakeNotifier = {
        notify: notifySpy,
        isEnabled: () => true,
        getMaskedWebhookUrl: () => 'https://alerts.example.com/hook',
      } as unknown as SessionAlertNotifier;

      const failingProvider: SessionRefreshProvider = {
        refreshSession: vi.fn().mockRejectedValue(new Error('Refresh command failed with Bearer secret-token-123')),
      };

      const manager1 = new AuthManager(httpClient, {
        storage: authStorage,
        sessionRefreshProvider: failingProvider,
        alertNotifier: fakeNotifier,
      });

      await expect(manager1.getValidAccessToken('olx.pl')).rejects.toThrow(/Bearer \*\*\*/);

      const persistedState = await authStorage.getAutoRefreshState('olx.pl');
      expect(persistedState?.requiresManualIntervention).toBe(true);
      expect(persistedState?.cooldownUntil).toBeLessThanOrEqual(Date.now() + MAX_TIMER_MS + 1_000);
      expect(persistedState?.lastError).not.toContain('secret-token-123');
      expect(notifySpy).toHaveBeenCalledWith(
        'refresh_failed',
        'olx.pl',
        expect.objectContaining({ message: expect.stringContaining('Bearer ***') })
      );

      // Second AuthManager instance sees persisted cooldown and skips provider without invoking it
      const manager2Spy = vi.fn();
      const manager2 = new AuthManager(httpClient, {
        storage: authStorage,
        sessionRefreshProvider: { refreshSession: manager2Spy },
        alertNotifier: fakeNotifier,
      });

      await expect(manager2.getValidAccessToken('olx.pl')).rejects.toThrow(/cooldown until/i);
      expect(manager2Spy).not.toHaveBeenCalled();

      // Manual completeLogin clears cooldown and emits refresh_recovered
      const freshJwt = createJwt({ exp: Math.floor(Date.now() / 1000) + 3600 });
      await manager2.completeLogin({ accessToken: freshJwt, refreshToken: 'manual-ref' }, 'olx.pl');
      expect(await authStorage.getAutoRefreshState('olx.pl')).toBeUndefined();
      expect(notifySpy).toHaveBeenCalledWith(
        'refresh_recovered',
        'olx.pl',
        expect.objectContaining({ expiresAt: expect.any(String) })
      );
    });

    it('supports push-style empty-stdout provider updating auth.json and prevents stale refresh from overwriting completeLogin', async () => {
      let releaseProvider!: () => void;

      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });

      const slowProvider: SessionRefreshProvider = {
        refreshSession: vi.fn().mockImplementation(async () => {
          markStarted();
          await new Promise<void>((resolve) => {
            releaseProvider = resolve;
          });
          // Simulate writing stale tokens out-of-band before returning undefined
          return {
            accessToken: 'stale-provider-token',
            refreshToken: 'stale-provider-ref',
            expiresAtMs: Date.now() + 3600_000,
          };
        }),
      };

      const authManager = new AuthManager(httpClient, {
        storage: authStorage,
        sessionRefreshProvider: slowProvider,
      });

      const refreshPromise = authManager.getValidAccessToken('olx.pl');
      await started;

      // User completes manual login while slow provider is still in flight
      const manualJwt = createJwt({ exp: Math.floor(Date.now() / 1000) + 7200 });
      await authManager.completeLogin({ accessToken: manualJwt, refreshToken: 'manual-winner' }, 'olx.pl');

      releaseProvider();
      const returned = await refreshPromise;
      expect(returned).toBe(manualJwt);
      const stored = await authStorage.getTokens('olx.pl');
      expect(stored?.accessToken).toBe(manualJwt);
      expect(stored?.refreshToken).toBe('manual-winner');

      // Also verify push-style (empty stdout / undefined) works cleanly when no conflict
      const pushProvider: SessionRefreshProvider = {
        refreshSession: vi.fn().mockImplementation(async () => {
          const ext = new AuthStorage(tempAuthPath);
          await ext.saveTokens({
            domain: 'olx.ro',
            accessToken: 'push-refreshed-ro-token',
            refreshToken: 'push-ro-refresh',
            tokenType: 'Bearer',
            expiresAt: Date.now() + 3600_000,
            obtainedAt: Date.now(),
          });
          return undefined;
        }),
      };

      const pushManager = new AuthManager(httpClient, {
        storage: authStorage,
        sessionRefreshProvider: pushProvider,
      });
      expect(await pushManager.getValidAccessToken('olx.ro')).toBe('push-refreshed-ro-token');
    });
  });

  describe('5. ExecFileSessionRefreshProvider Security & Redaction', () => {
    it('rejects shell metacharacters, empty specs, and malformed JSON argv specs', () => {
      for (const bad of [
        '',
        '   ',
        '/usr/bin/refresh && rm -rf /',
        '/usr/bin/refresh; id',
        '/usr/bin/refresh | cat',
        '$(whoami)',
        '["/usr/bin/refresh", ',
        '[]',
        '[""]',
        '["/usr/bin/ok", "bad\0arg"]',
      ]) {
        expect(() => parseRefreshCommandSpec(bad)).toThrow(OlxAuthError);
      }

      expect(parseRefreshCommandSpec('/usr/local/bin/refresh-olx')).toEqual({
        command: '/usr/local/bin/refresh-olx',
        args: [],
      });
      expect(parseRefreshCommandSpec('["/usr/bin/python3", "/opt/refresh.py", "--fast"]')).toEqual({
        command: '/usr/bin/python3',
        args: ['/opt/refresh.py', '--fast'],
      });
    });

    it('invokes executor with shell: false, --platform=olx, OLX_REFRESH_* env, and redacts secrets/cmd/args on error', async () => {
      const stderrChunks: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      });
      process.env.OLX_LOG_LEVEL = 'error';

      const executor = vi.fn<ExecFileExecutor>().mockResolvedValueOnce({
        stdout: JSON.stringify({
          access_token: 'cmd-access-1',
          refresh_token: 'cmd-refresh-1',
          expires_in: 3600,
        }),
        stderr: '',
      });

      const provider = new ExecFileSessionRefreshProvider({
        commandSpec: '["/opt/secret-dir/refresh-olx.py", "--secret-flag=abc123"]',
        timeoutMs: 12_000,
        executor,
      });

      const res = await provider.refreshSession({ domain: 'olx.pl', reason: 'revoked' });
      expect(res).toMatchObject({
        accessToken: 'cmd-access-1',
        refreshToken: 'cmd-refresh-1',
      });
      expect(executor).toHaveBeenCalledWith(
        '/opt/secret-dir/refresh-olx.py',
        ['--secret-flag=abc123', '--platform=olx', '--domain=olx.pl', '--reason=revoked'],
        expect.objectContaining({
          shell: false,
          timeout: 12_000,
          env: expect.objectContaining({
            OLX_REFRESH_DOMAIN: 'olx.pl',
            OLX_REFRESH_REASON: 'revoked',
          }),
        })
      );

      // Failure path redacts command path, args, and tokens
      executor.mockRejectedValueOnce(
        Object.assign(
          new Error(
            'Command failed: /opt/secret-dir/refresh-olx.py --secret-flag=abc123\naccess_token=topsecret999'
          ),
          {
            code: 1,
            stderr: 'Failed using --secret-flag=abc123 and Bearer super-secret-jwt-value',
          }
        )
      );

      await expect(
        provider.refreshSession({ domain: 'olx.pl', reason: 'expired' })
      ).rejects.toThrow(OlxAuthError);

      const logged = stderrChunks.join('');
      expect(logged).not.toContain('/opt/secret-dir/refresh-olx.py');
      expect(logged).not.toContain('--secret-flag=abc123');
      expect(logged).not.toContain('topsecret999');
      expect(logged).not.toContain('super-secret-jwt-value');
      expect(logged).toContain('[redacted]');
    });

    it('clamps OLX_AUTH_REFRESH_TIMEOUT_MS to [1_000, 2_147_483_647]', () => {
      process.env.OLX_AUTH_REFRESH_CMD = '/usr/local/bin/refresh';
      process.env.OLX_AUTH_REFRESH_TIMEOUT_MS = '999999999999';

      const provider = createDefaultRefreshProviderFromEnv() as ExecFileSessionRefreshProvider;
      expect(provider).toBeInstanceOf(ExecFileSessionRefreshProvider);
      expect((provider as unknown as { timeoutMs: number }).timeoutMs).toBe(
        MAX_REFRESH_TIMEOUT_MS
      );
    });
  });

  describe('6. SSRF-Safe Webhook Alerts (SessionAlertNotifier)', () => {
    it('allows https:// and loopback http:// URLs, masks query/hash, and rejects unsafe targets', () => {
      expect(validateAlertWebhookUrl('https://ntfy.homelab.local/olx?token=abc').hostname).toBe(
        'ntfy.homelab.local'
      );
      expect(validateAlertWebhookUrl('http://127.0.0.1:8080/hook').hostname).toBe('127.0.0.1');
      expect(validateAlertWebhookUrl('http://localhost:9000/hook').hostname).toBe('localhost');
      expect(validateAlertWebhookUrl('http://[::1]:9000/hook').hostname).toBe('[::1]');

      const notifier = new SessionAlertNotifier({
        webhookUrl: 'https://hooks.example.com/notify?token=secret-param#frag',
        fetcher: vi.fn() as unknown as typeof fetch,
      });
      expect(notifier.isEnabled()).toBe(true);
      expect(notifier.getMaskedWebhookUrl()).toBe('https://hooks.example.com/***');
      expect(notifier.getMaskedWebhookUrl()).not.toContain('/notify');

      for (const bad of [
        '',
        'http://192.168.1.50/hook',
        'http://hooks.example.com/hook',
        'file:///etc/passwd',
        'https://user:pass@hooks.example.com/hook',
        'https://metadata.google.internal/computeMetadata/v1/',
        'https://metadata.goog/computeMetadata/v1/',
        'https://0.0.0.0/hook',
        'https://169.254.169.254/latest/meta-data/',
        'https://[fe80::1]/hook',
        'https://[fd00:ec2::254]/latest/meta-data/',
        'https://[::ffff:169.254.169.254]/latest/meta-data/',
        'https://[::ffff:0.0.0.1]/hook',
        'https://[::169.254.169.254]/hook',
        'https://[::0.1.2.3]/hook',
      ]) {
        expect(() => validateAlertWebhookUrl(bad)).toThrow(OlxError);
      }
    });

    it('blocks 302 redirects (redirect: manual) and DNS rebinding to metadata/link-local/unspecified IPs', async () => {
      const fetcher = vi.fn().mockResolvedValue({
        ok: false,
        status: 302,
        type: 'default',
        body: { cancel: vi.fn().mockResolvedValue(undefined) },
      });

      // DNS rebinding block
      const rebindingNotifier = new SessionAlertNotifier({
        webhookUrl: 'https://rebind.attacker.example/hook?key=secret',
        fetcher: fetcher as unknown as typeof fetch,
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
      });
      expect(
        await rebindingNotifier.notify('session_revoked', 'olx.pl', { message: 'revoked' })
      ).toBe(false);
      expect(fetcher).not.toHaveBeenCalled();

      // Redirect manual block
      const redirectNotifier = new SessionAlertNotifier({
        webhookUrl: 'https://hooks.example.com/hook',
        fetcher: fetcher as unknown as typeof fetch,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      });
      expect(
        await redirectNotifier.notify('session_revoked', 'olx.pl', { message: 'revoked' })
      ).toBe(false);
      expect(fetcher).toHaveBeenCalledWith(
        'https://hooks.example.com/hook',
        expect.objectContaining({ redirect: 'manual' })
      );
    });

    it('enforces 6h rate-limit, resets on refresh_recovered, redacts query strings in errors, and emits non-secret payloads', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-13T06:00:00Z'));

      const stderrChunks: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      });
      process.env.OLX_LOG_LEVEL = 'warn';

      const fetcher = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          body: { cancel: vi.fn().mockResolvedValue(undefined) },
        })
        .mockRejectedValueOnce(
          new Error('connect failed to https://hooks.example.com/notify?token=very-secret-token-xyz')
        )
        .mockResolvedValue({
          ok: true,
          status: 200,
          body: { cancel: vi.fn().mockResolvedValue(undefined) },
        });

      const notifier = new SessionAlertNotifier({
        webhookUrl: 'https://hooks.example.com/notify?token=very-secret-token-xyz',
        fetcher: fetcher as unknown as typeof fetch,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      });

      expect(
        await notifier.notify('expiry_warning', 'olx.pl', {
          message: 'Token refresh_token=super-secret-ref expiring soon',
          remainingHours: 12,
        })
      ).toBe(true);

      // Rate-limited within 6h
      expect(
        await notifier.notify('expiry_warning', 'olx.pl', { message: 'repeat' })
      ).toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(1);

      const sentPayload = JSON.parse(fetcher.mock.calls[0]![1].body as string) as Record<
        string,
        unknown
      >;
      expect(sentPayload.service).toBe('olx-mcp-light');
      expect(sentPayload.event).toBe('expiry_warning');
      expect(sentPayload.message).not.toContain('super-secret-ref');
      expect(sentPayload.message).toContain('refresh_token=***');

      // Failed delivery on refresh_failed strips query string from logger.warn stderr
      expect(
        await notifier.notify('refresh_failed', 'olx.pl', { message: 'failed' })
      ).toBe(false);
      expect(stderrChunks.join('')).not.toContain('very-secret-token-xyz');

      // refresh_recovered resets cooldowns for expiry_warning
      expect(
        await notifier.notify('refresh_recovered', 'olx.pl', { message: 'recovered' })
      ).toBe(true);
      expect(
        await notifier.notify('expiry_warning', 'olx.pl', { message: 'post-recovery' })
      ).toBe(true);

      // Advance full 6h window
      vi.advanceTimersByTime(DEFAULT_ALERT_MIN_INTERVAL_MS + 1);
      expect(
        await notifier.notify('expiry_warning', 'olx.pl', { message: 'after-6h' })
      ).toBe(true);
    });
  });

  describe('7. Proactive Keep-Alive Timer & Lifecycle Cleanup', () => {
    it('clamps intervals to [15m, 2^31-1 ms], calls .unref(), refreshes active tokens, and cleans up on stopKeepAlive/destroy', async () => {
      vi.useFakeTimers();
      const unrefSpy = vi.fn();
      const origSetInterval = globalThis.setInterval;
      let capturedDelay: number | undefined;

      vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
        capturedDelay = ms;
        const handle = origSetInterval(fn, ms);
        handle.unref = unrefSpy as unknown as typeof handle.unref;
        return handle;
      }) as typeof setInterval);

      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'keepalive-access-1',
        refreshToken: 'keepalive-refresh-1',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3600_000,
        obtainedAt: Date.now(),
      });

      mockRequester.mockResolvedValue({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'keepalive-access-2',
          refresh_token: 'keepalive-refresh-2',
          expires_in: 3600,
        }),
      });

      const authManager = new AuthManager(httpClient, authStorage);
      expect(authManager.startKeepAlive(0, 'olx.pl')).toBe(false);
      expect(authManager.startKeepAlive(1000, 'olx.pl')).toBe(true);
      expect(capturedDelay).toBe(MIN_KEEPALIVE_INTERVAL_MS);
      expect(unrefSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(MIN_KEEPALIVE_INTERVAL_MS);
      await vi.waitFor(() => {
        expect(mockRequester).toHaveBeenCalledTimes(1);
      });

      authManager.stopKeepAlive();
      expect(authManager.isKeepAliveEnabled()).toBe(false);

      // Server factory clamps huge OLX_KEEPALIVE_INTERVAL_MS and cleans up on destroy()
      process.env.OLX_KEEPALIVE_INTERVAL_MS = '999999999999';
      const ctx = createOlxMcpServer({
        httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0 },
        authFilePath: tempAuthPath,
      });
      expect(capturedDelay).toBe(MAX_TIMER_MS);
      expect(ctx.authManager.isKeepAliveEnabled()).toBe(true);
      ctx.destroy();
      expect(ctx.authManager.isKeepAliveEnabled()).toBe(false);
    });
  });

  describe('8. Locked MCP Tool Surface & Telemetry Integration', () => {
    it('exposes autoRefresh telemetry in get_auth_status and check_health while keeping exact 15 full / 2 basic tools', async () => {
      process.env.OLX_ALERT_WEBHOOK_URL = 'https://alerts.homelab.local/olx?token=hidden-secret';
      process.env.OLX_AUTH_REFRESH_CMD = '/usr/local/bin/olx-refresh';

      const ctx = createOlxMcpServer({
        httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0 },
        authFilePath: tempAuthPath,
        enableKeepAlive: false,
      });
      const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
      await ctx.server.connect(sTransport);
      const client = new Client({ name: 'resilience-mcp-client', version: '1.0.0' });
      await client.connect(cTransport);

      try {
        const tools = await client.listTools();
        expect(tools.tools).toHaveLength(15);

        const statusRes = await client.callTool({
          name: 'get_auth_status',
          arguments: { domain: 'olx.pl' },
        });
        const statusJson = JSON.parse(
          (statusRes.content as Array<{ text: string }>)[0]!.text
        ) as {
          source: string;
          authProvider: string;
          autoRefresh: { enabled: boolean; mode: string; cooldownActive: boolean };
        };
        expect(statusJson.source).toBe('none');
        expect(statusJson.authProvider).toBe('auth0');
        expect(statusJson.autoRefresh).toEqual({
          enabled: true,
          mode: 'cmd',
          cooldownActive: false,
        });

        const healthRes = await client.callTool({
          name: 'check_health',
          arguments: { domain: 'olx.pl' },
        });
        const healthRaw = (healthRes.content as Array<{ text: string }>)[0]!.text;
        expect(healthRaw).not.toContain('hidden-secret');
        const healthJson = JSON.parse(healthRaw) as {
          autoRefresh: {
            configuredMode: string;
            webhookConfigured: boolean;
            webhookUrl: string | null;
          };
        };
        expect(healthJson.autoRefresh.configuredMode).toBe('cmd');
        expect(healthJson.autoRefresh.webhookConfigured).toBe(true);
        expect(healthJson.autoRefresh.webhookUrl).toBe('https://alerts.homelab.local/***');
        expect(healthJson.autoRefresh.webhookUrl).not.toContain('/olx');
      } finally {
        await client.close().catch(() => undefined);
        await ctx.server.close().catch(() => undefined);
        ctx.destroy();
      }
    });
  });

  describe('9. Audit Security, SSRF Pinning & Edge-Case Regressions', () => {
    it('pins socket-level DNS validation via createAlertSafeDnsLookup and delivers over real node:http without custom fetcher', async () => {
      const safeLookup = createAlertSafeDnsLookup(async (host) => {
        if (host === 'rebind.example') {
          return [
            { address: '93.184.216.34', family: 4 },
            { address: '169.254.169.254', family: 4 },
          ];
        }
        if (host === 'v6-meta.example') {
          return [{ address: 'fd00:ec2::254', family: 6 }];
        }
        if (host === 'homelab.local') {
          return [{ address: '192.168.1.20', family: 4 }];
        }
        return [{ address: '0.0.0.0', family: 4 }];
      });

      // Even single-address socket lookup (all: false) rejects when any record is disallowed
      await expect(
        new Promise((resolve, reject) => {
          safeLookup('rebind.example', { all: false }, (err, addr) =>
            err ? reject(err) : resolve(addr)
          );
        })
      ).rejects.toThrow(/Disallowed resolved IPv4/);

      await expect(
        new Promise((resolve, reject) => {
          safeLookup('v6-meta.example', { all: true }, (err, addrs) =>
            err ? reject(err) : resolve(addrs)
          );
        })
      ).rejects.toThrow(/Disallowed resolved IPv6/);

      await expect(
        new Promise((resolve, reject) => {
          safeLookup('unspec.example', {}, (err, addr) => (err ? reject(err) : resolve(addr)));
        })
      ).rejects.toThrow(/Disallowed resolved IPv4/);

      await expect(
        new Promise((resolve, reject) => {
          safeLookup('homelab.local', {}, (err, addr, family) =>
            err ? reject(err) : resolve({ addr, family })
          );
        })
      ).resolves.toEqual({ addr: '192.168.1.20', family: 4 });

      // End-to-end delivery through default node:http pinned sender (no custom fetcher)
      const receivedBodies: string[] = [];
      const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          receivedBodies.push(Buffer.concat(chunks).toString('utf8'));
          res.statusCode = 204;
          res.end();
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      try {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        const notifier = new SessionAlertNotifier({
          webhookUrl: `http://127.0.0.1:${port}/api/webhook/super-secret-hook-id`,
          timeoutMs: 999_999_999_999,
        });

        expect((notifier as unknown as { timeoutMs: number }).timeoutMs).toBe(
          MAX_ALERT_TIMEOUT_MS
        );
        expect(notifier.getMaskedWebhookUrl()).toBe(`http://127.0.0.1:${port}/***`);

        const sent = await notifier.notify('refresh_failed', 'olx.pl', {
          message: 'Webhook failed for http://127.0.0.1:' + port + '/api/webhook/super-secret-hook-id',
        });
        expect(sent).toBe(true);
        expect(receivedBodies).toHaveLength(1);
        const parsed = JSON.parse(receivedBodies[0]!) as { message: string };
        expect(parsed.message).not.toContain('super-secret-hook-id');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('masks capability-URL secret pathnames in getMaskedWebhookUrl and error logs', async () => {
      const stderrChunks: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      });
      process.env.OLX_LOG_LEVEL = 'warn';

      const slackNotifier = new SessionAlertNotifier({
        webhookUrl: 'https://hooks.slack.com/services/T000/B000/SECRET_SLACK_PATH_TOKEN',
        fetcher: vi.fn().mockRejectedValueOnce(
          new Error('POST https://hooks.slack.com/services/T000/B000/SECRET_SLACK_PATH_TOKEN failed')
        ) as unknown as typeof fetch,
        dnsLookup: async () => [{ address: '54.230.1.1', family: 4 }],
      });

      expect(slackNotifier.getMaskedWebhookUrl()).toBe('https://hooks.slack.com/***');
      await slackNotifier.notify('session_revoked', 'olx.pl', { message: 'revoked' });

      const badNotifier = new SessionAlertNotifier({
        webhookUrl: 'http://discord.com/api/webhooks/123456/SECRET_DISCORD_TOKEN?wait=true',
      });
      expect(badNotifier.isEnabled()).toBe(false);

      const logged = stderrChunks.join('');
      expect(logged).not.toContain('SECRET_SLACK_PATH_TOKEN');
      expect(logged).not.toContain('SECRET_DISCORD_TOKEN');
      expect(logged).toContain('/***');
    });

    it('keeps legacy flat auth.json without expires_at deterministic across repeated reads and 401 refresh', async () => {
      const manager = new AuthManager(httpClient, authStorage);
      const futureExpSec = Math.floor(Date.now() / 1000) + 1800;
      const flatJwt = createJwt({ exp: futureExpSec, iss: 'https://auth.olx.pl/' });

      await fs.mkdir(path.dirname(tempAuthPath), { recursive: true });
      await fs.writeFile(
        tempAuthPath,
        JSON.stringify({
          access_token: flatJwt,
          refresh_token: 'legacy-flat-refresh',
        }),
        'utf-8'
      );

      // Even without JWT exp (opaque token), mtime-derived expiry stays identical across reads
      const load1 = await authStorage.getTokens('olx.pl');
      await new Promise((resolve) => setTimeout(resolve, 25));
      const load2 = await authStorage.getTokens('olx.pl');
      expect(load1?.expiresAt).toBe(futureExpSec * 1000);
      expect(load2?.expiresAt).toBe(load1?.expiresAt);

      await fs.writeFile(
        tempAuthPath,
        JSON.stringify({
          access_token: 'opaque-legacy-token',
          refresh_token: 'legacy-flat-refresh',
        }),
        'utf-8'
      );

      const opaque1 = await authStorage.getTokens('olx.pl');
      await new Promise((resolve) => setTimeout(resolve, 25));
      const opaque2 = await authStorage.getTokens('olx.pl');
      expect(opaque1?.expiresAt).toBeGreaterThan(0);
      expect(opaque2?.expiresAt).toBe(opaque1?.expiresAt);

      // Initialize manager's disk sync baseline, then simulate 401 recovery on unchanged opaque legacy auth.json
      expect(await manager.getValidAccessToken('olx.pl')).toBe('opaque-legacy-token');
      await new Promise((resolve) => setTimeout(resolve, 25));
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'refreshed-from-opaque-legacy',
          refresh_token: 'new-flat-ref',
          expires_in: 3600,
        }),
      });
      const seenTokens: string[] = [];
      const finalToken = await manager.withAuth('olx.pl', async (token) => {
        seenTokens.push(token);
        if (seenTokens.length === 1) {
          throw new OlxApiError('Unauthorized', 401, '/api/v1/users/me');
        }
        return token;
      });
      expect(seenTokens).toEqual(['opaque-legacy-token', 'refreshed-from-opaque-legacy']);
      expect(finalToken).toBe('refreshed-from-opaque-legacy');
    });

    it('guards out-of-range expiresAt dates and late-rejecting health probe promises', async () => {
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'out-of-range-token',
        refreshToken: 'valid-refresh',
        tokenType: 'Bearer',
        expiresAt: 1e20,
        obtainedAt: Date.now(),
      });

      const manager = new AuthManager(httpClient, authStorage);
      const status = await manager.getAuthStatus('olx.pl');
      expect(status.authenticated).toBe(true);
      expect(status.expiresAt).toBeUndefined();

      const report = await performHealthCheck({
        domain: 'olx.pl',
        httpClient,
        authStorage,
      });
      expect(report.authStatus['olx.pl']?.authenticated).toBe(true);
      expect(report.authStatus['olx.pl']?.expiresAt).toBeUndefined();
    });

    it('masks passwords containing @ in fallback proxy URLs and redacts Basic/case-variant secrets', () => {
      const customProxy = maskProxyUrl('custom://proxyuser:secr@t@pass@proxy.local:8080');
      expect(customProxy).not.toContain('secr@t');
      expect(customProxy).toBe('custom://proxyuser:***@proxy.local:8080');

      const bareProxy = maskProxyUrl('proxyuser:p@ssword@proxy.local:8080');
      expect(bareProxy).not.toContain('p@ssword');
      expect(bareProxy).toBe('proxyuser:***@proxy.local:8080');

      const redacted = redactSensitiveText(
        'Authorization: Basic dXNlcjpzZWNyZXQ= ACCESS_TOKEN=tok123 code_verifier=verif999 code=ENOENT'
      );
      expect(redacted).not.toContain('dXNlcjpzZWNyZXQ=');
      expect(redacted).not.toContain('tok123');
      expect(redacted).not.toContain('verif999');
      expect(redacted).toContain('code=ENOENT');
    });

    it('refreshes cleanly on the first tick/call after an external auth.json update without spurious superseded errors', async () => {
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'initial-access-token',
        refreshToken: 'initial-refresh-token',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3600_000,
        obtainedAt: Date.now(),
      });

      const manager = new AuthManager(httpClient, authStorage);
      // Seed lastKnownFileMtimeMs / fingerprint via getValidAccessToken
      expect(await manager.getValidAccessToken('olx.pl')).toBe('initial-access-token');

      // Simulate an external sidecar updating auth.json with a newer refresh token
      const updatedPayload = {
        version: 1,
        activeDomain: 'olx.pl',
        tokens: {
          'olx.pl': {
            domain: 'olx.pl',
            accessToken: 'external-access-token',
            refreshToken: 'external-refresh-token',
            tokenType: 'Bearer',
            expiresAt: Date.now() + 3600_000,
            obtainedAt: Date.now(),
          },
        },
        pendingPkce: {},
      };
      await fs.writeFile(tempAuthPath, JSON.stringify(updatedPayload, null, 2), 'utf8');
      const futureTime = new Date(Date.now() + 5000);
      await fs.utimes(tempAuthPath, futureTime, futureTime);

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'post-reload-access',
          refresh_token: 'post-reload-refresh',
          expires_in: 3600,
        }),
      });

      const refreshed = await manager.refreshAccessToken('olx.pl');
      expect(refreshed.accessToken).toBe('post-reload-access');
      expect(refreshed.refreshToken).toBe('post-reload-refresh');
      expect(mockRequester).toHaveBeenCalledTimes(1);
      expect(String(mockRequester.mock.calls[0]?.[0]?.body ?? '')).toContain(
        'external-refresh-token'
      );
    });
  });
});
