import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthManager } from '../../src/auth/manager.js';
import { AuthStorage } from '../../src/auth/storage.js';
import { OlxHttpClient, type HttpRequester } from '../../src/http/client.js';
import { OlxApiError, OlxAuthError } from '../../src/http/errors.js';

describe('AuthManager & AuthStorage', () => {
  let tempAuthPath: string;
  let authStorage: AuthStorage;
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
  let httpClient: OlxHttpClient;
  let authManager: AuthManager;

  beforeEach(async () => {
    tempAuthPath = path.join(
      os.tmpdir(),
      `olx-auth-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
    );
    authStorage = new AuthStorage(tempAuthPath);
    mockRequester = vi.fn<HttpRequester>();
    httpClient = new OlxHttpClient({
      requester: mockRequester,
      baseRetryDelayMs: 0,
    });
    authManager = new AuthManager(httpClient, authStorage);
  });

  afterEach(async () => {
    try {
      await fs.unlink(tempAuthPath);
    } catch {
      // Ignore if file does not exist
    }
  });

  describe('startLogin', () => {
    it('returns auth.olx.pl URL with client_id, offline_access scope, code_challenge_method=S256, and stores pending PKCE', async () => {
      const result = await authManager.startLogin('olx.pl');

      expect(result.domain).toBe('olx.pl');
      expect(result.authProvider).toBe('auth0');
      expect(result.redirectUri).toBe('https://www.olx.pl/d/callback/');
      expect(result.expiresInMinutes).toBe(15);
      expect(result.state).toBeDefined();

      const parsedUrl = new URL(result.authorizationUrl);
      expect(parsedUrl.origin).toBe('https://auth.olx.pl');
      expect(parsedUrl.pathname).toBe('/authorize');
      expect(parsedUrl.searchParams.get('client_id')).toBe('JkcMrs31dVPp7d6o6mribrVC26wZgbag');
      expect(parsedUrl.searchParams.get('scope')).toContain('offline_access');
      expect(parsedUrl.searchParams.get('response_type')).toBe('code');
      expect(parsedUrl.searchParams.get('code_challenge_method')).toBe('S256');
      expect(parsedUrl.searchParams.get('code_challenge')).toBeDefined();
      expect(parsedUrl.searchParams.get('state')).toBe(result.state);
      expect(parsedUrl.searchParams.get('redirect_uri')).toBe('https://www.olx.pl/d/callback/');

      const pending = await authStorage.getPendingPkce('olx.pl');
      expect(pending).toBeDefined();
      expect(pending?.state).toBe(result.state);
      expect(pending?.codeVerifier).toBeDefined();
      expect(pending?.domain).toBe('olx.pl');
      expect(pending?.authProvider).toBe('auth0');
    });

    it('throws OlxAuthError when domain does not support auth', async () => {
      await expect(authManager.startLogin('olx.in')).rejects.toThrow(OlxAuthError);
      await expect(authManager.startLogin('olx.in')).rejects.toThrow(
        /not supported for domain "olx.in"/
      );
    });
  });

  describe('completeLogin', () => {
    it('exchanges code at /oauth2/token and saves access & refresh tokens to auth.json', async () => {
      const startResult = await authManager.startLogin('olx.pl');
      const state = startResult.state;
      const callbackUrl = `https://www.olx.pl/d/callback/?code=test-auth-code&state=${state}`;

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'mock-access-token-123',
          refresh_token: 'mock-refresh-token-456',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
      });

      const completeResult = await authManager.completeLogin(callbackUrl, 'olx.pl');

      expect(completeResult.authenticated).toBe(true);
      expect(completeResult.domain).toBe('olx.pl');
      expect(completeResult.hasRefreshToken).toBe(true);
      expect(completeResult.expiresInSeconds).toBe(3600);

      expect(mockRequester).toHaveBeenCalledTimes(1);
      const callArgs = mockRequester.mock.calls[0]![0];
      expect(callArgs.url).toBe('https://auth.olx.pl/oauth/token');
      expect(callArgs.method).toBe('POST');
      expect(callArgs.body).toContain('grant_type=authorization_code');
      expect(callArgs.body).toContain('client_id=JkcMrs31dVPp7d6o6mribrVC26wZgbag');
      expect(callArgs.body).toContain('code=test-auth-code');

      const stored = await authStorage.getTokens('olx.pl');
      expect(stored).toBeDefined();
      expect(stored?.accessToken).toBe('mock-access-token-123');
      expect(stored?.refreshToken).toBe('mock-refresh-token-456');

      const pendingAfter = await authStorage.getPendingPkce('olx.pl');
      expect(pendingAfter).toBeUndefined();
    });

    it('throws OlxAuthError if no pending PKCE session exists', async () => {
      await expect(
        authManager.completeLogin('https://www.olx.pl/d/callback/?code=some-code', 'olx.pl')
      ).rejects.toThrow(OlxAuthError);
    });

    it('throws OlxAuthError if pending PKCE session has expired (>15m)', async () => {
      await authStorage.savePendingPkce({
        domain: 'olx.pl',
        codeVerifier: 'verifier',
        state: 'my-state',
        redirectUri: 'https://www.olx.pl/d/callback/',
        createdAt: Date.now() - 16 * 60_000,
      });

      await expect(
        authManager.completeLogin(
          'https://www.olx.pl/d/callback/?code=code&state=my-state',
          'olx.pl'
        )
      ).rejects.toThrow(/expired \(>15 minutes\)/);
    });
  });

  describe('getValidAccessToken & Single-Flight Refresh Mutex', () => {
    it('returns cached token when fresh (>60s remaining)', async () => {
      const now = Date.now();
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'cached-fresh-token',
        refreshToken: 'refresh-token',
        tokenType: 'Bearer',
        expiresAt: now + 300_000,
        obtainedAt: now,
      });

      const token = await authManager.getValidAccessToken('olx.pl');
      expect(token).toBe('cached-fresh-token');
      expect(mockRequester).not.toHaveBeenCalled();
    });

    it('silently refreshes token when within 60s of expiry and deduplicates concurrent refreshes', async () => {
      const now = Date.now();
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'expiring-token',
        refreshToken: 'valid-refresh-token',
        tokenType: 'Bearer',
        expiresAt: now + 30_000,
        obtainedAt: now - 3500_000,
      });

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'refreshed-token-789',
          refresh_token: 'new-or-same-refresh-token',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
      });

      // Trigger two concurrent token retrievals; only 1 HTTP request should be dispatched
      const [token1, token2] = await Promise.all([
        authManager.getValidAccessToken('olx.pl'),
        authManager.getValidAccessToken('olx.pl'),
      ]);

      expect(token1).toBe('refreshed-token-789');
      expect(token2).toBe('refreshed-token-789');
      expect(mockRequester).toHaveBeenCalledTimes(1);

      const callArgs = mockRequester.mock.calls[0]![0];
      expect(callArgs.url).toBe('https://auth.olx.pl/oauth/token');
      expect(callArgs.body).toContain('grant_type=refresh_token');
      expect(callArgs.body).toContain('refresh_token=valid-refresh-token');

      const updated = await authStorage.getTokens('olx.pl');
      expect(updated?.accessToken).toBe('refreshed-token-789');
    });

    it('throws OlxAuthError if not authenticated', async () => {
      await expect(authManager.getValidAccessToken('olx.pl')).rejects.toThrow(OlxAuthError);
      await expect(authManager.getValidAccessToken('olx.pl')).rejects.toThrow(/Not authenticated/);
    });

    it('throws OlxAuthError when token is expired and no refresh_token exists', async () => {
      const now = Date.now();
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'expired-token',
        tokenType: 'Bearer',
        expiresAt: now - 10_000,
        obtainedAt: now - 3600_000,
      });

      await expect(authManager.getValidAccessToken('olx.pl')).rejects.toThrow(
        /no refresh_token is available/
      );
    });
  });

  describe('withAuth', () => {
    it('executes operation with access token on success', async () => {
      const now = Date.now();
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'valid-token',
        refreshToken: 'valid-refresh-token',
        tokenType: 'Bearer',
        expiresAt: now + 300_000,
        obtainedAt: now,
      });

      const op = vi.fn().mockResolvedValue('operation-result');
      const result = await authManager.withAuth('olx.pl', op);

      expect(result).toBe('operation-result');
      expect(op).toHaveBeenCalledWith('valid-token', 0);
      expect(op).toHaveBeenCalledTimes(1);
    });

    it('automatically refreshes token and retries once on HTTP 401', async () => {
      await authManager.completeLogin(
        {
          accessToken: 'stale-token',
          refreshToken: 'my-refresh-token',
        },
        'olx.pl'
      );
      expect(authManager.getCredentialGeneration('olx.pl')).toBe(1);

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'new-fresh-token-401-recovery',
          refresh_token: 'my-refresh-token',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
      });

      const op = vi
        .fn()
        .mockRejectedValueOnce(
          new OlxApiError('Unauthorized', 401, 'https://www.olx.pl/api/v1/users/me')
        )
        .mockResolvedValueOnce({ data: 'success-after-refresh' });

      const result = await authManager.withAuth('olx.pl', op);

      expect(result).toEqual({ data: 'success-after-refresh' });
      expect(op).toHaveBeenCalledTimes(2);
      expect(op).toHaveBeenNthCalledWith(1, 'stale-token', 1);
      expect(op).toHaveBeenNthCalledWith(2, 'new-fresh-token-401-recovery', 1);

      const stored = await authStorage.getTokens('olx.pl');
      expect(stored?.accessToken).toBe('new-fresh-token-401-recovery');
    });

    it('aborts 401 refresh with OlxAuthError before /oauth2/token POST when replacement completeLogin holds withCredentialLock', async () => {
      await authManager.completeLogin(
        {
          accessToken: 'initial-token',
          refreshToken: 'initial-refresh-token',
        },
        'olx.pl'
      );
      expect(authManager.getCredentialGeneration('olx.pl')).toBe(1);

      let releaseOp!: () => void;
      const opGate = new Promise<void>((resolve) => {
        releaseOp = resolve;
      });
      let notifyOpStarted!: () => void;
      const opStarted = new Promise<void>((resolve) => {
        notifyOpStarted = resolve;
      });

      const op = vi.fn().mockImplementationOnce(async () => {
        notifyOpStarted();
        await opGate;
        throw new OlxApiError('Unauthorized', 401, 'https://www.olx.pl/api/v1/users/me');
      });

      const withAuthPromise = authManager.withAuth('olx.pl', op);
      await opStarted;

      let releaseSave!: () => void;
      const saveGate = new Promise<void>((resolve) => {
        releaseSave = resolve;
      });
      let notifySaveEntered!: () => void;
      const saveEntered = new Promise<void>((resolve) => {
        notifySaveEntered = resolve;
      });

      const originalSaveTokens = authStorage.saveTokens.bind(authStorage);
      const saveSpy = vi
        .spyOn(authStorage, 'saveTokens')
        .mockImplementationOnce(async (tokens) => {
          notifySaveEntered();
          await saveGate;
          return originalSaveTokens(tokens);
        });

      const replacementPromise = authManager.completeLogin(
        {
          accessToken: 'replacement-token',
          refreshToken: 'replacement-refresh-token',
        },
        'olx.pl'
      );
      await saveEntered;

      // Replacement login holds withCredentialLock before bumping generation; trigger 401 now
      releaseOp();
      // Allow withAuth's 401 handler to queue behind withCredentialLock before releasing saveTokens
      await Promise.resolve();
      await Promise.resolve();

      releaseSave();
      await replacementPromise;
      expect(authManager.getCredentialGeneration('olx.pl')).toBe(2);

      await expect(withAuthPromise).rejects.toThrow(
        /Credentials for olx\.pl changed during the request/
      );
      expect(op).toHaveBeenCalledTimes(1);
      expect(op).toHaveBeenNthCalledWith(1, 'initial-token', 1);
      expect(mockRequester).not.toHaveBeenCalled();

      const stored = await authStorage.getTokens('olx.pl');
      expect(stored?.accessToken).toBe('replacement-token');
      saveSpy.mockRestore();
    });

    it('evicts account A queued 401 refresh on completeLogin so account B refreshAccessToken succeeds using account B refresh token', async () => {
      await authManager.completeLogin(
        {
          accessToken: 'account-a-token',
          refreshToken: 'account-a-refresh',
        },
        'olx.pl'
      );
      expect(authManager.getCredentialGeneration('olx.pl')).toBe(1);

      let releaseOp!: () => void;
      const opGate = new Promise<void>((resolve) => {
        releaseOp = resolve;
      });
      let notifyOpStarted!: () => void;
      const opStarted = new Promise<void>((resolve) => {
        notifyOpStarted = resolve;
      });

      const opA = vi.fn().mockImplementationOnce(async () => {
        notifyOpStarted();
        await opGate;
        throw new OlxApiError('Unauthorized', 401, 'https://www.olx.pl/api/v1/users/me');
      });

      const withAuthPromise = authManager.withAuth('olx.pl', opA);
      await opStarted;

      let releaseSave!: () => void;
      const saveGate = new Promise<void>((resolve) => {
        releaseSave = resolve;
      });
      let notifySaveEntered!: () => void;
      const saveEntered = new Promise<void>((resolve) => {
        notifySaveEntered = resolve;
      });

      const originalSaveTokens = authStorage.saveTokens.bind(authStorage);
      const saveSpy = vi
        .spyOn(authStorage, 'saveTokens')
        .mockImplementationOnce(async (tokens) => {
          notifySaveEntered();
          await saveGate;
          return originalSaveTokens(tokens);
        });

      const replacementPromise = authManager.completeLogin(
        {
          accessToken: 'account-b-token',
          refreshToken: 'account-b-refresh',
        },
        'olx.pl'
      );
      await saveEntered;

      // Account A hits 401 while account B's completeLogin holds withCredentialLock (snapshotTaken === false)
      releaseOp();
      await Promise.resolve();
      await Promise.resolve();

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'account-b-refreshed-token',
          refresh_token: 'account-b-rotated-refresh',
          expires_in: 3600,
        }),
      });

      releaseSave();
      await replacementPromise;
      expect(authManager.getCredentialGeneration('olx.pl')).toBe(2);

      // Account B immediately calls refreshAccessToken before/while A's queued lock unwinds
      const refreshBPromise = authManager.refreshAccessToken('olx.pl');

      await expect(withAuthPromise).rejects.toThrow(OlxAuthError);
      const refreshedB = await refreshBPromise;

      expect(refreshedB.accessToken).toBe('account-b-refreshed-token');
      expect(mockRequester).toHaveBeenCalledTimes(1);
      const tokenReq = mockRequester.mock.calls[0]![0];
      expect(tokenReq.url).toBe('https://auth.olx.pl/oauth/token');
      expect(tokenReq.body).toContain('refresh_token=account-b-refresh');
      expect(tokenReq.body).not.toContain('account-a-refresh');

      const stored = await authStorage.getTokens('olx.pl');
      expect(stored?.accessToken).toBe('account-b-refreshed-token');
      saveSpy.mockRestore();
    });

    it('evicts account A queued public refreshAccessToken on completeLogin without making a duplicate /oauth2/token POST for account B', async () => {
      await authManager.completeLogin(
        {
          accessToken: 'account-a-token',
          refreshToken: 'account-a-refresh',
        },
        'olx.pl'
      );
      expect(authManager.getCredentialGeneration('olx.pl')).toBe(1);

      let releaseSave!: () => void;
      const saveGate = new Promise<void>((resolve) => {
        releaseSave = resolve;
      });
      let notifySaveEntered!: () => void;
      const saveEntered = new Promise<void>((resolve) => {
        notifySaveEntered = resolve;
      });

      const originalSaveTokens = authStorage.saveTokens.bind(authStorage);
      const saveSpy = vi
        .spyOn(authStorage, 'saveTokens')
        .mockImplementationOnce(async (tokens) => {
          notifySaveEntered();
          await saveGate;
          return originalSaveTokens(tokens);
        });

      const replacementPromise = authManager.completeLogin(
        {
          accessToken: 'account-b-token',
          refreshToken: 'account-b-refresh',
        },
        'olx.pl'
      );
      await saveEntered;

      // Account A calls public refreshAccessToken (no expectedGeneration) while B holds withCredentialLock
      const refreshAPromise = authManager.refreshAccessToken('olx.pl');
      await Promise.resolve();
      await Promise.resolve();

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'account-b-refreshed-token',
          refresh_token: 'account-b-rotated-refresh',
          expires_in: 3600,
        }),
      });

      releaseSave();
      await replacementPromise;
      expect(authManager.getCredentialGeneration('olx.pl')).toBe(2);

      // Account B immediately calls refreshAccessToken before/while A's queued lock unwinds
      const refreshBPromise = authManager.refreshAccessToken('olx.pl');

      await expect(refreshAPromise).rejects.toThrow(OlxAuthError);
      const refreshedB = await refreshBPromise;

      expect(refreshedB.accessToken).toBe('account-b-refreshed-token');
      expect(mockRequester).toHaveBeenCalledTimes(1);
      const tokenReq = mockRequester.mock.calls[0]![0];
      expect(tokenReq.url).toBe('https://auth.olx.pl/oauth/token');
      expect(tokenReq.body).toContain('refresh_token=account-b-refresh');
      expect(tokenReq.body).not.toContain('account-a-refresh');

      const stored = await authStorage.getTokens('olx.pl');
      expect(stored?.accessToken).toBe('account-b-refreshed-token');
      saveSpy.mockRestore();
    });

    it('propagates non-401 errors without attempting refresh', async () => {
      const now = Date.now();
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'valid-token',
        tokenType: 'Bearer',
        expiresAt: now + 300_000,
        obtainedAt: now,
      });

      const op = vi
        .fn()
        .mockRejectedValue(new OlxApiError('Not Found', 404, 'https://www.olx.pl/api/v1/missing'));

      await expect(authManager.withAuth('olx.pl', op)).rejects.toThrow(OlxApiError);
      expect(op).toHaveBeenCalledTimes(1);
      expect(mockRequester).not.toHaveBeenCalled();
    });
  });

  describe('logout, getAuthStatus & legacy flat auth.json compatibility', () => {
    it('clears specific domain token when domain is provided', async () => {
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'token-pl',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 100_000,
        obtainedAt: Date.now(),
      });
      await authStorage.saveTokens({
        domain: 'olx.ro',
        accessToken: 'token-ro',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 100_000,
        obtainedAt: Date.now(),
      });

      const res = await authManager.logout('olx.pl');
      expect(res.cleared).toBe(true);

      const statusPl = await authManager.getAuthStatus('olx.pl');
      expect(statusPl.authenticated).toBe(false);

      const statusRo = await authManager.getAuthStatus('olx.ro');
      expect(statusRo.authenticated).toBe(true);
    });

    it('clears all tokens when domain is omitted', async () => {
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'token-pl',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 100_000,
        obtainedAt: Date.now(),
      });

      const res = await authManager.logout();
      expect(res.cleared).toBe(true);

      const status = await authManager.getAuthStatus('olx.pl');
      expect(status.authenticated).toBe(false);
    });

    it('hydrates legacy flat auth.json files with only access_token/refresh_token', async () => {
      await fs.writeFile(
        tempAuthPath,
        JSON.stringify({
          access_token: 'legacy-flat-token',
          refresh_token: 'legacy-refresh',
          expires_at: Date.now() + 120_000,
        }),
        'utf-8'
      );

      const token = await authManager.getValidAccessToken('olx.pl');
      expect(token).toBe('legacy-flat-token');
    });

    it('serializes concurrent saveTokens calls across multiple domains without lost updates', async () => {
      const now = Date.now();
      await Promise.all([
        authStorage.saveTokens({
          domain: 'olx.pl',
          accessToken: 'concurrent-pl',
          tokenType: 'Bearer',
          expiresAt: now + 300_000,
          obtainedAt: now,
        }),
        authStorage.saveTokens({
          domain: 'olx.ro',
          accessToken: 'concurrent-ro',
          tokenType: 'Bearer',
          expiresAt: now + 300_000,
          obtainedAt: now,
        }),
        authStorage.saveTokens({
          domain: 'olx.ua',
          accessToken: 'concurrent-ua',
          tokenType: 'Bearer',
          expiresAt: now + 300_000,
          obtainedAt: now,
        }),
      ]);

      const [pl, ro, ua] = await Promise.all([
        authStorage.getTokens('olx.pl'),
        authStorage.getTokens('olx.ro'),
        authStorage.getTokens('olx.ua'),
      ]);

      expect(pl?.accessToken).toBe('concurrent-pl');
      expect(ro?.accessToken).toBe('concurrent-ro');
      expect(ua?.accessToken).toBe('concurrent-ua');
    });

    it('recovers gracefully when auth.json is empty or contains corrupted JSON', async () => {
      await fs.writeFile(tempAuthPath, '   ', 'utf-8');
      const emptyStore = await authStorage.load();
      expect(emptyStore.tokens).toEqual({});

      await fs.writeFile(tempAuthPath, '{corrupted-json:', 'utf-8');
      const corruptedStore = await authStorage.load();
      expect(corruptedStore.tokens).toEqual({});
    });

    it('throws a clear OlxAuthError when getValidAccessToken is called for a public-only Panamera domain', async () => {
      await expect(authManager.getValidAccessToken('olx.in')).rejects.toThrow(
        /Authenticated account operations are not supported for domain "olx\.in"/
      );
    });
  });
});
