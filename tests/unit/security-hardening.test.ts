import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AtlasV1Adapter } from '../../src/adapters/atlas-v1.js';
import { AuthManager } from '../../src/auth/manager.js';
import { parseCallbackInput } from '../../src/auth/pkce.js';
import { AuthStorage } from '../../src/auth/storage.js';
import { OlxHttpClient, type HttpRequester } from '../../src/http/client.js';
import { OlxApiError, OlxAuthError, OlxError } from '../../src/http/errors.js';
import { isDirectExecution } from '../../src/index.js';
import { getEnvExchangeRatesFromPln } from '../../src/utils/currency.js';
import { redactSensitiveText, validateOlxHttpsUrl } from '../../src/utils/formatters.js';

describe('Security, Auth, HTTP & Runtime Hardening', () => {
  describe('SSRF Protection in validateOlxHttpsUrl & AtlasV1Adapter.resolveOfferId', () => {
    let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
    let httpClient: OlxHttpClient;
    let adapter: AtlasV1Adapter;

    beforeEach(() => {
      mockRequester = vi.fn<HttpRequester>();
      httpClient = new OlxHttpClient({ requester: mockRequester, baseRetryDelayMs: 0 });
      adapter = new AtlasV1Adapter(httpClient);
    });

    afterEach(() => {
      httpClient.destroy();
    });

    it('rejects non-HTTPS, off-domain, embedded-credential, and custom-port URLs without issuing HTTP requests', async () => {
      const dangerousUrls = [
        'http://127.0.0.1:8080/admin',
        'http://169.254.169.254/latest/meta-data/',
        'https://169.254.169.254/latest/meta-data/',
        'https://evil.example/d/oferta/laptop-IDabc.html',
        'http://www.olx.pl/d/oferta/laptop-IDabc.html',
        'https://user:pass@www.olx.pl/d/oferta/laptop-IDabc.html',
        'https://www.olx.pl:8443/d/oferta/laptop-IDabc.html',
        'https://olx.pl.attacker.com/d/oferta/laptop-IDabc.html',
      ];

      for (const badUrl of dangerousUrls) {
        expect(() => validateOlxHttpsUrl(badUrl)).toThrow(OlxError);
        await expect(adapter.resolveOfferId(badUrl, 'olx.pl')).rejects.toMatchObject({
          code: 'INVALID_LISTING_URL',
        });
      }

      expect(mockRequester).not.toHaveBeenCalled();
    });

    it('rejects dangerous or traversal slugs before constructing upstream URLs', async () => {
      const badSlugs = [
        '../../etc/passwd',
        'http://evil.example/foo',
        'https://evil.example/foo',
        '//evil.example/foo',
        'foo@evil.example',
        'slug\\with\\backslash',
        'slug with spaces',
      ];

      for (const slug of badSlugs) {
        await expect(adapter.resolveOfferId(slug, 'olx.pl')).rejects.toMatchObject({
          code: 'INVALID_LISTING_URL',
        });
      }

      expect(mockRequester).not.toHaveBeenCalled();
    });

    it('rejects off-domain or protocol-downgrading redirects during resolveOfferId', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        body: '',
      });

      await expect(
        adapter.resolveOfferId('https://www.olx.pl/d/oferta/redirect-test-IDabc.html', 'olx.pl')
      ).rejects.toMatchObject({
        code: 'INVALID_LISTING_URL',
      });
      expect(mockRequester).toHaveBeenCalledTimes(1);
      expect(mockRequester.mock.calls[0]![0].followRedirect).toBe(false);

      mockRequester.mockResolvedValueOnce({
        statusCode: 301,
        headers: { location: 'http://www.olx.pl/d/oferta/downgrade-IDabc.html' },
        body: '',
      });

      await expect(
        adapter.resolveOfferId('https://www.olx.pl/d/oferta/downgrade-test-IDabc.html', 'olx.pl')
      ).rejects.toMatchObject({
        code: 'INVALID_LISTING_URL',
      });
    });

    it('follows valid same-domain HTTPS redirects and extracts the numeric offer ID', async () => {
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 301,
          headers: { location: '/d/oferta/canonical-laptop-IDxyz.html' },
          body: '',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><script>{"ad":{"id":44556677}}</script></html>',
        });

      const offerId = await adapter.resolveOfferId(
        'https://www.olx.pl/d/oferta/old-slug-IDxyz.html',
        'olx.pl'
      );

      expect(offerId).toBe('44556677');
      expect(mockRequester).toHaveBeenCalledTimes(2);
      expect(mockRequester.mock.calls[0]![0].followRedirect).toBe(false);
      expect(mockRequester.mock.calls[1]![0].url).toBe(
        'https://www.olx.pl/d/oferta/canonical-laptop-IDxyz.html'
      );
    });
  });

  describe('OAuth PKCE State & Auth Storage Lifecycle', () => {
    let tempDir: string;
    let authPath: string;
    let authStorage: AuthStorage;
    let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
    let httpClient: OlxHttpClient;
    let authManager: AuthManager;

    beforeEach(async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'olx-sec-auth-'));
      authPath = path.join(tempDir, 'auth.json');
      authStorage = new AuthStorage(authPath);
      mockRequester = vi.fn<HttpRequester>();
      httpClient = new OlxHttpClient({ requester: mockRequester, baseRetryDelayMs: 0 });
      authManager = new AuthManager(httpClient, authStorage);
    });

    afterEach(async () => {
      httpClient.destroy();
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    });

    it('rejects callback URLs and query strings missing the state parameter when expectedState is set', () => {
      expect(() =>
        parseCallbackInput('https://www.olx.pl/d/callback/?code=auth-code-123', 'expected-state')
      ).toThrow(OlxAuthError);

      expect(() => parseCallbackInput('?code=auth-code-123', 'expected-state')).toThrow(
        /Missing OAuth state/
      );

      // Raw code flow still succeeds when user copies only the code token
      expect(parseCallbackInput('raw-auth-code-123', 'expected-state')).toEqual({
        code: 'raw-auth-code-123',
      });

      // Matching state succeeds
      expect(
        parseCallbackInput(
          'https://www.olx.pl/d/callback/?code=auth-code-123&state=expected-state',
          'expected-state'
        )
      ).toEqual({
        code: 'auth-code-123',
        state: 'expected-state',
      });
    });

    it('preserves existing valid tokens when an expired pending PKCE session fails completeLogin', async () => {
      const now = Date.now();
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'active-access-token',
        refreshToken: 'active-refresh-token',
        tokenType: 'Bearer',
        expiresAt: now + 3_600_000,
        obtainedAt: now,
      });

      await authStorage.savePendingPkce({
        domain: 'olx.pl',
        codeVerifier: 'expired-verifier',
        state: 'expired-state',
        redirectUri: 'https://www.olx.pl/d/callback/',
        createdAt: now - 16 * 60_000,
      });

      await expect(
        authManager.completeLogin(
          'https://www.olx.pl/d/callback/?code=abc&state=expired-state',
          'olx.pl'
        )
      ).rejects.toThrow(/expired \(>15 minutes\)/);

      const remainingTokens = await authStorage.getTokens('olx.pl');
      expect(remainingTokens?.accessToken).toBe('active-access-token');
      expect(remainingTokens?.refreshToken).toBe('active-refresh-token');

      const pendingAfter = await authStorage.getPendingPkce('olx.pl');
      expect(pendingAfter).toBeUndefined();
    });

    it('reports hasPendingLogin=false in getAuthStatus when pending PKCE has expired (>15m)', async () => {
      const now = Date.now();
      await authStorage.savePendingPkce({
        domain: 'olx.pl',
        codeVerifier: 'verifier',
        state: 'stale-state',
        redirectUri: 'https://www.olx.pl/d/callback/',
        createdAt: now - 16 * 60_000,
      });

      const expiredStatus = await authManager.getAuthStatus('olx.pl');
      expect(expiredStatus.hasPendingLogin).toBe(false);

      await authStorage.savePendingPkce({
        domain: 'olx.pl',
        codeVerifier: 'verifier-2',
        state: 'fresh-state',
        redirectUri: 'https://www.olx.pl/d/callback/',
        createdAt: now - 60_000,
      });

      const freshStatus = await authManager.getAuthStatus('olx.pl');
      expect(freshStatus.hasPendingLogin).toBe(true);
    });

    it('serializes getTokens behind concurrent saveTokens mutations', async () => {
      const now = Date.now();
      const writePromise = authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'serialized-token-v1',
        refreshToken: 'refresh-v1',
        tokenType: 'Bearer',
        expiresAt: now + 3_600_000,
        obtainedAt: now,
      });
      const readPromise = authStorage.getTokens('olx.pl');

      const [, readResult] = await Promise.all([writePromise, readPromise]);
      expect(readResult?.accessToken).toBe('serialized-token-v1');
    });
  });

  describe('Proxy Credential Redaction in HTTP Errors & Logs', () => {
    it('redacts proxy credentials from OlxHttpClient warnings, OlxApiError, and rethrown errors', async () => {
      const secretPass = 'SuperSecretProxyPass99!';
      const proxyUrl = `http://proxyuser:${secretPass}@proxy.internal:8080`;
      const originalLogLevel = process.env.OLX_LOG_LEVEL;
      process.env.OLX_LOG_LEVEL = 'info';

      const stderrChunks: string[] = [];
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
          return true;
        });
      const mockRequester = vi.fn<HttpRequester>();
      const client = new OlxHttpClient({
        proxyUrl,
        maxRetries: 1,
        baseRetryDelayMs: 0,
        requester: mockRequester,
      });

      try {
        mockRequester.mockRejectedValue(
          Object.assign(
            new Error(`ECONNRESET connecting through ${proxyUrl} (password=${secretPass})`),
            { code: 'ECONNRESET' }
          )
        );

        let caughtTransient: unknown;
        try {
          await client.requestText({
            url: 'https://www.olx.pl/api/v1/offers/',
            method: 'GET',
            domain: 'olx.pl',
          });
        } catch (err) {
          caughtTransient = err;
        }

        expect(caughtTransient).toBeInstanceOf(OlxApiError);
        const transientMsg = (caughtTransient as OlxApiError).message;
        expect(transientMsg).not.toContain(secretPass);
        expect(transientMsg).toContain('***');

        const loggedOutput = stderrChunks.join('');
        expect(loggedOutput).toContain('Transient network error');
        expect(loggedOutput).not.toContain(secretPass);
        expect(loggedOutput).toContain('***');

        mockRequester.mockRejectedValueOnce(
          new Error(`Invalid proxy tunnel ${proxyUrl}`)
        );
        let caughtNonTransient: unknown;
        try {
          await client.requestText({
            url: 'https://www.olx.pl/api/v1/offers/',
            method: 'GET',
            domain: 'olx.pl',
          });
        } catch (err) {
          caughtNonTransient = err;
        }
        expect((caughtNonTransient as Error).message).not.toContain(secretPass);
        expect((caughtNonTransient as Error).message).toContain('proxyuser:***@proxy.internal:8080');

        expect(redactSensitiveText(`Failed via ${proxyUrl}`, proxyUrl)).toBe(
          'Failed via http://proxyuser:***@proxy.internal:8080/'
        );
      } finally {
        if (originalLogLevel === undefined) {
          delete process.env.OLX_LOG_LEVEL;
        } else {
          process.env.OLX_LOG_LEVEL = originalLogLevel;
        }
        stderrSpy.mockRestore();
        client.destroy();
      }
    });
  });

  describe('Currency Env Caching & Entrypoint Execution Detection', () => {
    const originalRatesEnv = process.env.OLX_EXCHANGE_RATES_JSON;
    const originalArgv1 = process.argv[1];

    afterEach(() => {
      if (originalRatesEnv === undefined) {
        delete process.env.OLX_EXCHANGE_RATES_JSON;
      } else {
        process.env.OLX_EXCHANGE_RATES_JSON = originalRatesEnv;
      }
      process.argv[1] = originalArgv1;
    });

    it('caches parsed OLX_EXCHANGE_RATES_JSON and invalidates when env value changes', () => {
      process.env.OLX_EXCHANGE_RATES_JSON = '{"EUR":0.24,"RON":1.18}';
      const first = getEnvExchangeRatesFromPln();
      const second = getEnvExchangeRatesFromPln();
      expect(first).toBe(second);
      expect(first.EUR).toBe(0.24);

      process.env.OLX_EXCHANGE_RATES_JSON = '{"EUR":0.25}';
      const third = getEnvExchangeRatesFromPln();
      expect(third).not.toBe(first);
      expect(third.EUR).toBe(0.25);

      delete process.env.OLX_EXCHANGE_RATES_JSON;
      const cleared = getEnvExchangeRatesFromPln();
      expect(cleared).toEqual({});
    });

    it('handles isDirectExecution case-insensitively on Windows and safely for other entrypoints', () => {
      const indexTsPath = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '../../src/index.ts'
      );

      if (process.platform === 'win32') {
        process.argv[1] =
          indexTsPath[0] === indexTsPath[0]?.toUpperCase()
            ? indexTsPath[0]!.toLowerCase() + indexTsPath.slice(1)
            : indexTsPath[0]!.toUpperCase() + indexTsPath.slice(1);
        expect(isDirectExecution()).toBe(true);
      } else {
        process.argv[1] = indexTsPath;
        expect(isDirectExecution()).toBe(true);
      }

      process.argv[1] = '/tmp/unrelated-runner.js';
      expect(isDirectExecution()).toBe(false);
    });
  });
});
