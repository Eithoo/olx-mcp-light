import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AtlasV1Adapter } from '../../src/adapters/atlas-v1.js';
import {
  createAlertSafeDnsLookup,
  DEFAULT_ALERT_TIMEOUT_MS,
  MAX_ALERT_TIMEOUT_MS,
  SessionAlertNotifier,
  validateAlertWebhookUrl,
} from '../../src/auth/alerts.js';
import { AuthManager } from '../../src/auth/manager.js';
import { parseCallbackInput } from '../../src/auth/pkce.js';
import { AuthStorage } from '../../src/auth/storage.js';
import {
  createSafeDnsLookup,
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_RESPONSE_BYTES,
  OlxHttpClient,
  validateImageUrl,
  validateResolvedHostIps,
  type DnsLookupFn,
  type HttpRequester,
} from '../../src/http/client.js';
import { OlxApiError, OlxAuthError, OlxError } from '../../src/http/errors.js';
import { isDirectExecution } from '../../src/index.js';
import { toToolError } from '../../src/tools/response.js';
import { getEnvExchangeRatesFromPln } from '../../src/utils/currency.js';
import { validateOlxHttpsUrl } from '../../src/utils/formatters.js';
import { logger } from '../../src/utils/logger.js';
import { maskProxyUrl, redactSensitiveText, sanitizeLogText } from '../../src/utils/redact.js';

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

    it('savePendingPkce does not overwrite activeDomain or top-level token mirror fields', async () => {
      const now = Date.now();
      const plExpiry = now + 3_600_000;
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'pl-active-access',
        refreshToken: 'pl-active-refresh',
        tokenType: 'Bearer',
        expiresAt: plExpiry,
        obtainedAt: now,
      });

      await authStorage.savePendingPkce({
        domain: 'olx.ro',
        codeVerifier: 'ro-verifier-123',
        state: 'ro-state-123',
        redirectUri: 'https://www.olx.ro/d/callback/',
        createdAt: now,
        authProvider: 'auth0',
      });

      const rawStore = JSON.parse(await fs.readFile(authPath, 'utf-8')) as {
        activeDomain?: string;
        access_token?: string;
        refresh_token?: string;
        expires_at?: number;
        pendingPkce?: Record<string, { state?: string; codeVerifier?: string }>;
        tokens?: Record<string, { accessToken?: string }>;
      };

      expect(rawStore.activeDomain).toBe('olx.pl');
      expect(rawStore.access_token).toBe('pl-active-access');
      expect(rawStore.refresh_token).toBe('pl-active-refresh');
      expect(rawStore.expires_at).toBe(plExpiry);
      expect(rawStore.tokens?.['olx.pl']?.accessToken).toBe('pl-active-access');
      expect(rawStore.pendingPkce?.['olx.ro']?.state).toBe('ro-state-123');
      expect(rawStore.pendingPkce?.['olx.ro']?.codeVerifier).toBe('ro-verifier-123');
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

    it('logs warning without secrets on SyntaxError, backs up to .corrupt.<ts> (0o600) on next save(), and resets pendingCorruptBackup on valid, non-object, empty, or ENOENT loads', async () => {
      const originalLogLevel = process.env.OLX_LOG_LEVEL;
      process.env.OLX_LOG_LEVEL = 'warn';
      const stderrChunks: string[] = [];
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(((chunk: string | Uint8Array) => {
          stderrChunks.push(
            typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
          );
          return true;
        }) as typeof process.stderr.write);

      try {
        const corruptPayload =
          '{"tokens":{"olx.pl":{"accessToken":"CORRUPT_ACCESS_SECRET_999"';
        await fs.writeFile(authPath, corruptPayload, 'utf-8');

        const loaded = await authStorage.load();
        expect(loaded).toEqual({ version: 1, tokens: {}, pendingPkce: {} });

        const stderrOutput = stderrChunks.join('');
        expect(stderrOutput).toContain(
          'Failed to parse auth storage JSON; backing up before next write'
        );
        expect(stderrOutput).not.toContain('CORRUPT_ACCESS_SECRET_999');

        // Backup is created when save() overwrites corrupt auth.json
        await authStorage.save({
          version: 1,
          tokens: {
            'olx.pl': {
              domain: 'olx.pl',
              accessToken: 'recovered-access',
              tokenType: 'Bearer',
              expiresAt: Date.now() + 3_600_000,
              obtainedAt: Date.now(),
            },
          },
          pendingPkce: {},
        });

        const entriesAfterFirstSave = await fs.readdir(tempDir);
        const backupFiles = entriesAfterFirstSave.filter((name) =>
          name.startsWith('auth.json.corrupt.')
        );
        expect(backupFiles).toHaveLength(1);
        const backupPath = path.join(tempDir, backupFiles[0]!);
        expect(await fs.readFile(backupPath, 'utf-8')).toBe(corruptPayload);
        if (process.platform !== 'win32') {
          const stat = await fs.stat(backupPath);
          expect(stat.mode & 0o777).toBe(0o600);
        }

        // Subsequent save() does NOT create another .corrupt.* backup
        await authStorage.save({ version: 1, tokens: {}, pendingPkce: {} });
        const entriesAfterSecondSave = await fs.readdir(tempDir);
        expect(
          entriesAfterSecondSave.filter((name) => name.startsWith('auth.json.corrupt.'))
        ).toHaveLength(1);

        // Non-object JSON ('null', '[]', '123'), valid object JSON, empty file, and ENOENT reset pendingCorruptBackup
        const resetScenarios: Array<{
          label: string;
          setup: (targetPath: string) => Promise<void>;
        }> = [
          {
            label: 'null-json',
            setup: async (targetPath) => fs.writeFile(targetPath, 'null', 'utf-8'),
          },
          {
            label: 'array-json',
            setup: async (targetPath) => fs.writeFile(targetPath, '[]', 'utf-8'),
          },
          {
            label: 'primitive-json',
            setup: async (targetPath) => fs.writeFile(targetPath, '"scalar"', 'utf-8'),
          },
          {
            label: 'valid-object-json',
            setup: async (targetPath) =>
              fs.writeFile(
                targetPath,
                JSON.stringify({ version: 1, tokens: {}, pendingPkce: {} }),
                'utf-8'
              ),
          },
          {
            label: 'empty-whitespace',
            setup: async (targetPath) => fs.writeFile(targetPath, '   \n\t ', 'utf-8'),
          },
          {
            label: 'enoent',
            setup: async (targetPath) => fs.rm(targetPath, { force: true }),
          },
        ];

        for (const scenario of resetScenarios) {
          const resetPath = path.join(tempDir, `reset-${scenario.label}.json`);
          const resetStorage = new AuthStorage(resetPath);
          await fs.writeFile(resetPath, '{broken_json', 'utf-8');
          await resetStorage.load();

          await scenario.setup(resetPath);
          expect(await resetStorage.load()).toMatchObject({
            version: 1,
            tokens: {},
            pendingPkce: {},
          });

          await resetStorage.save({ version: 1, tokens: {}, pendingPkce: {} });
          const files = await fs.readdir(tempDir);
          expect(
            files.filter((name) => name.startsWith(`reset-${scenario.label}.json.corrupt.`))
          ).toEqual([]);
        }
      } finally {
        stderrSpy.mockRestore();
        if (originalLogLevel === undefined) {
          delete process.env.OLX_LOG_LEVEL;
        } else {
          process.env.OLX_LOG_LEVEL = originalLogLevel;
        }
      }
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

      // Basename matching: accepts exact olx-mcp-light shims (including .ps1) and rejects prefix-suffixed fakes
      const validShims = [
        '/usr/local/bin/olx-mcp-light',
        '/usr/local/lib/node_modules/olx-mcp-light/dist/olx-mcp-light.js',
        path.join(os.tmpdir(), 'olx-mcp-light.cmd'),
        path.join(os.tmpdir(), 'OLX-MCP-LIGHT.PS1'),
      ];
      if (process.platform === 'win32') {
        validShims.push(
          'C:\\Users\\test\\AppData\\Roaming\\npm\\olx-mcp-light.cmd',
          'C:\\Users\\test\\AppData\\Roaming\\npm\\OLX-MCP-LIGHT.PS1'
        );
      }
      for (const validShim of validShims) {
        process.argv[1] = validShim;
        expect(isDirectExecution()).toBe(true);
      }

      for (const decoy of [
        '/tmp/fake-olx-mcp-light.js',
        '/tmp/my-olx-mcp-light.cmd',
        '/tmp/not-olx-mcp-light.ps1',
      ]) {
        process.argv[1] = decoy;
        expect(isDirectExecution()).toBe(false);
      }
    });
  });

  describe('Image SSRF Validation, Size Caps & Session Tokens (src/http/client.ts)', () => {
    it('exports default response and image byte caps', () => {
      expect(DEFAULT_MAX_RESPONSE_BYTES).toBe(10 * 1024 * 1024);
      expect(DEFAULT_MAX_IMAGE_BYTES).toBe(5 * 1024 * 1024);
    });

    it('accepts valid HTTPS CDN image URLs across OLX/partner CDNs and port 443', () => {
      const validUrls = [
        'https://img.olx.pl/v1/files/abc-1000x700.jpg',
        'https://ireland.apollo.olxcdn.com/v1/files/xyz/image;s=1000x700',
        'https://otomotopl-imagestorage.akamaized.net/images/123.webp',
        'https://apollo-singapore.akamaized.net:443/v1/files/img/image',
        'https://93.184.216.34/cdn/photo.jpg',
        'https://[2606:4700:4700::1111]/cdn/photo.jpg',
        'https://[2001:4860:4860::8888]/cdn/photo.jpg',
      ];
      for (const raw of validUrls) {
        expect(validateImageUrl(raw).protocol).toBe('https:');
      }
    });

    it('rejects non-HTTPS, credentialed, custom-port, internal hostname, and non-global/reserved IP image URLs', () => {
      const unsafeUrls = [
        '',
        'not-a-url',
        'http://img.olx.pl/photo.jpg',
        'file:///etc/passwd',
        'https://user:pass@img.olx.pl/photo.jpg',
        'https://img.olx.pl:8443/photo.jpg',
        'https://localhost/photo.jpg',
        'https://sub.localhost/photo.jpg',
        'https://printer.local/photo.jpg',
        'https://metadata.internal/photo.jpg',
        'https://0.0.0.0/photo.jpg',
        'https://10.0.0.1/photo.jpg',
        'https://100.64.0.1/photo.jpg',
        'https://100.127.255.254/photo.jpg',
        'https://127.0.0.1/photo.jpg',
        'https://169.254.169.254/latest/meta-data/',
        'https://172.16.0.1/photo.jpg',
        'https://172.31.255.254/photo.jpg',
        'https://192.0.0.1/photo.jpg',
        'https://192.0.2.1/photo.jpg',
        'https://192.88.99.1/photo.jpg',
        'https://192.168.1.10/photo.jpg',
        'https://198.18.0.1/photo.jpg',
        'https://198.51.100.1/photo.jpg',
        'https://203.0.113.1/photo.jpg',
        'https://224.0.0.1/photo.jpg',
        'https://255.255.255.255/photo.jpg',
        'https://[::]/photo.jpg',
        'https://[::1]/photo.jpg',
        'https://[64:ff9b::1]/photo.jpg',
        'https://[100::1]/photo.jpg',
        'https://[2001:db8::1]/photo.jpg',
        'https://[fc00::1]/photo.jpg',
        'https://[fd12:3456::1]/photo.jpg',
        'https://[fe80::1]/photo.jpg',
        'https://[fec0::1]/photo.jpg',
        'https://[ff02::1]/photo.jpg',
        'https://[::ffff:127.0.0.1]/photo.jpg',
        'https://[::ffff:169.254.169.254]/photo.jpg',
      ];

      for (const bad of unsafeUrls) {
        expect(() => validateImageUrl(bad)).toThrow(OlxError);
      }
    });

    it('rejects unsafe image URLs in fetchImageAsBase64 before invoking requester', async () => {
      const mockRequester = vi.fn<HttpRequester>();
      const client = new OlxHttpClient({ requester: mockRequester, baseRetryDelayMs: 0 });
      try {
        await expect(
          client.fetchImageAsBase64('https://169.254.169.254/latest/meta-data/', 'olx.pl')
        ).rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });
        await expect(
          client.fetchImageAsBase64('http://img.olx.pl/photo.jpg', 'olx.pl')
        ).rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });
        expect(mockRequester).not.toHaveBeenCalled();
      } finally {
        client.destroy();
      }
    });

    it('passes stable per-domain sessionToken objects and clears them on destroy()', async () => {
      const mockRequester = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const client = new OlxHttpClient({ requester: mockRequester, baseRetryDelayMs: 0 });

      await client.requestText({ url: 'https://www.olx.pl/api/v1/offers/', domain: 'olx.pl' });
      await client.requestText({ url: 'https://www.olx.pl/api/v1/offers/', domain: 'olx.pl' });
      await client.requestText({ url: 'https://www.olx.ro/api/v1/offers/', domain: 'olx.ro' });

      const plToken1 = mockRequester.mock.calls[0]![0].sessionToken;
      const plToken2 = mockRequester.mock.calls[1]![0].sessionToken;
      const roToken = mockRequester.mock.calls[2]![0].sessionToken;

      expect(plToken1).toBeTypeOf('object');
      expect(plToken1).toBe(plToken2);
      expect(plToken1).not.toBe(roToken);

      client.destroy();
      await client.requestText({ url: 'https://www.olx.pl/api/v1/offers/', domain: 'olx.pl' });
      const plTokenAfterDestroy = mockRequester.mock.calls[3]![0].sessionToken;
      expect(plTokenAfterDestroy).not.toBe(plToken1);
    });

    it('enforces maxResponseBytes and maxImageBytes post-response on Content-Length and body size', async () => {
      const mockRequester = vi.fn<HttpRequester>();
      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxResponseBytes: 100,
        maxImageBytes: 50,
      });

      try {
        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json', 'content-length': '200' },
          body: '{}',
        });
        await expect(
          client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' })
        ).rejects.toThrow(OlxApiError);

        // Multi-byte UTF-8 payload: 40 Polish 'ą' chars = 80 bytes <= 100; 60 'ą' chars = 120 bytes > 100
        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'text/plain' },
          body: 'ą'.repeat(60),
        });
        await expect(
          client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' })
        ).rejects.toThrow(OlxApiError);

        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'image/jpeg' },
          body: '',
          rawBody: Buffer.alloc(64, 0xff),
        });
        await expect(
          client.fetchImageAsBase64('https://img.olx.pl/large-photo.jpg', 'olx.pl')
        ).rejects.toThrow(OlxApiError);

        // Retries transient 503 even if oversized on first attempt, and permits 304 with large Content-Length
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 503,
            headers: { 'content-type': 'text/plain', 'content-length': '5000', 'retry-after': '0' },
            body: 'Service Unavailable',
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: '{"ok":true}',
          });
        const recovered = await client.requestText({
          url: 'https://www.olx.pl/api/v1/offers/',
          maxRetries: 1,
        });
        expect(recovered.statusCode).toBe(200);

        mockRequester.mockResolvedValueOnce({
          statusCode: 304,
          headers: { 'content-length': '5000' },
          body: '',
        });
        const notModified = await client.requestText({
          url: 'https://www.olx.pl/api/v1/offers/',
        });
        expect(notModified.statusCode).toBe(304);
      } finally {
        client.destroy();
      }
    });

    it('enforces public-IP DNS checks in createSafeDnsLookup and validateResolvedHostIps', async () => {
      const makeMockLookup =
        (result: string | Array<{ address: string; family: number }>): DnsLookupFn =>
        ((_host: string, _opts: unknown, cb: (...args: unknown[]) => void) => {
          if (Array.isArray(result)) {
            cb(null, result);
          } else {
            cb(null, result, result.includes(':') ? 6 : 4);
          }
        }) as unknown as DnsLookupFn;

      const blockedIps = [
        '127.0.0.1',
        '10.0.0.5',
        '169.254.169.254',
        '192.0.2.1',
        '192.168.1.1',
        '198.51.100.1',
        '203.0.113.1',
        '::1',
        '100::1',
        '2001:db8::1',
        'fc00::1',
        'fe80::1',
        '::ffff:127.0.0.1',
      ];
      for (const ip of blockedIps) {
        const safeSingle = createSafeDnsLookup(makeMockLookup(ip));
        await expect(
          new Promise((resolve, reject) => {
            safeSingle('cdn.example.com', { family: 0 }, (err, address) => {
              if (err) reject(err);
              else resolve(address);
            });
          })
        ).rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });

        const safeAll = createSafeDnsLookup(
          makeMockLookup([
            { address: '93.184.216.34', family: 4 },
            { address: ip, family: ip.includes(':') ? 6 : 4 },
          ])
        );
        await expect(
          new Promise((resolve, reject) => {
            safeAll('cdn.example.com', { all: true }, (err, addresses) => {
              if (err) reject(err);
              else resolve(addresses);
            });
          })
        ).rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });

        await expect(
          validateResolvedHostIps('https://cdn.example.com/photo.jpg', async () => [
            { address: ip, family: ip.includes(':') ? 6 : 4 },
          ])
        ).rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });
      }

      const safePublicSingle = createSafeDnsLookup(makeMockLookup('93.184.216.34'));
      const resolvedSingle = await new Promise<string>((resolve, reject) => {
        safePublicSingle('cdn.example.com', {}, (err, address) => {
          if (err) reject(err);
          else resolve(address as string);
        });
      });
      expect(resolvedSingle).toBe('93.184.216.34');

      const safePublicAll = createSafeDnsLookup(
        makeMockLookup([
          { address: '93.184.216.34', family: 4 },
          { address: '2606:4700:4700::1111', family: 6 },
          { address: '2001:4860:4860::8888', family: 6 },
        ])
      );
      const resolvedAll = await new Promise<unknown[]>((resolve, reject) => {
        safePublicAll('cdn.example.com', { all: true }, (err, addresses) => {
          if (err) reject(err);
          else resolve(addresses as unknown[]);
        });
      });
      expect(resolvedAll).toHaveLength(3);

      await expect(
        validateResolvedHostIps('https://cdn.example.com/photo.jpg', async () => [
          { address: '93.184.216.34', family: 4 },
        ])
      ).resolves.toBeUndefined();

      await expect(
        validateResolvedHostIps('https://cdn.example.com/photo.jpg', async () => [])
      ).rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });

      // Enforces DNS preflight deadline and fails fast before invoking lookupAll when budget <= 0
      await expect(
        validateResolvedHostIps(
          'https://cdn.example.com/photo.jpg',
          () => new Promise(() => undefined),
          20
        )
      ).rejects.toMatchObject({ name: 'TimeoutError', code: 'ETIMEDOUT' });

      const uncalledLookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
      await expect(
        validateResolvedHostIps('https://cdn.example.com/photo.jpg', uncalledLookup, 0)
      ).rejects.toMatchObject({ name: 'TimeoutError', code: 'ETIMEDOUT' });
      expect(uncalledLookup).not.toHaveBeenCalled();
    });

    it('enforces public-IP checks on literal IPs, handles 304/transient/redirect limits, and aborts streams mid-flight in defaultGotScrapingRequester', async () => {
      let abortedBeforeEnd = false;
      let serverCalledEnd = false;
      let trapHitCount = 0;
      let transientAttempts = 0;
      const openServerResponses = new Set<http.ServerResponse>();
      let resolveStreamClosed: (() => void) | undefined;
      const streamClosedPromise = new Promise<void>((resolve) => {
        resolveStreamClosed = resolve;
      });

      const server = http.createServer((req, res) => {
        if (req.url === '/ssrf-trap') {
          trapHitCount++;
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('should never be requested');
          return;
        }
        if (req.url === '/redirect-ssrf') {
          const port = (server.address() as { port: number }).port;
          res.writeHead(302, { Location: `http://127.0.0.1:${port}/ssrf-trap` });
          res.end();
          return;
        }
        if (req.url === '/redirect-oversized') {
          const port = (server.address() as { port: number }).port;
          res.writeHead(302, {
            Location: `http://127.0.0.1:${port}/not-modified-large`,
            'Content-Type': 'text/plain',
          });
          res.end(Buffer.alloc(512, 0x52));
          return;
        }
        if (req.url === '/not-modified-large') {
          res.writeHead(304, { 'Content-Length': '5000' });
          res.end();
          return;
        }
        if (req.url === '/transient-oversized') {
          transientAttempts++;
          if (transientAttempts === 1) {
            res.writeHead(503, {
              'Content-Type': 'text/plain',
              'Content-Length': '2048',
              'Retry-After': '0',
            });
            res.end(Buffer.alloc(2048, 0x58));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"recovered":true}');
          return;
        }
        if (req.url === '/transient-always-503') {
          res.writeHead(503, {
            'Content-Type': 'text/plain',
            'Content-Length': '2048',
            'Retry-After': '0',
          });
          res.end(Buffer.alloc(2048, 0x59));
          return;
        }
        // Stream chunk exceeding maxResponseBytes (256) WITHOUT calling res.end()
        openServerResponses.add(res);
        res.once('close', () => {
          if (!res.writableEnded) {
            abortedBeforeEnd = true;
          }
          openServerResponses.delete(res);
          resolveStreamClosed?.();
        });
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.write(Buffer.alloc(512, 0x41));
      });

      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
      });

      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        throw new Error('Failed to bind local test HTTP server');
      }
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const credentialedBaseUrl = `http://testuser:secretpass@127.0.0.1:${address.port}`;
      const client = new OlxHttpClient({
        baseRetryDelayMs: 0,
        maxRetries: 0,
        maxResponseBytes: 256,
        proxyUrl: '',
      });

      let watchdogId: ReturnType<typeof setTimeout> | undefined;
      try {
        const watchdogPromise = new Promise<never>((_resolve, reject) => {
          watchdogId = setTimeout(() => {
            reject(new Error('Timed out waiting for server response socket close'));
          }, 2000);
        });

        const attemptOutcome = (async () => {
          let capturedErr: unknown;
          try {
            await client.requestText({ url: `${credentialedBaseUrl}/stream-oversized` });
          } catch (err) {
            capturedErr = err;
          }
          await streamClosedPromise;
          return capturedErr;
        })();

        const sizeErr = await Promise.race([attemptOutcome, watchdogPromise]);

        expect(sizeErr).toBeInstanceOf(OlxApiError);
        expect((sizeErr as OlxApiError).statusCode).toBe(413);
        expect((sizeErr as OlxApiError).message).not.toContain('secretpass');
        expect((sizeErr as OlxApiError).url).not.toContain('secretpass');
        expect((sizeErr as OlxApiError).url).toContain('***');
        expect(serverCalledEnd).toBe(false);
        expect(abortedBeforeEnd).toBe(true);

        // Redirect hook intercepts loopback SSRF trap before issuing second request
        await expect(
          client.requestText({
            url: `${baseUrl}/redirect-ssrf`,
            validateRedirectUrl: validateImageUrl,
          })
        ).rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });
        expect(trapHitCount).toBe(0);

        // Oversized followed 302 redirect body is aborted against maxBytes
        await expect(
          client.requestText({
            url: `${baseUrl}/redirect-oversized`,
          })
        ).rejects.toMatchObject({ statusCode: 413 });

        // enforcePublicIp rejects literal loopback destinations even without validateRedirectUrl
        await expect(
          client.requestText({
            url: `${baseUrl}/ssrf-trap`,
            enforcePublicIp: true,
          })
        ).rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });
        expect(trapHitCount).toBe(0);

        // Bodyless 304 with Content-Length > maxBytes is permitted by defaultGotScrapingRequester
        const notModifiedRes = await client.requestText({
          url: `${baseUrl}/not-modified-large`,
        });
        expect(notModifiedRes.statusCode).toBe(304);

        // Oversized transient 503 preserves status + Retry-After and recovers on retry
        const recoveredRes = await client.requestText({
          url: `${baseUrl}/transient-oversized`,
          maxRetries: 1,
        });
        expect(recoveredRes.statusCode).toBe(200);
        expect(JSON.parse(recoveredRes.body)).toEqual({ recovered: true });
        expect(transientAttempts).toBe(2);

        // Terminal oversized 503 preserves upstream statusCode 503 when retries are exhausted
        await expect(
          client.requestText({
            url: `${baseUrl}/transient-always-503`,
            maxRetries: 1,
          })
        ).rejects.toMatchObject({ statusCode: 503 });
      } finally {
        if (watchdogId !== undefined) {
          clearTimeout(watchdogId);
        }
        for (const res of openServerResponses) {
          res.destroy();
        }
        client.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe('Unified Redaction, Log Sanitization, Error Boundary & Alert SSRF Guards', () => {
    it.each([
      {
        name: 'user:pass@host',
        input: 'http://alice:s3cr3t@proxy.internal:8080',
        expected: 'http://alice:***@proxy.internal:8080/',
      },
      {
        name: 'username-only token',
        input: 'http://token@proxy:8080',
        expected: 'http://***@proxy:8080/',
      },
      {
        name: 'password-only',
        input: 'http://:secret@proxy:8080',
        expected: 'http://:***@proxy:8080/',
      },
      {
        name: 'malformed URL with user:pass and invalid host whitespace',
        input: 'http://alice:secret@proxy host:8080',
        expected: 'http://alice:***@proxy host:8080',
      },
      {
        name: 'malformed URL with username-only token',
        input: 'http://token@bad proxy:8080',
        expected: 'http://***@bad proxy:8080',
      },
      {
        name: 'malformed URL with password-only',
        input: 'http://:secret@bad proxy:8080',
        expected: 'http://:***@bad proxy:8080',
      },
      {
        name: 'schemeless user:pass@host',
        input: 'alice_user:secret@proxy.internal:8080',
        expected: 'alice_user:***@proxy.internal:8080',
      },
      {
        name: 'schemeless :pass@host',
        input: ':secret@proxy.internal:8080',
        expected: ':***@proxy.internal:8080',
      },
      {
        name: 'schemeless token@host',
        input: 'token@proxy.internal:8080',
        expected: '***@proxy.internal:8080',
      },
      {
        name: 'IPv6 user:pass',
        input: 'https://user:pass@[::1]:8080/path',
        expected: 'https://user:***@[::1]:8080/path',
      },
      {
        name: 'IPv6 username-only token',
        input: 'https://token@[::1]:8080/path',
        expected: 'https://***@[::1]:8080/path',
      },
    ])('maskProxyUrl masks $name', ({ input, expected }) => {
      expect(maskProxyUrl(input)).toBe(expected);
    });

    it('redactSensitiveText redacts headers, escaped JSON secrets, OAuth ?code=, OLX tokens/JWTs, and decoded proxy creds while preserving query emails', () => {
      const rawHeaders = [
        'Authorization: Bearer header-secret-token-123',
        'Proxy-Authorization: Basic dXNlcjpwYXNzd29yZA==',
        'Cookie: session_id=cookie-secret-1; theme=dark',
        'Set-Cookie: sid=setcookie-secret-1; Path=/; HttpOnly',
        'Standalone Bearer standaloneToken1234 and Basic c2VjcmV0VG9rZW4=',
      ].join('\n');
      const redactedHeaders = redactSensitiveText(rawHeaders);
      expect(redactedHeaders).toContain('Authorization: ***');
      expect(redactedHeaders).toContain('Proxy-Authorization: ***');
      expect(redactedHeaders).toContain('Cookie: ***');
      expect(redactedHeaders).toContain('Set-Cookie: ***');
      expect(redactedHeaders).toContain('Bearer ***');
      expect(redactedHeaders).toContain('Basic ***');
      expect(redactedHeaders).not.toContain('header-secret-token-123');
      expect(redactedHeaders).not.toContain('dXNlcjpwYXNzd29yZA==');
      expect(redactedHeaders).not.toContain('cookie-secret-1');
      expect(redactedHeaders).not.toContain('setcookie-secret-1');
      expect(redactedHeaders).not.toContain('standaloneToken1234');
      expect(redactedHeaders).not.toContain('c2VjcmV0VG9rZW4=');

      const jsonPayload = JSON.stringify({
        cookie: 'sid=secret-cookie',
        'set-cookie': 'sid=secret-set-cookie',
        authorization: 'Bearer json-auth-secret',
        'proxy-authorization': 'Basic json-proxy-secret',
        access_token: 'olx-at-1',
        refresh_token: 'olx-rt-1',
        id_token: 'olx-it-1',
        client_secret: 'olx-cs-1',
        code_verifier: 'olx-cv-1',
        accessToken: 'olx-at-2',
        refreshToken: 'olx-rt-2',
      });
      const redactedJson = redactSensitiveText(jsonPayload);
      for (const secret of [
        'secret-cookie',
        'secret-set-cookie',
        'json-auth-secret',
        'json-proxy-secret',
        'olx-at-1',
        'olx-rt-1',
        'olx-it-1',
        'olx-cs-1',
        'olx-cv-1',
        'olx-at-2',
        'olx-rt-2',
      ]) {
        expect(redactedJson).not.toContain(secret);
      }

      const escapedJson = redactSensitiveText(
        '{"client_secret":"abc\\"def","authorization":"Bearer x\\"y","accessToken":"tok\\"1"}'
      );
      expect(escapedJson).toBe(
        '{"client_secret":"***","authorization":"***","accessToken":"***"}'
      );

      const oauthAndJwt =
        'https://www.olx.pl/d/callback/?code=oauthFirst123&state=ok ' +
        'https://www.olx.pl/d/callback/?state=ok&code=oauthSecond456#done ' +
        'access_token=q_at&refresh_token=q_rt&id_token=q_it&client_secret=q_cs&code_verifier=q_cv&accessToken=q_at2&refreshToken=q_rt2 ' +
        'jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sigPart12345';
      const redactedOAuth = redactSensitiveText(oauthAndJwt);
      expect(redactedOAuth).toContain('?code=***&state=ok');
      expect(redactedOAuth).toContain('&code=***#done');
      expect(redactedOAuth).toContain('eyJ***.***');
      for (const secret of [
        'oauthFirst123',
        'oauthSecond456',
        'q_at',
        'q_rt',
        'q_it',
        'q_cs',
        'q_cv',
        'q_at2',
        'q_rt2',
        'sigPart12345',
      ]) {
        expect(redactedOAuth).not.toContain(secret);
      }

      // Username-only and password-only percent-decoded proxy credentials + IPv6 userinfo
      const tokenProxy = 'http://tok%2Bsecret%3D1@proxy.internal:8443';
      const redactedTokenLog = redactSensitiveText(
        `Proxy ${tokenProxy} failed for raw tok+secret=1 and encoded tok%2Bsecret%3D1`,
        tokenProxy
      );
      expect(redactedTokenLog).toContain('http://***@proxy.internal:8443');
      expect(redactedTokenLog).not.toContain('tok+secret=1');
      expect(redactedTokenLog).not.toContain('tok%2Bsecret%3D1');

      const colonProxy = 'http://alice:p%40ss%3A123@proxy.internal:8080';
      const colonRedacted = redactSensitiveText(
        `Connect via ${colonProxy}/path (decoded p@ss:123 and encoded p%40ss%3A123)`,
        colonProxy
      );
      expect(colonRedacted).not.toContain('p@ss:123');
      expect(colonRedacted).not.toContain('p%40ss%3A123');
      expect(redactSensitiveText('Failed https://token@[::1]:8080/path')).toBe(
        'Failed https://***@[::1]:8080/path'
      );
      expect(redactSensitiveText('Failed https://:pass@[::1]:8080/path')).toBe(
        'Failed https://:***@[::1]:8080/path'
      );

      // Query emails are never misredacted as URL userinfo
      expect(redactSensitiveText('https://example.com?email=a@b.com')).toBe(
        'https://example.com?email=a@b.com'
      );
      expect(redactSensitiveText('https://example.com/profile?contact=alice@example.org#top')).toBe(
        'https://example.com/profile?contact=alice@example.org#top'
      );
    });

    it('sanitizeLogText and logger strip ANSI CSI/OSC/2-byte sequences and C0/DEL control chars after redacting secrets', () => {
      const rawLog =
        '\u001b[31mCookie: sid=cookieSecretVal\r\n' +
        'Authorization: Bearer bearerSecret1234\n' +
        '\u001b]0;spoofedWindowTitle\u0007' +
        '\u001b]8;;https://evil.example\u001b\\' +
        '\u001bM\tSAFE_VISIBLE_LINE\u0000\u001f\u007f';

      const sanitized = sanitizeLogText(rawLog);
      expect(sanitized).not.toContain('cookieSecretVal');
      expect(sanitized).not.toContain('bearerSecret1234');
      expect(sanitized).not.toContain('spoofedWindowTitle');
      expect(sanitized).not.toContain('evil.example');
      expect(sanitized).not.toMatch(/\u001b/);
      expect(sanitized).not.toMatch(/[\u0000-\u001f\u007f]/);
      expect(sanitized).toContain('Cookie: ***');
      expect(sanitized).toContain('Authorization: ***');
      expect(sanitized).toContain('SAFE_VISIBLE_LINE');

      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const prevLevel = process.env.OLX_LOG_LEVEL;
      process.env.OLX_LOG_LEVEL = 'debug';
      try {
        logger.warn(
          '\u001b[31mCookie: sid=secretCookieVal\r\nFAKE_LOG_LINE\u001b]0;spoofTitle\u0007\u001bM\tAuthorization: Bearer secretBearerTok\u007f',
          { nested: 'line1\nline2\u001b[32m access_token=metaAccessSecret' }
        );
        const lines = stderrSpy.mock.calls.map((c) => String(c[0]));
        const logged = lines.join('');
        expect(logged).not.toContain('secretCookieVal');
        expect(logged).not.toContain('secretBearerTok');
        expect(logged).not.toContain('metaAccessSecret');
        expect(logged).not.toContain('spoofTitle');
        expect(logged).not.toMatch(/\u001b/);
        expect(logged).not.toMatch(/[\r\t\u0000-\u0008\u000b-\u001f\u007f]/);
        for (const line of lines) {
          expect(line.endsWith('\n')).toBe(true);
          expect(line.slice(0, -1)).not.toContain('\n');
        }
        expect(logged).toContain('FAKE_LOG_LINE');
        expect(logged).toContain('Cookie: ***');
      } finally {
        stderrSpy.mockRestore();
        if (prevLevel === undefined) {
          delete process.env.OLX_LOG_LEVEL;
        } else {
          process.env.OLX_LOG_LEVEL = prevLevel;
        }
      }
    });

    it('toToolError redacts unexpected error messages before returning UNKNOWN_ERROR payload', () => {
      const unexpectedErrResult = toToolError(
        new Error(
          'Unexpected failure via http://user:proxySecret99@127.0.0.1:8080/cb?code=oauthSecret123 ' +
            'with Proxy-Authorization: Basic dXNlcjpwYXNz access_token=atSecret99 Authorization: Bearer eyJabcd.eyJefgh.ijkl'
        )
      );
      expect(unexpectedErrResult.isError).toBe(true);
      const unexpectedPayload = JSON.parse(unexpectedErrResult.content[0]!.text) as {
        code: string;
        message: string;
      };
      expect(unexpectedPayload.code).toBe('UNKNOWN_ERROR');
      expect(unexpectedPayload.message).not.toContain('proxySecret99');
      expect(unexpectedPayload.message).not.toContain('oauthSecret123');
      expect(unexpectedPayload.message).not.toContain('dXNlcjpwYXNz');
      expect(unexpectedPayload.message).not.toContain('atSecret99');
      expect(unexpectedPayload.message).not.toContain('eyJabcd');
      expect(unexpectedPayload.message).toContain('http://user:***@127.0.0.1:8080/cb?code=***');
      expect(unexpectedPayload.message).toContain('Proxy-Authorization: ***');
      expect(unexpectedPayload.message).toContain('access_token=***');
      expect(unexpectedPayload.message).toContain('Authorization: ***');
    });

    it('blocks NAT64 64:ff9b::/96, falls back to DEFAULT_ALERT_TIMEOUT_MS on invalid timeoutMs, and wraps sync-throwing customAsyncLookup cleanly', async () => {
      for (const badUrl of [
        'https://[64:FF9B:0:0::10.0.0.1]/hook',
        'https://[64:ff9b::169.254.169.254]/hook',
        'https://[64:ff9b::a9fe:a9fe]/hook',
      ]) {
        expect(() => validateAlertWebhookUrl(badUrl)).toThrow(OlxError);
      }

      const nat64Lookup = createAlertSafeDnsLookup(async (host) => {
        if (host === 'nat64-upper.example') {
          return [{ address: '64:FF9B:0:0::10.0.0.1', family: 6 }];
        }
        return [{ address: '64:ff9b::a9fe:a9fe', family: 6 }];
      });

      for (const host of ['nat64-upper.example', 'nat64-comp.example']) {
        await expect(
          new Promise((resolve, reject) => {
            nat64Lookup(host, { all: false }, (err, addr) => (err ? reject(err) : resolve(addr)));
          })
        ).rejects.toThrow(/Disallowed resolved IPv6/);
        await expect(
          new Promise((resolve, reject) => {
            nat64Lookup(host, { all: true }, (err, addrs) => (err ? reject(err) : resolve(addrs)));
          })
        ).rejects.toThrow(/Disallowed resolved IPv6/);
      }

      // Invalid/non-positive timeoutMs falls back to DEFAULT_ALERT_TIMEOUT_MS instead of 1ms clamp
      for (const invalidTimeout of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
        const fallbackLookup = createAlertSafeDnsLookup(
          async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            return [{ address: '93.184.216.34', family: 4 }];
          },
          invalidTimeout
        );
        const resolved = await new Promise<string>((resolve, reject) => {
          fallbackLookup('public.example', {}, (err, addr) =>
            err ? reject(err) : resolve(addr as string)
          );
        });
        expect(resolved).toBe('93.184.216.34');

        const notifier = new SessionAlertNotifier({
          webhookUrl: 'https://hooks.example.com/hook',
          timeoutMs: invalidTimeout,
        });
        expect((notifier as unknown as { timeoutMs: number }).timeoutMs).toBe(
          DEFAULT_ALERT_TIMEOUT_MS
        );
      }

      const clampedNotifier = new SessionAlertNotifier({
        webhookUrl: 'https://hooks.example.com/hook',
        timeoutMs: 1e12,
      });
      expect((clampedNotifier as unknown as { timeoutMs: number }).timeoutMs).toBe(
        MAX_ALERT_TIMEOUT_MS
      );

      // Synchronous throws inside customAsyncLookup convert cleanly into async callback errors
      const syncThrowLookup = createAlertSafeDnsLookup((() => {
        throw new Error('synchronous lookup boom');
      }) as unknown as (host: string) => Promise<Array<{ address: string; family: number }>>);

      let syncThrownDuringCall = false;
      const asyncErrPromise = new Promise<unknown>((resolve) => {
        try {
          syncThrowLookup('sync-throw.example', {}, (err) => resolve(err));
        } catch {
          syncThrownDuringCall = true;
          resolve(undefined);
        }
      });
      expect(syncThrownDuringCall).toBe(false);
      const callbackErr = await asyncErrPromise;
      expect(callbackErr).toBeInstanceOf(Error);
      expect((callbackErr as Error).message).toBe('synchronous lookup boom');
    });
  });
});
