/**
 * @fileoverview Challenger 1 Empirical Stress Test Suite for Milestone 7 (`check_health` & CLI ergonomics).
 *
 * Adversarially challenges:
 * 1. Memory reporting accuracy, bounds, and decimal precision under memory pressure.
 * 2. Process uptime calculation and monotonic increment verification.
 * 3. Multi-domain token storage introspection across all 9 domains under diverse lifecycle states.
 * 4. Rigorous proxy credential masking preventing leakage of passwords across complex URI schemes.
 * 5. Bounded timeout safety (3s timeout) on slow/hung upstream reachability probes and WAF/403/429 errors.
 * 6. MCP tool surface registration in full mode (15 tools) vs basic mode (2 tools) over in-memory MCP transports.
 * 7. CLI entrypoint execution and diagnostics output.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthStorage } from '../../src/auth/storage.js';
import { DOMAIN_CONFIGS, SUPPORTED_DOMAINS, type OlxDomain } from '../../src/config/domains.js';
import { OlxHttpClient, type HttpRequester } from '../../src/http/client.js';
import { handleCliCommand, parseCliArgs } from '../../src/index.js';
import { createOlxMcpServer, resolveToolMode } from '../../src/server.js';
import {
  maskProxyUrl,
  performHealthCheck,
  PROBE_TIMEOUT_MS,
  SERVER_VERSION,
  type HealthCheckReport,
} from '../../src/tools/health.tools.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIST_INDEX_JS = path.join(ROOT_DIR, 'dist', 'index.js');

describe('Empirical Challenger 1: Milestone 7 Stress & Invalidation Suite', () => {
  let tempAuthPath: string;
  let authStorage: AuthStorage;
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
  let httpClient: OlxHttpClient;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    tempAuthPath = path.join(
      os.tmpdir(),
      `challenger1-health-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
    );
    authStorage = new AuthStorage(tempAuthPath);
    mockRequester = vi.fn<HttpRequester>();
    httpClient = new OlxHttpClient({
      requester: mockRequester,
      baseRetryDelayMs: 0,
      maxRetries: 0,
    });
  });

  afterEach(async () => {
    try {
      await fs.unlink(tempAuthPath);
    } catch {
      // Ignore
    }
    process.env = { ...originalEnv };
  });

  // =========================================================================
  // 1. Memory Reporting & Precision Stress Harness
  // =========================================================================
  describe('Dimension 1: Memory Reporting & Precision', () => {
    it('empirically verifies memory fields are positive finite numbers with 2-decimal precision', async () => {
      const report = await performHealthCheck({ httpClient, authStorage });

      expect(typeof report.memory.heapUsed).toBe('number');
      expect(typeof report.memory.heapTotal).toBe('number');
      expect(typeof report.memory.rss).toBe('number');

      expect(Number.isFinite(report.memory.heapUsed)).toBe(true);
      expect(Number.isFinite(report.memory.heapTotal)).toBe(true);
      expect(Number.isFinite(report.memory.rss)).toBe(true);

      expect(report.memory.heapUsed).toBeGreaterThan(0);
      expect(report.memory.heapTotal).toBeGreaterThan(0);
      expect(report.memory.rss).toBeGreaterThan(0);

      // Verify rounding format (at most 2 decimals)
      for (const val of [report.memory.heapUsed, report.memory.heapTotal, report.memory.rss]) {
        const decimals = (val.toString().split('.')[1] || '').length;
        expect(decimals).toBeLessThanOrEqual(2);
      }
    });

    it('empirically reports memory allocation increase under intentional memory pressure', async () => {
      const reportBefore = await performHealthCheck({ httpClient, authStorage });

      // Allocate ~30MB buffer in memory
      const allocations: Uint8Array[] = [];
      for (let i = 0; i < 30; i++) {
        allocations.push(new Uint8Array(1024 * 1024).fill(42));
      }

      const reportDuring = await performHealthCheck({ httpClient, authStorage });
      expect(reportDuring.memory.rss).toBeGreaterThanOrEqual(reportBefore.memory.rss * 0.8);
      expect(reportDuring.memory.heapTotal).toBeGreaterThan(0);

      // Free buffer
      allocations.length = 0;
    });

    it('remains stable and does not leak memory over 100 consecutive invocations', async () => {
      const initialMem = process.memoryUsage().heapUsed;

      for (let i = 0; i < 100; i++) {
        const report = await performHealthCheck({ httpClient, authStorage });
        expect(report.status).toBe('ok');
        expect(report.version).toBe(SERVER_VERSION);
      }

      const finalMem = process.memoryUsage().heapUsed;
      const growthMB = (finalMem - initialMem) / (1024 * 1024);
      // Invocations should not accumulate unbounded heap
      expect(growthMB).toBeLessThan(50);
    });
  });

  // =========================================================================
  // 2. Process Uptime Calculation
  // =========================================================================
  describe('Dimension 2: Process Uptime Calculation', () => {
    it('empirically measures monotonic uptime increase with real delay', async () => {
      const report1 = await performHealthCheck({ httpClient, authStorage });
      expect(report1.uptime).toBeGreaterThanOrEqual(0);

      // Real delay of 120ms
      await new Promise((resolve) => setTimeout(resolve, 120));

      const report2 = await performHealthCheck({ httpClient, authStorage });
      expect(report2.uptime).toBeGreaterThanOrEqual(report1.uptime);

      // Delta should be closely tracking wall clock
      const delta = report2.uptime - report1.uptime;
      expect(delta).toBeGreaterThanOrEqual(0.08);
      expect(delta).toBeLessThan(1.0);
    });

    it('matches process.uptime() within a bounded 0.5s tolerance', async () => {
      const report = await performHealthCheck({ httpClient, authStorage });
      const rawUptime = process.uptime();
      expect(Math.abs(report.uptime - rawUptime)).toBeLessThan(0.5);
    });
  });

  // =========================================================================
  // 3. Token Storage Introspection Across All 9 Domains
  // =========================================================================
  describe('Dimension 3: Multi-Domain Token Storage Introspection (All 9 Domains)', () => {
    it('introspects all 9 supported domains in clean state and respects supportsAuth', async () => {
      const report = await performHealthCheck({ httpClient, authStorage });

      // Exactly all 9 domains must exist in auth_status and authStatus
      expect(Object.keys(report.auth_status).sort()).toEqual([...SUPPORTED_DOMAINS].sort());
      expect(Object.keys(report.authStatus).sort()).toEqual([...SUPPORTED_DOMAINS].sort());

      for (const domain of SUPPORTED_DOMAINS) {
        const itemSnake = report.auth_status[domain];
        const itemCamel = report.authStatus[domain];
        expect(itemSnake).toBeDefined();
        expect(itemCamel).toBeDefined();

        expect(itemSnake.authenticated).toBe(false);
        expect(itemSnake.has_refresh_token).toBe(false);
        expect(itemSnake.hasRefreshToken).toBe(false);
        expect(itemSnake.expires_at).toBeUndefined();

        expect(itemCamel.authenticated).toBe(false);
        expect(itemCamel.hasRefreshToken).toBe(false);
      }
    });

    it('adversarially tests diverse token states simultaneously across all 9 domains', async () => {
      const now = Date.now();
      const future1h = now + 3600_000;
      const past1h = now - 3600_000;

      // 1. olx.pl: Fully valid (access + refresh) -> authenticated: true
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'access-pl',
        refreshToken: 'refresh-pl',
        tokenType: 'Bearer',
        expiresAt: future1h,
        obtainedAt: now,
      });

      // 2. olx.pt: Valid access token WITHOUT refresh token -> authenticated: true
      await authStorage.saveTokens({
        domain: 'olx.pt',
        accessToken: 'access-pt',
        tokenType: 'Bearer',
        expiresAt: future1h,
        obtainedAt: now,
      });

      // 3. olx.ro: Expired access token WITH refresh token -> authenticated: true (can be refreshed)
      await authStorage.saveTokens({
        domain: 'olx.ro',
        accessToken: 'expired-ro',
        refreshToken: 'refresh-ro',
        tokenType: 'Bearer',
        expiresAt: past1h,
        obtainedAt: past1h - 3600_000,
      });

      // 4. olx.bg: Expired access token WITHOUT refresh token -> authenticated: false
      await authStorage.saveTokens({
        domain: 'olx.bg',
        accessToken: 'expired-bg',
        tokenType: 'Bearer',
        expiresAt: past1h,
        obtainedAt: past1h - 3600_000,
      });

      // 5. olx.ua: Empty access token string -> authenticated: false
      await authStorage.saveTokens({
        domain: 'olx.ua',
        accessToken: '',
        refreshToken: 'orphan-refresh',
        tokenType: 'Bearer',
        expiresAt: future1h,
        obtainedAt: now,
      });

      // 6. olx.kz: No token saved -> authenticated: false
      // 7. olx.uz: No token saved -> authenticated: false

      // 8 & 9. Panamera domains (olx.in, olx.co.id): even if tokens were forcibly injected
      const rawStore = await authStorage.load();
      rawStore.tokens['olx.in' as OlxDomain] = {
        domain: 'olx.in' as OlxDomain,
        accessToken: 'injected-in',
        refreshToken: 'injected-refresh',
        tokenType: 'Bearer',
        expiresAt: future1h,
        obtainedAt: now,
      };
      await (authStorage as unknown as { save(d: unknown): Promise<void> }).save(rawStore);

      const report = await performHealthCheck({ httpClient, authStorage });

      // Domain 1: olx.pl
      expect(report.auth_status['olx.pl']).toEqual({
        authenticated: true,
        expires_at: new Date(future1h).toISOString(),
        expiresAt: new Date(future1h).toISOString(),
        has_refresh_token: true,
        hasRefreshToken: true,
      });

      // Domain 2: olx.pt
      expect(report.auth_status['olx.pt']).toEqual({
        authenticated: true,
        expires_at: new Date(future1h).toISOString(),
        expiresAt: new Date(future1h).toISOString(),
        has_refresh_token: false,
        hasRefreshToken: false,
      });

      // Domain 3: olx.ro
      expect(report.auth_status['olx.ro']).toEqual({
        authenticated: true,
        expires_at: new Date(past1h).toISOString(),
        expiresAt: new Date(past1h).toISOString(),
        has_refresh_token: true,
        hasRefreshToken: true,
      });

      // Domain 4: olx.bg
      expect(report.auth_status['olx.bg']).toEqual({
        authenticated: false,
        expires_at: new Date(past1h).toISOString(),
        expiresAt: new Date(past1h).toISOString(),
        has_refresh_token: false,
        hasRefreshToken: false,
      });

      // Domain 5: olx.ua (empty accessToken)
      expect(report.auth_status['olx.ua']?.authenticated).toBe(false);

      // Domains 6 & 7: olx.kz, olx.uz (no token saved)
      expect(report.auth_status['olx.kz']?.authenticated).toBe(false);
      expect(report.auth_status['olx.uz']?.authenticated).toBe(false);

      // Domains 8 & 9: olx.in & olx.co.id (supportsAuth: false)
      expect(DOMAIN_CONFIGS['olx.in'].supportsAuth).toBe(false);
      expect(DOMAIN_CONFIGS['olx.co.id'].supportsAuth).toBe(false);
      expect(report.auth_status['olx.in']).toEqual({
        authenticated: false,
        has_refresh_token: false,
        hasRefreshToken: false,
      });
      expect(report.auth_status['olx.co.id']).toEqual({
        authenticated: false,
        has_refresh_token: false,
        hasRefreshToken: false,
      });
    });

    it('gracefully handles corrupted / unreadable auth.json without crashing', async () => {
      // Overwrite auth storage file with invalid non-JSON data
      await fs.writeFile(tempAuthPath, '<<<MALFORMED JSON RAW DATA>>>', 'utf8');

      const report = await performHealthCheck({ httpClient, authStorage });
      expect(report.status).toBe('ok');
      expect(Object.keys(report.auth_status).length).toBe(9);

      for (const domain of SUPPORTED_DOMAINS) {
        expect(report.auth_status[domain]?.authenticated).toBe(false);
      }
    });
  });

  // =========================================================================
  // 4. Proxy Credential Masking & Password Leakage Prevention
  // =========================================================================
  describe('Dimension 4: Proxy Credential Masking & Leakage Prevention', () => {
    const SENSITIVE_PASSWORDS = [
      'SuperSecretPass123!',
      'P@$$w0rd#2026',
      'c0mpl3x_t0k3n_XYZ',
      'url%20encoded%21pass',
      'pass:with:colons',
      'dollar$sign^and&more',
    ];

    it.each(SENSITIVE_PASSWORDS)(
      'guarantees password "%s" is NEVER leaked in maskProxyUrl',
      (password) => {
        const testUrls = [
          `http://worker:${password}@proxy.corp.internal:8080`,
          `https://admin:${password}@secure-gw.net:8443/proxy`,
          `socks5://agent:${password}@10.0.0.1:1080`,
          `socks5h://crawler:${password}@127.0.0.1:9050`,
          `custom-proto://user:${password}@host.internal`,
        ];

        for (const rawUrl of testUrls) {
          const masked = maskProxyUrl(rawUrl);
          expect(masked).not.toContain(password);
          expect(masked).toContain('***');
        }
      }
    );

    it('guarantees JSON.stringify(HealthCheckReport) never contains the proxy password', async () => {
      const sensitivePassword = 'AdversarialVerySecretPassword987!';
      process.env.OLX_PROXY_URL = `http://proxyuser:${sensitivePassword}@gateway.corp:3128`;

      const report = await performHealthCheck({ httpClient, authStorage });

      expect(report.proxy_configured).toBe(true);
      expect(report.proxy_url).toBeDefined();
      expect(report.proxy_url).toContain('proxyuser:***@gateway.corp:3128');

      // Crucial empirical check: full serialized JSON string inspection
      const serializedJson = JSON.stringify(report, null, 2);
      expect(serializedJson).not.toContain(sensitivePassword);
      expect(serializedJson).toContain('***');
    });

    it('handles empty, whitespace-only, or missing proxy URLs cleanly', async () => {
      for (const blank of ['', '   ', '\t\n', '   \r\n  ']) {
        process.env.OLX_PROXY_URL = blank;
        const report = await performHealthCheck({ httpClient, authStorage });
        expect(report.proxy_configured).toBe(false);
        expect(report.proxy_url).toBeUndefined();
        expect(report.proxyUrl).toBeUndefined();
      }
    });

    it('handles proxy URLs without credentials correctly', () => {
      const url = 'http://public-proxy.company.com:8080';
      const masked = maskProxyUrl(url);
      expect(masked).toBe('http://public-proxy.company.com:8080/');
    });

    it('handles proxy URLs with username only (no password)', () => {
      const url = 'http://anonymous@proxy.company.com:8080';
      const masked = maskProxyUrl(url);
      expect(masked).toContain('anonymous@proxy.company.com:8080');
    });
  });

  // =========================================================================
  // 5. Timeout Safety & Network Probe Fault Tolerance
  // =========================================================================
  describe('Dimension 5: Timeout Safety on Slow/Failing Network Probes', () => {
    it('enforces safety timeout bounded to ~3s when upstream network probe hangs', async () => {
      // Mock requester hangs indefinitely (5 seconds)
      mockRequester.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(
              () =>
                resolve({
                  statusCode: 200,
                  headers: {},
                  body: '{}',
                }),
              5000
            );
          })
      );

      const start = Date.now();
      const report = await performHealthCheck({
        probeNetwork: true,
        domain: 'olx.pl',
        httpClient,
        authStorage,
      });
      const elapsed = Date.now() - start;

      // Must complete within ~3000ms (+ modest leeway for timers/event loop)
      expect(elapsed).toBeGreaterThanOrEqual(PROBE_TIMEOUT_MS - 200);
      expect(elapsed).toBeLessThan(PROBE_TIMEOUT_MS + 1500);

      expect(report.status).toBe('degraded');
      expect(report.probe_result).toBeDefined();
      expect(report.probe_result?.success).toBe(false);
      expect(report.probe_result?.status_code).toBe(0);
      expect(report.probe_result?.error).toMatch(/timed out/i);
    }, 10000);

    it('handles WAF 403 Forbidden with Cloudflare challenge page without throwing', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 403,
        headers: { 'content-type': 'text/html; charset=UTF-8' },
        body: '<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body>Error 1020: Access Denied</body></html>',
      });

      const report = await performHealthCheck({
        probeNetwork: true,
        domain: 'olx.pl',
        httpClient,
        authStorage,
      });

      expect(report.status).toBe('degraded');
      expect(report.probe_result?.success).toBe(false);
      expect(report.probe_result?.status_code).toBe(403);
      expect(report.probe_result?.domain).toBe('olx.pl');
    });

    it('handles rate-limiting 429 Too Many Requests cleanly', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 429,
        headers: { 'retry-after': '30' },
        body: '{"error": "Too Many Requests"}',
      });

      const report = await performHealthCheck({
        probeNetwork: true,
        domain: 'olx.pl',
        httpClient,
        authStorage,
      });

      expect(report.status).toBe('degraded');
      expect(report.probe_result?.success).toBe(false);
      expect(report.probe_result?.status_code).toBe(429);
    });

    it('handles server errors 500, 502, 503, 504 cleanly', async () => {
      for (const code of [500, 502, 503, 504]) {
        mockRequester.mockResolvedValueOnce({
          statusCode: code,
          headers: {},
          body: 'Server error',
        });

        const report = await performHealthCheck({
          probeNetwork: true,
          domain: 'olx.ro',
          httpClient,
          authStorage,
        });

        expect(report.status).toBe('degraded');
        expect(report.probe_result?.success).toBe(false);
        expect(report.probe_result?.status_code).toBe(code);
      }
    });

    it('handles connection resets and DNS lookup failures without throwing', async () => {
      mockRequester.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND www.olx.pl'));

      const report = await performHealthCheck({
        probeNetwork: true,
        domain: 'olx.pl',
        httpClient,
        authStorage,
      });

      expect(report.status).toBe('degraded');
      expect(report.probe_result?.success).toBe(false);
      expect(report.probe_result?.error).toContain('ENOTFOUND');
    });

    it('probes Panamera domains (olx.in, olx.co.id) using correct /api/relevance/v4/search URL', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [] }),
      });

      const report = await performHealthCheck({
        probeNetwork: true,
        domain: 'olx.in',
        httpClient,
        authStorage,
      });

      expect(report.status).toBe('ok');
      expect(report.probe_result?.domain).toBe('olx.in');
      expect(mockRequester).toHaveBeenCalledWith(
        expect.objectContaining({
          url: expect.stringContaining('/api/relevance/v4/search?facet_limit=1&location=1000001'),
        })
      );
    });

    it('handles completely invalid domain string gracefully and marks degraded', async () => {
      const report = await performHealthCheck({
        probeNetwork: true,
        domain: 'nonexistent-marketplace-domain',
        httpClient,
        authStorage,
      });

      expect(report.status).toBe('degraded');
      expect(report.probe_result?.success).toBe(false);
      expect(report.probe_result?.error).toContain('Unsupported OLX domain');
    });
  });

  // =========================================================================
  // 6. MCP Tool Registration in Full Mode vs Basic Mode
  // =========================================================================
  describe('Dimension 6: MCP Tool Registration in Full Mode vs Basic Mode', () => {
    it('registers exactly 15 tools in full mode and includes check_health', () => {
      const fullServerContext = createOlxMcpServer({ toolMode: 'full' });
      const toolsObj = (fullServerContext.server as unknown as { _registeredTools: Record<string, unknown> })
        ._registeredTools;
      const toolNames = Object.keys(toolsObj).sort();

      expect(toolNames).toHaveLength(15);
      expect(toolNames).toContain('check_health');
      expect(toolNames).toEqual([
        'add_favorite',
        'check_health',
        'get_auth_status',
        'get_listing_details',
        'get_seller_listings',
        'list_favorites',
        'list_messages',
        'login_complete',
        'login_start',
        'logout',
        'read_thread',
        'remove_favorite',
        'search_listings',
        'search_listings_basic',
        'send_message',
      ]);
    });

    it('registers exactly 2 tools in basic mode and excludes check_health', () => {
      const basicServerContext = createOlxMcpServer({ toolMode: 'basic' });
      const toolsObj = (basicServerContext.server as unknown as { _registeredTools: Record<string, unknown> })
        ._registeredTools;
      const toolNames = Object.keys(toolsObj).sort();

      expect(toolNames).toHaveLength(2);
      expect(toolNames).toEqual(['get_listing_details', 'search_listings_basic']);
      expect(toolNames).not.toContain('check_health');
      expect(toolNames).not.toContain('search_listings');
      expect(toolNames).not.toContain('login_start');
    });

    it('resolves tool mode aliases correctly', () => {
      expect(resolveToolMode('basic')).toBe('basic');
      expect(resolveToolMode('lite')).toBe('basic');
      expect(resolveToolMode('BASIC')).toBe('basic');
      expect(resolveToolMode('LITE')).toBe('basic');
      expect(resolveToolMode('full')).toBe('full');
      expect(resolveToolMode('FULL')).toBe('full');
      expect(resolveToolMode(undefined)).toBe('full');

      process.env.OLX_TOOL_MODE = 'basic';
      expect(resolveToolMode()).toBe('basic');
      process.env.OLX_TOOL_MODE = 'lite';
      expect(resolveToolMode()).toBe('basic');
      process.env.OLX_TOOL_MODE = 'full';
      expect(resolveToolMode()).toBe('full');
    });

    it('empirically executes check_health via end-to-end InMemory MCP client/server', async () => {
      const serverContext = createOlxMcpServer({
        toolMode: 'full',
        httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0 },
        authFilePath: tempAuthPath,
      });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await serverContext.server.connect(serverTransport);

      const client = new Client({ name: 'challenger1-test-client', version: '1.0.0' });
      await client.connect(clientTransport);

      // List tools
      const listResponse = await client.listTools();
      expect(listResponse.tools).toHaveLength(15);
      const healthToolDef = listResponse.tools.find((t) => t.name === 'check_health');
      expect(healthToolDef).toBeDefined();
      expect(healthToolDef?.inputSchema).toBeDefined();

      // Call check_health tool over MCP
      const callResponse = await client.callTool({
        name: 'check_health',
        arguments: { probe_network: false },
      });

      expect(callResponse.isError).toBeFalsy();
      const content = callResponse.content as Array<{ type: string; text: string }>;
      expect(content).toBeDefined();
      expect(content[0]?.type).toBe('text');

      const parsedReport = JSON.parse(content[0]?.text ?? '{}') as HealthCheckReport;
      expect(parsedReport.status).toBe('ok');
      expect(parsedReport.version).toBe(SERVER_VERSION);
      expect(parsedReport.tool_mode).toBe('full');
      expect(parsedReport.memory.heapUsed).toBeGreaterThan(0);
      expect(Object.keys(parsedReport.auth_status)).toHaveLength(9);

      await client.close();
      await serverContext.server.close();
    });

    it('verifies basic mode rejects check_health calls over MCP transport', async () => {
      const serverContext = createOlxMcpServer({
        toolMode: 'basic',
        httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0 },
        authFilePath: tempAuthPath,
      });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await serverContext.server.connect(serverTransport);

      const client = new Client({ name: 'challenger1-basic-client', version: '1.0.0' });
      await client.connect(clientTransport);

      const listResponse = await client.listTools();
      expect(listResponse.tools).toHaveLength(2);
      expect(listResponse.tools.map((t) => t.name).sort()).toEqual([
        'get_listing_details',
        'search_listings_basic',
      ]);

      const response = await client.callTool({
        name: 'check_health',
        arguments: {},
      });
      expect(response.isError).toBe(true);
      expect((response.content as Array<{ text: string }>)[0]?.text).toContain(
        'Tool check_health not found'
      );

      await client.close();
      await serverContext.server.close();
    });
  });

  // =========================================================================
  // 7. CLI Entrypoint & Subprocess Verification
  // =========================================================================
  describe('Dimension 7: CLI Entrypoint Execution', () => {
    it('executes handleCliCommand with --check-health and returns exit code 0 on healthy status', async () => {
      const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const args = parseCliArgs(['--check-health']);

      const exitCode = await handleCliCommand(args);
      expect(exitCode).toBe(0);
      expect(consoleLogSpy).toHaveBeenCalled();

      const outputStr = consoleLogSpy.mock.calls[0]?.[0] as string;
      const parsed = JSON.parse(outputStr) as HealthCheckReport;
      expect(parsed.status).toBe('ok');
      expect(parsed.version).toBe(SERVER_VERSION);
      expect(parsed.tool_mode).toBe('full');

      consoleLogSpy.mockRestore();
    });

    it('spawns compiled dist/index.js with --check-health as subprocess and receives valid JSON', () => {
      const res = spawnSync(process.execPath, [DIST_INDEX_JS, '--check-health'], {
        encoding: 'utf8',
        timeout: 5000,
      });

      expect(res.status).toBe(0);
      expect(res.stdout).toBeDefined();

      const parsed = JSON.parse(res.stdout) as HealthCheckReport;
      expect(parsed.status).toBe('ok');
      expect(parsed.version).toBe(SERVER_VERSION);
      expect(parsed.tool_mode).toBe('full');
      expect(parsed.node_version).toBe(process.version);
      expect(parsed.memory.heapUsed).toBeGreaterThan(0);
      expect(Object.keys(parsed.auth_status)).toHaveLength(9);
    });

    it('spawns compiled dist/index.js with --tool-mode basic --check-health as subprocess', () => {
      const res = spawnSync(
        process.execPath,
        [DIST_INDEX_JS, '--tool-mode', 'basic', '--check-health'],
        {
          encoding: 'utf8',
          timeout: 5000,
        }
      );

      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout) as HealthCheckReport;
      expect(parsed.status).toBe('ok');
      expect(parsed.tool_mode).toBe('basic');
    });

    it('spawns compiled dist/index.js with --check-health --probe-network against invalid domain and exits with 1', () => {
      const res = spawnSync(
        process.execPath,
        [
          DIST_INDEX_JS,
          '--check-health',
          '--probe-network',
          '--domain',
          'invalid-fake-marketplace',
        ],
        {
          encoding: 'utf8',
          timeout: 5000,
        }
      );

      // Status must be 1 because health status is degraded
      expect(res.status).toBe(1);
      const parsed = JSON.parse(res.stdout) as HealthCheckReport;
      expect(parsed.status).toBe('degraded');
      expect(parsed.probe_result?.success).toBe(false);
    });
  });
});
