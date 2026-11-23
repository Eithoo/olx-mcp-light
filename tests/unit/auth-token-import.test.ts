import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthManager } from '../../src/auth/manager.js';
import { decodeJwtExpiryMs, parseDirectTokenInput, trimQuotes } from '../../src/auth/pkce.js';
import { AuthStorage } from '../../src/auth/storage.js';
import { OlxHttpClient, type HttpRequester } from '../../src/http/client.js';
import { OlxApiError, OlxAuthError } from '../../src/http/errors.js';
import { createOlxMcpServer, type OlxMcpServerContext } from '../../src/server.js';

function createTestJwt(payload: Record<string, unknown>, header: Record<string, unknown> = { alg: 'RS256', typ: 'JWT' }): string {
  const encodedHeader = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${encodedHeader}.${encodedPayload}.test-signature-seg`;
}

describe('Direct Token / Session Import Flow', () => {
  describe('decodeJwtExpiryMs', () => {
    it('returns exp * 1000 for a valid JWT with a positive finite exp claim', () => {
      const expSeconds = Math.floor(Date.now() / 1000) + 3600;
      const jwt = createTestJwt({ sub: 'user-1', exp: expSeconds });

      expect(decodeJwtExpiryMs(jwt)).toBe(expSeconds * 1000);
    });

    it('returns undefined when exp is missing, non-numeric, zero, or negative', () => {
      expect(decodeJwtExpiryMs(createTestJwt({ sub: 'user-1' }))).toBeUndefined();
      expect(decodeJwtExpiryMs(createTestJwt({ exp: '1700000000' }))).toBeUndefined();
      expect(decodeJwtExpiryMs(createTestJwt({ exp: 0 }))).toBeUndefined();
      expect(decodeJwtExpiryMs(createTestJwt({ exp: -100 }))).toBeUndefined();
    });

    it('returns undefined for malformed JWTs, non-object payloads, or trailing query text', () => {
      expect(decodeJwtExpiryMs('not-a-jwt')).toBeUndefined();
      expect(decodeJwtExpiryMs('a.b')).toBeUndefined();
      expect(decodeJwtExpiryMs('a.b.c.d')).toBeUndefined();
      const arrayPayload = Buffer.from('[1,2,3]', 'utf8').toString('base64url');
      expect(decodeJwtExpiryMs(`eyJhbGciOiJIUzI1NiJ9.${arrayPayload}.sig`)).toBeUndefined();
      const validJwt = createTestJwt({ exp: Math.floor(Date.now() / 1000) + 3600 });
      expect(decodeJwtExpiryMs(`${validJwt}&refresh_token=r1`)).toBeUndefined();
    });
  });

  describe('parseDirectTokenInput', () => {
    it('parses snake_case JSON token bundles', () => {
      const jwt = createTestJwt({ exp: Math.floor(Date.now() / 1000) + 1800 });
      const parsed = parseDirectTokenInput(
        JSON.stringify({
          access_token: jwt,
          refresh_token: 'refresh-snake-123',
          expires_in: 1800,
          token_type: 'Bearer',
          scope: 'openid profile',
        })
      );

      expect(parsed).toBeDefined();
      expect(parsed?.accessToken).toBe(jwt);
      expect(parsed?.refreshToken).toBe('refresh-snake-123');
      expect(parsed?.tokenType).toBe('Bearer');
      expect(parsed?.scope).toBe('openid profile');
      expect(parsed?.expiresAtMs).toBeGreaterThan(Date.now());
    });

    it('parses camelCase JSON token bundles', () => {
      const expiresAtMs = Date.now() + 7200_000;
      const parsed = parseDirectTokenInput(
        JSON.stringify({
          accessToken: 'access-camel-123',
          refreshToken: 'refresh-camel-456',
          expiresAt: expiresAtMs,
          tokenType: 'Bearer',
          scope: 'openid',
        })
      );

      expect(parsed).toEqual({
        accessToken: 'access-camel-123',
        refreshToken: 'refresh-camel-456',
        tokenType: 'Bearer',
        expiresAtMs,
        scope: 'openid',
      });
    });

    it('throws OlxAuthError for invalid JSON starting with "{"', () => {
      expect(() => parseDirectTokenInput('{bad json')).toThrow(OlxAuthError);
      expect(() => parseDirectTokenInput('{bad json')).toThrow(/Invalid JSON token bundle/);
    });

    it('throws OlxAuthError for JSON missing both access_token and refresh_token', () => {
      expect(() => parseDirectTokenInput(JSON.stringify({ token_type: 'Bearer' }))).toThrow(
        OlxAuthError
      );
      expect(() => parseDirectTokenInput(JSON.stringify({ token_type: 'Bearer' }))).toThrow(
        /access_token.*refresh_token/i
      );
    });

    it('parses Bearer <jwt> and raw 3-segment JWTs', () => {
      const expSeconds = Math.floor(Date.now() / 1000) + 3600;
      const jwt = createTestJwt({ sub: 'olx-user', exp: expSeconds });

      const fromBearer = parseDirectTokenInput(`Bearer ${jwt}`);
      expect(fromBearer).toEqual({
        accessToken: jwt,
        tokenType: 'Bearer',
        expiresAtMs: expSeconds * 1000,
      });

      const fromRaw = parseDirectTokenInput(jwt);
      expect(fromRaw).toEqual({
        accessToken: jwt,
        tokenType: 'Bearer',
        expiresAtMs: expSeconds * 1000,
      });
    });

    it('parses Cookie headers, document.cookie strings, and newline key-value pairs', () => {
      const expSeconds = Math.floor(Date.now() / 1000) + 2400;
      const jwt = createTestJwt({ exp: expSeconds });

      const cookieHeader = `Cookie: other_cookie=foo; access_token="${jwt}"; refresh_token='ref-cookie-999'`;
      const parsedCookie = parseDirectTokenInput(cookieHeader);
      expect(parsedCookie).toEqual({
        accessToken: jwt,
        refreshToken: 'ref-cookie-999',
        tokenType: undefined,
        expiresAtMs: expSeconds * 1000,
        scope: undefined,
      });

      const multiline = `access_token=${jwt}\nrefresh_token=ref-multiline-111`;
      const parsedMultiline = parseDirectTokenInput(multiline);
      expect(parsedMultiline?.accessToken).toBe(jwt);
      expect(parsedMultiline?.refreshToken).toBe('ref-multiline-111');
    });

    it('returns undefined for callback URLs, query strings, error params, and raw codes', () => {
      expect(
        parseDirectTokenInput('https://www.olx.pl/d/callback/?code=abc&state=xyz')
      ).toBeUndefined();
      expect(
        parseDirectTokenInput('http://localhost/callback?code=abc')
      ).toBeUndefined();
      expect(parseDirectTokenInput('?code=abc&state=xyz')).toBeUndefined();
      expect(parseDirectTokenInput('code=abc')).toBeUndefined();
      expect(parseDirectTokenInput('error=access_denied')).toBeUndefined();
      expect(parseDirectTokenInput('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk.test~123')).toBeUndefined();
      expect(
        parseDirectTokenInput('https://www.olx.pl/d/callback/?%63ode=abc&access_token=tok-1')
      ).toBeUndefined();
      expect(
        parseDirectTokenInput('https://www.olx.pl/d/callback/?%63ode=abc#access_token=tok-1')
      ).toBeUndefined();
      expect(
        parseDirectTokenInput('?%63ode=abc&state=expected&access_token=tok-1')
      ).toBeUndefined();
    });

    it('handles Cookie headers containing code=/error= substrings like country_code=pl and last_error=0', () => {
      const jwt = createTestJwt({ exp: Math.floor(Date.now() / 1000) + 1800 });
      const parsed = parseDirectTokenInput(
        `Cookie: country_code=pl; last_error=0; access_token=${jwt}; refresh_token=ref-pl-1`
      );
      expect(parsed?.accessToken).toBe(jwt);
      expect(parsed?.refreshToken).toBe('ref-pl-1');
    });

    it('parses &-delimited and #-fragment token strings and URL #access_token fragments', () => {
      const jwt = createTestJwt({ exp: Math.floor(Date.now() / 1000) + 1800 });

      const amp = parseDirectTokenInput(`access_token=${jwt}&refresh_token=ref-amp-1`);
      expect(amp?.accessToken).toBe(jwt);
      expect(amp?.refreshToken).toBe('ref-amp-1');

      const hash = parseDirectTokenInput(`#access_token=${jwt}&refresh_token=ref-hash-2`);
      expect(hash?.accessToken).toBe(jwt);
      expect(hash?.refreshToken).toBe('ref-hash-2');

      const urlHash = parseDirectTokenInput(
        `https://www.olx.pl/d/callback/#access_token=${jwt}&refresh_token=ref-url-3`
      );
      expect(urlHash?.accessToken).toBe(jwt);
      expect(urlHash?.refreshToken).toBe('ref-url-3');
    });

    it('parses Set-Cookie headers, percent-encoded values, malformed %, and Bearer inside cookies/JSON', () => {
      const jwt = createTestJwt({ exp: Math.floor(Date.now() / 1000) + 1800 });
      const encodedBearer = encodeURIComponent(`Bearer ${jwt}`);

      const setCookie = parseDirectTokenInput(
        `Set-Cookie: access_token=${encodedBearer}; Path=/; HttpOnly; SameSite=Lax; Expires=Wed, 21 Oct 2026 07:28:00 GMT\nSet-Cookie: refresh_token=ref%2Dencoded%2D1; Path=/`
      );
      expect(setCookie?.accessToken).toBe(jwt);
      expect(setCookie?.refreshToken).toBe('ref-encoded-1');

      const malformedPct = parseDirectTokenInput('access_token=opaque%ZZtoken; refresh_token=ref1');
      expect(malformedPct?.accessToken).toBe('opaque%ZZtoken');

      const jsonBearer = parseDirectTokenInput(
        JSON.stringify({
          access_token: `bearer ${jwt}`,
          expires_in: '1800',
        })
      );
      expect(jsonBearer?.accessToken).toBe(jwt);
      expect(jsonBearer?.expiresAtMs).toBeGreaterThan(Date.now());
    });

    it('rejects control characters/whitespace and malformed eyJ JWTs, and trims quotes in linear time', () => {
      expect(() =>
        parseDirectTokenInput(JSON.stringify({ access_token: 'bad\r\ntoken' }))
      ).toThrow(OlxAuthError);
      expect(() =>
        parseDirectTokenInput(JSON.stringify({ refresh_token: 'bad\ntoken' }))
      ).toThrow(OlxAuthError);
      expect(() =>
        parseDirectTokenInput(JSON.stringify({ access_token: 'eyJhbGciOiJIUzI1NiJ9.onlytwo' }))
      ).toThrow(OlxAuthError);

      const manyQuotes = `"`.repeat(5000) + 'abc' + `'`.repeat(5000);
      expect(trimQuotes(manyQuotes)).toBe('abc');
    });
  });

  describe('AuthManager.startLogin & AuthManager.completeLogin', () => {
    let tempDir: string;
    let tempAuthPath: string;
    let authStorage: AuthStorage;
    let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
    let httpClient: OlxHttpClient;
    let authManager: AuthManager;

    beforeEach(async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'olx-auth-import-'));
      tempAuthPath = path.join(tempDir, 'auth.json');
      authStorage = new AuthStorage(tempAuthPath);
      mockRequester = vi.fn<HttpRequester>();
      httpClient = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
      });
      authManager = new AuthManager(httpClient, authStorage);
    });

    afterEach(async () => {
      await fs.rm(tempDir, { recursive: true, force: true });
    });

    it('startLogin instructions explain /d/callback/ auto-redirect, browser capture hints, and both import and PKCE options', async () => {
      const start = await authManager.startLogin('olx.pl');

      expect(start.instructions).toContain('/d/callback/');
      expect(start.instructions).toContain('Option 1');
      expect(start.instructions).toContain('Option 2');
      expect(start.instructions).toContain('access_token');
      expect(start.instructions).toContain('refresh_token');
      expect(start.instructions).toContain('Firefox');
      expect(start.instructions).toContain('Ctrl+Z');
      expect(start.instructions).toContain('Command+Z');
      expect(start.instructions).toContain('Chrome');
      expect(start.instructions).toContain('Preserve log');
    });

    it('imports a direct JWT without requiring a pending PKCE session', async () => {
      const expSeconds = Math.floor(Date.now() / 1000) + 3600;
      const jwt = createTestJwt({ sub: 'u1', exp: expSeconds });

      const result = await authManager.completeLogin(jwt, 'olx.pl');

      expect(result.authenticated).toBe(true);
      expect(result.domain).toBe('olx.pl');
      expect(result.hasRefreshToken).toBe(false);
      expect(result.expiresAt).toBe(new Date(expSeconds * 1000).toISOString());
      expect(mockRequester).not.toHaveBeenCalled();

      const stored = await authStorage.getTokens('olx.pl');
      expect(stored?.accessToken).toBe(jwt);
      expect(stored?.expiresAt).toBe(expSeconds * 1000);
    });

    it('imports a JSON token bundle and Cookie string without pending PKCE', async () => {
      const expSeconds = Math.floor(Date.now() / 1000) + 5400;
      const jwt = createTestJwt({ exp: expSeconds });

      const jsonRes = await authManager.completeLogin(
        JSON.stringify({
          access_token: jwt,
          refresh_token: 'json-refresh-1',
          token_type: 'Bearer',
          scope: 'openid email',
        }),
        'olx.pl'
      );
      expect(jsonRes.authenticated).toBe(true);
      expect(jsonRes.hasRefreshToken).toBe(true);

      const storedJson = await authStorage.getTokens('olx.pl');
      expect(storedJson?.refreshToken).toBe('json-refresh-1');
      expect(storedJson?.scope).toBe('openid email');

      const cookieRes = await authManager.completeLogin(
        `Cookie: access_token=${jwt}; refresh_token=cookie-refresh-2`,
        'olx.ro'
      );
      expect(cookieRes.authenticated).toBe(true);
      expect(cookieRes.domain).toBe('olx.ro');
      expect(cookieRes.hasRefreshToken).toBe(true);

      const storedCookie = await authStorage.getTokens('olx.ro');
      expect(storedCookie?.accessToken).toBe(jwt);
      expect(storedCookie?.refreshToken).toBe('cookie-refresh-2');
    });

    it('exchanges refresh_token when only refresh_token is provided', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'fresh-access-from-refresh',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
      });

      const result = await authManager.completeLogin(
        { refreshToken: 'only-refresh-token-abc' },
        'olx.pl'
      );

      expect(result.authenticated).toBe(true);
      expect(result.hasRefreshToken).toBe(true);
      expect(mockRequester).toHaveBeenCalledTimes(1);
      const req = mockRequester.mock.calls[0]![0];
      expect(req.url).toBe('https://login.olx.pl/oauth2/token');
      expect(req.body).toContain('grant_type=refresh_token');
      expect(req.body).toContain('refresh_token=only-refresh-token-abc');

      const stored = await authStorage.getTokens('olx.pl');
      expect(stored?.accessToken).toBe('fresh-access-from-refresh');
      expect(stored?.refreshToken).toBe('only-refresh-token-abc');
    });

    it('exchanges refresh_token when imported JWT is already expired and refresh_token is present', async () => {
      const expiredJwt = createTestJwt({ exp: Math.floor(Date.now() / 1000) - 120 });

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'refreshed-access-xyz',
          refresh_token: 'rotated-refresh-xyz',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
      });

      const result = await authManager.completeLogin(
        {
          accessToken: expiredJwt,
          refreshToken: 'initial-refresh-xyz',
        },
        'olx.pl'
      );

      expect(result.authenticated).toBe(true);
      expect(result.hasRefreshToken).toBe(true);
      expect(mockRequester).toHaveBeenCalledTimes(1);

      const stored = await authStorage.getTokens('olx.pl');
      expect(stored?.accessToken).toBe('refreshed-access-xyz');
      expect(stored?.refreshToken).toBe('rotated-refresh-xyz');
    });

    it('throws OlxAuthError when imported JWT is expired and no refresh_token is provided', async () => {
      const expiredJwt = createTestJwt({ exp: Math.floor(Date.now() / 1000) - 60 });

      await expect(
        authManager.completeLogin({ accessToken: expiredJwt }, 'olx.pl')
      ).rejects.toThrow(OlxAuthError);
      await expect(
        authManager.completeLogin({ accessToken: expiredJwt }, 'olx.pl')
      ).rejects.toThrow(/already expired/i);
    });

    it('clears any pending PKCE session after direct token import', async () => {
      await authManager.startLogin('olx.pl');
      expect(await authStorage.getPendingPkce('olx.pl')).toBeDefined();

      const jwt = createTestJwt({ exp: Math.floor(Date.now() / 1000) + 3600 });
      await authManager.completeLogin({ accessToken: jwt }, 'olx.pl');

      expect(await authStorage.getPendingPkce('olx.pl')).toBeUndefined();
    });

    it('handles expired expires_at in JSON bundles, empty Bearer, quoted explicit tokens, and exact 3600s default', async () => {
      const expiredAt = Date.now() - 10_000;
      await expect(
        authManager.completeLogin(
          JSON.stringify({ access_token: 'opaque-expired', expires_at: expiredAt }),
          'olx.pl'
        )
      ).rejects.toThrow(/already expired/i);

      await expect(authManager.completeLogin({ accessToken: 'Bearer ' }, 'olx.pl')).rejects.toThrow(
        OlxAuthError
      );

      await expect(
        authManager.completeLogin({ accessToken: 'bad\r\nheader' }, 'olx.pl')
      ).rejects.toThrow(/whitespace or control characters/i);

      const opaqueRes = await authManager.completeLogin(
        { accessToken: '"opaque-valid-token"', refreshToken: "'quoted-refresh'" },
        'olx.pl'
      );
      expect(opaqueRes.expiresInSeconds).toBe(3600);
      const stored = await authStorage.getTokens('olx.pl');
      expect(stored?.accessToken).toBe('opaque-valid-token');
      expect(stored?.refreshToken).toBe('quoted-refresh');
    });

    it('treats a JWT expiring within 60s (30s remaining) as expiring soon: rejects without refresh_token and refreshes with refresh_token', async () => {
      const soonJwt = createTestJwt({ exp: Math.floor(Date.now() / 1000) + 30 });

      await expect(
        authManager.completeLogin({ accessToken: soonJwt }, 'olx.pl')
      ).rejects.toThrow(OlxAuthError);

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'refreshed-from-30s-jwt',
          refresh_token: 'rotated-refresh-30s',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
      });

      const refreshed = await authManager.completeLogin(
        { accessToken: soonJwt, refreshToken: 'refresh-30s' },
        'olx.pl'
      );
      expect(refreshed.authenticated).toBe(true);
      expect(mockRequester).toHaveBeenCalledTimes(1);
      const stored = await authStorage.getTokens('olx.pl');
      expect(stored?.accessToken).toBe('refreshed-from-30s-jwt');
    });

    it('prevents an in-flight refresh for account A from overwriting account B imported via completeLogin', async () => {
      // Seed account A with an already-expired access token and a refresh token
      const now = Date.now();
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'account-a-expired-access',
        refreshToken: 'account-a-refresh',
        tokenType: 'Bearer',
        expiresAt: now - 10_000,
        obtainedAt: now - 3610_000,
      });

      // Defer the /oauth2/token network response for account A's refresh
      let resolveRefresh!: (res: { statusCode: number; headers: Record<string, string>; body: string }) => void;
      mockRequester.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
          })
      );

      // Start in-flight refresh for account A
      const refreshPromise = authManager.refreshAccessToken('olx.pl');

      // Wait a microtask so performTokenRefresh has captured startGeneration and is awaiting HTTP
      await new Promise((r) => setTimeout(r, 10));

      // Import account B while account A's refresh is still in flight
      const accountBJwt = createTestJwt({ sub: 'account-b', exp: Math.floor(Date.now() / 1000) + 3600 });
      await authManager.completeLogin(
        { accessToken: accountBJwt, refreshToken: 'account-b-refresh' },
        'olx.pl'
      );

      // Now resolve account A's stale refresh
      resolveRefresh({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'account-a-stale-refreshed-access',
          refresh_token: 'account-a-stale-refreshed-refresh',
          expires_in: 3600,
          token_type: 'Bearer',
        }),
      });

      const returnedTokens = await refreshPromise;
      expect(returnedTokens.accessToken).toBe(accountBJwt);

      // Storage must still hold account B, not account A's stale refresh result
      const stored = await authStorage.getTokens('olx.pl');
      expect(stored?.accessToken).toBe(accountBJwt);
      expect(stored?.refreshToken).toBe('account-b-refresh');
    });

    it('rejects an in-flight refresh-only completeLogin if logout(domain) or logout() runs before it finishes', async () => {
      // 1. logout(domain) mid-flight
      let resolveGrant1!: (res: { statusCode: number; headers: Record<string, string>; body: string }) => void;
      mockRequester.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveGrant1 = resolve;
          })
      );

      const loginPromise1 = authManager.completeLogin({ refreshToken: 'inflight-ref-1' }, 'olx.pl');
      await new Promise((r) => setTimeout(r, 10));
      await authManager.logout('olx.pl');

      resolveGrant1({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'resurrected-token-1',
          refresh_token: 'resurrected-ref-1',
          expires_in: 3600,
        }),
      });

      await expect(loginPromise1).rejects.toThrow(/superseded or logged out/i);
      expect(await authStorage.getTokens('olx.pl')).toBeUndefined();

      // 2. logout() (all domains) mid-flight
      let resolveGrant2!: (res: { statusCode: number; headers: Record<string, string>; body: string }) => void;
      mockRequester.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveGrant2 = resolve;
          })
      );

      const loginPromise2 = authManager.completeLogin({ refreshToken: 'inflight-ref-2' }, 'olx.ro');
      await new Promise((r) => setTimeout(r, 10));
      await authManager.logout();

      resolveGrant2({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'resurrected-token-2',
          refresh_token: 'resurrected-ref-2',
          expires_in: 3600,
        }),
      });

      await expect(loginPromise2).rejects.toThrow(/superseded or logged out/i);
      expect(await authStorage.getTokens('olx.ro')).toBeUndefined();
    });

    it('serializes slow saveTokens in account B completeLogin against in-flight refreshAccessToken for account A', async () => {
      const now = Date.now();
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'account-a-expired',
        refreshToken: 'account-a-ref',
        tokenType: 'Bearer',
        expiresAt: now - 10_000,
        obtainedAt: now - 3610_000,
      });

      let resolveRefresh!: (res: { statusCode: number; headers: Record<string, string>; body: string }) => void;
      let markRefreshStarted!: () => void;
      const refreshStarted = new Promise<void>((resolve) => {
        markRefreshStarted = resolve;
      });
      mockRequester.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
            markRefreshStarted();
          })
      );

      const refreshPromise = authManager.refreshAccessToken('olx.pl');
      await refreshStarted;

      // Make storage.saveTokens slow during account B's import so account A's HTTP response arrives while B is inside saveTokens
      const originalSaveTokens = authStorage.saveTokens.bind(authStorage);
      let releaseSaveB!: () => void;
      const saveBStarted = new Promise<void>((resolveStarted) => {
        vi.spyOn(authStorage, 'saveTokens').mockImplementationOnce(async (tokenSet) => {
          resolveStarted();
          await new Promise<void>((resolveHold) => {
            releaseSaveB = resolveHold;
          });
          return originalSaveTokens(tokenSet);
        });
      });

      const accountBJwt = createTestJwt({ sub: 'account-b-slow', exp: Math.floor(Date.now() / 1000) + 3600 });
      const importBPromise = authManager.completeLogin(
        { accessToken: accountBJwt, refreshToken: 'account-b-slow-ref' },
        'olx.pl'
      );

      await saveBStarted;

      // Resolve account A's refresh while account B is still inside saveTokens
      resolveRefresh({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'account-a-stale-overwrite-attempt',
          refresh_token: 'account-a-stale-ref',
          expires_in: 3600,
        }),
      });

      await new Promise((r) => setTimeout(r, 10));
      releaseSaveB();

      await importBPromise;
      const refreshResult = await refreshPromise;
      expect(refreshResult.accessToken).toBe(accountBJwt);

      const stored = await authStorage.getTokens('olx.pl');
      expect(stored?.accessToken).toBe(accountBJwt);
      expect(stored?.refreshToken).toBe('account-b-slow-ref');
    });

    it('rejects out-of-range JWT exp (9000000000000) without overwriting existing credentials', async () => {
      const validJwt = createTestJwt({ sub: 'existing-user', exp: Math.floor(Date.now() / 1000) + 3600 });
      await authManager.completeLogin({ accessToken: validJwt, refreshToken: 'existing-ref' }, 'olx.pl');

      const outOfRangeJwt = createTestJwt({ exp: 9_000_000_000_000 });
      await expect(
        authManager.completeLogin({ accessToken: outOfRangeJwt }, 'olx.pl')
      ).rejects.toThrow(/out of valid Date range/i);

      const stored = await authStorage.getTokens('olx.pl');
      expect(stored?.accessToken).toBe(validJwt);
      expect(stored?.refreshToken).toBe('existing-ref');
    });

    it('aborts withAuth 401 retry when credentials change to account B during the request', async () => {
      const accountAJwt = createTestJwt({ sub: 'account-a', exp: Math.floor(Date.now() / 1000) + 3600 });
      await authManager.completeLogin({ accessToken: accountAJwt, refreshToken: 'ref-a' }, 'olx.pl');

      let resolveRefresh!: (res: { statusCode: number; headers: Record<string, string>; body: string }) => void;
      let markRefreshStarted!: () => void;
      const refreshStarted = new Promise<void>((resolve) => {
        markRefreshStarted = resolve;
      });
      mockRequester.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
            markRefreshStarted();
          })
      );

      const operationTokens: string[] = [];
      const opPromise = authManager.withAuth('olx.pl', async (token) => {
        operationTokens.push(token);
        throw new OlxApiError('Unauthorized', 401, 'https://www.olx.pl/api/v1/users/me');
      });

      await refreshStarted;

      // Import account B while account A's 401 refresh is in flight
      const accountBJwt = createTestJwt({ sub: 'account-b', exp: Math.floor(Date.now() / 1000) + 3600 });
      await authManager.completeLogin({ accessToken: accountBJwt, refreshToken: 'ref-b' }, 'olx.pl');

      resolveRefresh({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'refreshed-a',
          refresh_token: 'ref-a-2',
          expires_in: 3600,
        }),
      });

      await expect(opPromise).rejects.toThrow(/Credentials for olx\.pl changed during the request/i);
      expect(operationTokens).toEqual([accountAJwt]);
    });

    it('does not prevent an in-flight refresh from persisting if a replacement saveTokens fails', async () => {
      const now = Date.now();
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'account-a-expired',
        refreshToken: 'account-a-ref',
        tokenType: 'Bearer',
        expiresAt: now - 10_000,
        obtainedAt: now - 3610_000,
      });

      let resolveRefresh!: (res: { statusCode: number; headers: Record<string, string>; body: string }) => void;
      let markRefreshStarted!: () => void;
      const refreshStarted = new Promise<void>((resolve) => {
        markRefreshStarted = resolve;
      });
      mockRequester.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
            markRefreshStarted();
          })
      );

      const refreshPromise = authManager.refreshAccessToken('olx.pl');
      await refreshStarted;

      // Simulate failed replacement saveTokens (disk error)
      vi.spyOn(authStorage, 'saveTokens').mockRejectedValueOnce(new Error('ENOSPC: disk full'));
      const accountBJwt = createTestJwt({ sub: 'account-b-fail', exp: Math.floor(Date.now() / 1000) + 3600 });
      await expect(
        authManager.completeLogin({ accessToken: accountBJwt, refreshToken: 'ref-b-fail' }, 'olx.pl')
      ).rejects.toThrow(/ENOSPC/);

      resolveRefresh({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'account-a-refreshed-ok',
          refresh_token: 'account-a-ref-2',
          expires_in: 3600,
        }),
      });

      const refreshed = await refreshPromise;
      expect(refreshed.accessToken).toBe('account-a-refreshed-ok');
      const stored = await authStorage.getTokens('olx.pl');
      expect(stored?.accessToken).toBe('account-a-refreshed-ok');
    });

    it('aborts withAuth 401 handling without calling /oauth2/token if credentials changed during initial operation', async () => {
      const accountAJwt = createTestJwt({ sub: 'account-a-pre', exp: Math.floor(Date.now() / 1000) + 3600 });
      await authManager.completeLogin({ accessToken: accountAJwt, refreshToken: 'ref-a-pre' }, 'olx.pl');

      const accountBJwt = createTestJwt({ sub: 'account-b-pre', exp: Math.floor(Date.now() / 1000) + 3600 });
      const operationTokens: string[] = [];

      await expect(
        authManager.withAuth('olx.pl', async (token) => {
          operationTokens.push(token);
          await authManager.completeLogin({ accessToken: accountBJwt, refreshToken: 'ref-b-pre' }, 'olx.pl');
          throw new OlxApiError('Unauthorized', 401, 'https://www.olx.pl/api/v1/users/me');
        })
      ).rejects.toThrow(/Credentials for olx\.pl changed during the request/i);

      expect(operationTokens).toEqual([accountAJwt]);
      expect(mockRequester).not.toHaveBeenCalled();
    });

    it('rejects mixing redirectUrlOrCode with explicit accessToken or refreshToken', async () => {
      await expect(
        authManager.completeLogin(
          {
            redirectUrlOrCode: 'https://www.olx.pl/d/callback/?code=abc',
            accessToken: 'explicit-access',
          },
          'olx.pl'
        )
      ).rejects.toThrow(/not both/i);

      await expect(
        authManager.completeLogin(
          {
            redirectUrlOrCode: 'Bearer some-token',
            refreshToken: 'explicit-refresh',
          },
          'olx.pl'
        )
      ).rejects.toThrow(/not both/i);
    });

    it('evicts stale inFlightRefreshes on credential replacement so account B does not inherit account A failure', async () => {
      const now = Date.now();
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'account-a-expired',
        refreshToken: 'account-a-ref',
        tokenType: 'Bearer',
        expiresAt: now - 10_000,
        obtainedAt: now - 3610_000,
      });

      let rejectRefreshA!: (err: Error) => void;
      let markRefreshAStarted!: () => void;
      const refreshAStarted = new Promise<void>((resolve) => {
        markRefreshAStarted = resolve;
      });
      mockRequester.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectRefreshA = reject;
            markRefreshAStarted();
          })
      );

      const refreshAPromise = authManager.refreshAccessToken('olx.pl');
      await refreshAStarted;

      // Replace with account B while account A's refresh is in flight
      const accountBJwt = createTestJwt({ sub: 'account-b-fresh', exp: Math.floor(Date.now() / 1000) + 3600 });
      await authManager.completeLogin(
        { accessToken: accountBJwt, refreshToken: 'account-b-ref' },
        'olx.pl'
      );

      // Account B starts its own refresh (must NOT inherit account A's failing promise)
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'account-b-refreshed-ok',
          refresh_token: 'account-b-ref-2',
          expires_in: 3600,
        }),
      });

      const refreshBPromise = authManager.refreshAccessToken('olx.pl');

      // Now reject account A's stale refresh
      rejectRefreshA(new Error('Account A refresh revoked'));
      await expect(refreshAPromise).rejects.toThrow(/Account A refresh revoked/);

      // Account B's refresh must still succeed independently
      const refreshedB = await refreshBPromise;
      expect(refreshedB.accessToken).toBe('account-b-refreshed-ok');
      expect(mockRequester).toHaveBeenCalledTimes(2);
    });

    it('aborts withAuth before running operation if credentials switch during initial token refresh', async () => {
      const now = Date.now();
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'account-a-expired',
        refreshToken: 'account-a-ref',
        tokenType: 'Bearer',
        expiresAt: now - 10_000,
        obtainedAt: now - 3610_000,
      });

      let resolveRefreshA!: (res: { statusCode: number; headers: Record<string, string>; body: string }) => void;
      let markRefreshAStarted!: () => void;
      const refreshAStarted = new Promise<void>((resolve) => {
        markRefreshAStarted = resolve;
      });
      mockRequester.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefreshA = resolve;
            markRefreshAStarted();
          })
      );

      let operationCalled = false;
      const withAuthPromise = authManager.withAuth('olx.pl', async () => {
        operationCalled = true;
        return 'should-not-run';
      });

      await refreshAStarted;

      const accountBJwt = createTestJwt({ sub: 'account-b-switch', exp: Math.floor(Date.now() / 1000) + 3600 });
      await authManager.completeLogin(
        { accessToken: accountBJwt, refreshToken: 'account-b-ref' },
        'olx.pl'
      );

      resolveRefreshA({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'account-a-stale',
          refresh_token: 'account-a-ref-2',
          expires_in: 3600,
        }),
      });

      await expect(withAuthPromise).rejects.toThrow(
        /Credentials for olx\.pl changed during the request/i
      );
      expect(operationCalled).toBe(false);
      expect(await authManager.getValidAccessToken('olx.pl')).toBe(accountBJwt);
    });

    it('aborts withAuth if credentials switch between getValidAccessTokenWithGeneration initial read and performTokenRefresh snapshot', async () => {
      const now = Date.now();
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'account-a-expired',
        refreshToken: 'account-a-ref',
        tokenType: 'Bearer',
        expiresAt: now - 10_000,
        obtainedAt: now - 3610_000,
      });

      const accountBJwt = createTestJwt({
        sub: 'account-b-between-locks',
        exp: Math.floor(Date.now() / 1000) + 3600,
      });

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          access_token: 'account-b-refreshed',
          refresh_token: 'account-b-ref-2',
          expires_in: 3600,
        }),
      });

      type LockHost = {
        withCredentialLock: <T>(domain: string, fn: () => Promise<T>) => Promise<T>;
      };
      const lockHost = authManager as unknown as LockHost;
      const origLock = lockHost.withCredentialLock.bind(authManager);
      let injectedSwitch = false;

      vi.spyOn(lockHost, 'withCredentialLock').mockImplementation(async (domain, fn) => {
        const result = await origLock(domain, fn);
        if (!injectedSwitch) {
          injectedSwitch = true;
          await authManager.completeLogin(
            { accessToken: accountBJwt, refreshToken: 'account-b-ref' },
            'olx.pl'
          );
        }
        return result;
      });

      let operationCalled = false;
      await expect(
        authManager.withAuth('olx.pl', async () => {
          operationCalled = true;
          return 'should-not-run';
        })
      ).rejects.toThrow(/Credentials for olx\.pl changed during the request/i);
      expect(operationCalled).toBe(false);
    });
  });

  describe('MCP tool login_complete', () => {
    let tempDir: string;
    let tempAuthPath: string;
    let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
    let serverContext: OlxMcpServerContext;
    let mcpClient: Client;

    beforeEach(async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'olx-auth-import-'));
      tempAuthPath = path.join(tempDir, 'auth.json');
      mockRequester = vi.fn<HttpRequester>();

      serverContext = createOlxMcpServer({
        httpClientConfig: {
          requester: mockRequester,
          baseRetryDelayMs: 0,
        },
        authFilePath: tempAuthPath,
      });

      mcpClient = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([
        serverContext.server.connect(serverTransport),
        mcpClient.connect(clientTransport),
      ]);
    });

    afterEach(async () => {
      await mcpClient.close();
      await serverContext.server.close();
      serverContext.httpClient.destroy();
      await fs.rm(tempDir, { recursive: true, force: true });
    });

    it('accepts explicit access_token and refresh_token arguments', async () => {
      const expSeconds = Math.floor(Date.now() / 1000) + 3600;
      const jwt = createTestJwt({ exp: expSeconds });

      const res = await mcpClient.callTool({
        name: 'login_complete',
        arguments: {
          access_token: jwt,
          refresh_token: 'mcp-refresh-123',
          domain: 'PL',
        },
      });

      expect(res.isError).toBeFalsy();
      const text = (res.content as Array<{ type: string; text: string }>)[0]!.text;
      const parsed = JSON.parse(text) as {
        domain: string;
        authenticated: boolean;
        hasRefreshToken: boolean;
      };
      expect(parsed.domain).toBe('olx.pl');
      expect(parsed.authenticated).toBe(true);
      expect(parsed.hasRefreshToken).toBe(true);
    });

    it('returns an error when all token/code arguments are omitted', async () => {
      const res = await mcpClient.callTool({
        name: 'login_complete',
        arguments: { domain: 'olx.pl' },
      });

      expect(res.isError).toBe(true);
      const text = (res.content as Array<{ type: string; text: string }>)[0]!.text;
      expect(text).toContain('Provide either redirect_url_or_code, access_token, or refresh_token');
    });
  });
});
