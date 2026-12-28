/**
 * @fileoverview Unit test suite for Feature 22: MCP `check_health` diagnostic tool.
 *
 * Verifies system diagnostics, memory reporting, proxy credential masking,
 * per-domain OAuth status overview, live network reachability probing with 3s timeout,
 * and WAF/403/429 degraded status transitions.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthManager } from '../../src/auth/manager.js';
import { AuthStorage, hashEnvToken } from '../../src/auth/storage.js';
import { SUPPORTED_DOMAINS } from '../../src/config/domains.js';
import { OlxHttpClient, type HttpRequester } from '../../src/http/client.js';
import {
  CheckHealthInputSchema,
  maskProxyUrl,
  performHealthCheck,
  PROBE_TIMEOUT_MS,
  registerHealthTools,
  SERVER_VERSION,
} from '../../src/tools/health.tools.js';

describe('Feature 22: check_health Diagnostic Tool', () => {
  let tempAuthPath: string;
  let authStorage: AuthStorage;
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
  let httpClient: OlxHttpClient;

  beforeEach(() => {
    tempAuthPath = path.join(
      os.tmpdir(),
      `health-test-auth-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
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
    httpClient.destroy();
    try {
      await fs.unlink(tempAuthPath);
    } catch {
      // Ignore
    }
    delete process.env.OLX_PROXY_URL;
    delete process.env.OLX_ALERT_WEBHOOK_URL;
    delete process.env.OLX_AUTH_REFRESH_CMD;
    delete process.env.OLX_KEEPALIVE_INTERVAL_MS;
    delete process.env.OLX_REFRESH_TOKEN;
    delete process.env.OLX_ACCESS_TOKEN;
    delete process.env.OLX_AUTH_DOMAIN;
  });

  describe('Zod Parameter Schema', () => {
    it('applies default values when empty arguments object is passed', () => {
      const parsed = CheckHealthInputSchema.parse({});
      expect(parsed.probe_network).toBe(false);
      expect(parsed.domain).toBe('olx.pl');
    });

    it('accepts valid explicit arguments', () => {
      const parsed = CheckHealthInputSchema.parse({
        probe_network: true,
        domain: 'olx.ro',
      });
      expect(parsed.probe_network).toBe(true);
      expect(parsed.domain).toBe('olx.ro');
    });

    it('rejects invalid probe_network type', () => {
      expect(() =>
        CheckHealthInputSchema.parse({ probe_network: 'true' as unknown as boolean })
      ).toThrow();
    });
  });

  describe('Proxy URL Masking helper', () => {
    it('masks password in standard http URL', () => {
      const masked = maskProxyUrl('http://admin:secret123@proxy.example.com:8080');
      expect(masked).toBe('http://admin:***@proxy.example.com:8080/');
      expect(masked).not.toContain('secret123');
    });

    it('masks password in socks5 URL', () => {
      const masked = maskProxyUrl('socks5://proxyuser:superpass@127.0.0.1:1080');
      expect(masked).toBe('socks5://proxyuser:***@127.0.0.1:1080');
      expect(masked).not.toContain('superpass');
    });

    it('leaves URL without credentials unmasked', () => {
      const masked = maskProxyUrl('http://proxy.corp.net:3128');
      expect(masked).toBe('http://proxy.corp.net:3128/');
    });

    it('handles non-standard raw proxy strings with regex fallback', () => {
      const masked = maskProxyUrl('custom://foo:secret_password@local');
      expect(masked).not.toContain('secret_password');
      expect(masked).toContain('***');
    });
  });

  describe('performHealthCheck (without network probe)', () => {
    it('returns healthy status and complete system metadata in camelCase', async () => {
      const report = await performHealthCheck({
        probeNetwork: false,
        httpClient,
        authStorage,
        toolMode: 'full',
      });

      expect(report.status).toBe('ok');
      expect(report.version).toBe(SERVER_VERSION);
      expect(typeof report.uptime).toBe('number');
      expect(report.uptime).toBeGreaterThanOrEqual(0);
      expect(report.nodeVersion).toBe(process.version);

      expect(report.memory.heapUsed).toBeGreaterThan(0);
      expect(report.memory.heapTotal).toBeGreaterThan(0);
      expect(report.memory.rss).toBeGreaterThan(0);

      expect(report.toolMode).toBe('full');
      expect(report.proxyConfigured).toBe(false);
      expect(report.probeResult).toBeUndefined();
    });

    it('reports toolMode: basic when specified', async () => {
      const report = await performHealthCheck({
        toolMode: 'basic',
        httpClient,
        authStorage,
      });
      expect(report.toolMode).toBe('basic');
    });

    it('detects proxy configuration and safely masks credentials', async () => {
      process.env.OLX_PROXY_URL = 'http://olxuser:mypassword123@proxy.acme.com:8080';
      const clientWithProxy = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
      });

      const report = await performHealthCheck({
        httpClient: clientWithProxy,
        authStorage,
      });

      expect(report.proxyConfigured).toBe(true);
      expect(report.proxyUrl).toBeDefined();
      expect(report.proxyUrl).toContain('olxuser:***@proxy.acme.com:8080');
      expect(report.proxyUrl).not.toContain('mypassword123');
      expect(clientWithProxy.getProxyUrl()).toBe(
        'http://olxuser:mypassword123@proxy.acme.com:8080'
      );
    });

    it('destroys internally created OlxHttpClient when options.httpClient is omitted, and preserves injected httpClient', async () => {
      const destroySpy = vi.spyOn(OlxHttpClient.prototype, 'destroy');
      try {
        await performHealthCheck({ authStorage });
        expect(destroySpy).toHaveBeenCalledTimes(1);

        destroySpy.mockClear();
        await performHealthCheck({ httpClient, authStorage });
        expect(destroySpy).not.toHaveBeenCalled();
      } finally {
        destroySpy.mockRestore();
      }
    });

    it('clears the probe timeout timer in finally when probeNetwork resolves early', async () => {
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [] }),
      });

      try {
        const report = await performHealthCheck({
          probeNetwork: true,
          domain: 'olx.pl',
          httpClient,
          authStorage,
        });
        expect(report.status).toBe('ok');
        expect(clearTimeoutSpy).toHaveBeenCalled();
      } finally {
        clearTimeoutSpy.mockRestore();
      }
    });
  });

  describe('Per-Domain Auth Status Overview', () => {
    it('reports authenticated: false for all domains when storage is empty', async () => {
      const report = await performHealthCheck({ httpClient, authStorage });

      for (const domain of SUPPORTED_DOMAINS) {
        expect(report.authStatus[domain]).toBeDefined();
        expect(report.authStatus[domain]?.authenticated).toBe(false);
        expect(report.authStatus[domain]?.hasRefreshToken).toBe(false);
      }
    });

    it('reports authenticated: true and expiresAt when valid token is stored', async () => {
      const futureExpiry = Date.now() + 3600_000;
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'valid-test-access-token',
        refreshToken: 'valid-test-refresh-token',
        tokenType: 'Bearer',
        expiresAt: futureExpiry,
        obtainedAt: Date.now(),
      });

      const report = await performHealthCheck({ httpClient, authStorage });

      expect(report.authStatus['olx.pl']?.authenticated).toBe(true);
      expect(report.authStatus['olx.pl']?.hasRefreshToken).toBe(true);
      expect(report.authStatus['olx.pl']?.expiresAt).toBe(
        new Date(futureExpiry).toISOString()
      );
      expect(report.authStatus['olx.ro']?.authenticated).toBe(false);
    });

    it('reports authenticated: true when access token is empty or expired and refresh token exists', async () => {
      const pastExpiry = Date.now() - 60_000;
      await authStorage.saveTokens({
        domain: 'olx.ro',
        accessToken: 'expired-access-token',
        refreshToken: 'valid-refresh-token',
        tokenType: 'Bearer',
        expiresAt: pastExpiry,
        obtainedAt: Date.now() - 3600_000,
      });
      await authStorage.saveTokens({
        domain: 'olx.ua',
        accessToken: '',
        refreshToken: 'valid-ua-refresh',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3600_000,
        obtainedAt: Date.now(),
      });

      const report = await performHealthCheck({ httpClient, authStorage });
      expect(report.authStatus['olx.ro']?.authenticated).toBe(true);
      expect(report.authStatus['olx.ro']?.hasRefreshToken).toBe(true);
      expect(report.authStatus['olx.ua']?.authenticated).toBe(true);
      expect(report.authStatus['olx.ua']?.source).toBe('stored');
      expect(report.authStatus['olx.ua']?.hasRefreshToken).toBe(true);
    });

    it('respects supersededEnvTokenHashes and envSourceHash when reporting authStatus source', async () => {
      const now = Date.now();
      const envToken = 'static-env-refresh-token';
      process.env.OLX_AUTH_DOMAIN = 'olx.pl';
      process.env.OLX_REFRESH_TOKEN = envToken;

      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'rotated-access',
        refreshToken: 'rotated-refresh',
        tokenType: 'Bearer',
        expiresAt: now + 3600_000,
        obtainedAt: now,
        envSourceHash: hashEnvToken(envToken),
      });

      const activeEnvReport = await performHealthCheck({ httpClient, authStorage });
      expect(activeEnvReport.authStatus['olx.pl']?.authenticated).toBe(true);
      expect(activeEnvReport.authStatus['olx.pl']?.source).toBe('env');
      expect(activeEnvReport.authStatus['olx.pl']?.hasRefreshToken).toBe(true);

      // Superseding the static env token switches source to 'stored'
      await authStorage.saveTokens(
        {
          domain: 'olx.pl',
          accessToken: 'manual-access',
          refreshToken: 'manual-refresh',
          tokenType: 'Bearer',
          expiresAt: now + 3600_000,
          obtainedAt: now + 1000,
        },
        { supersededEnvTokenHash: hashEnvToken(envToken) }
      );

      const supersededReport = await performHealthCheck({ httpClient, authStorage });
      expect(supersededReport.authStatus['olx.pl']?.authenticated).toBe(true);
      expect(supersededReport.authStatus['olx.pl']?.source).toBe('stored');

      // Also verify in-memory supersededEnvHashes on AuthManager is honored
      const memAuthPath = path.join(os.tmpdir(), `health-mem-sup-${Date.now()}.json`);
      const memStorage = new AuthStorage(memAuthPath);
      const memManager = new AuthManager(httpClient, memStorage);
      try {
        await memManager.completeLogin(
          { accessToken: 'direct-access-tok', refreshToken: 'direct-refresh-tok' },
          'olx.pl'
        );
        // Remove persisted supersededEnvTokenHashes to isolate in-memory AuthManager tracking
        const loaded = await memStorage.load();
        delete loaded.supersededEnvTokenHashes;
        await memStorage.save(loaded);

        const memSupersededReport = await performHealthCheck({
          httpClient,
          authStorage: memStorage,
          authManager: memManager,
        });
        expect(memSupersededReport.authStatus['olx.pl']?.source).toBe('stored');
      } finally {
        await fs.unlink(memAuthPath).catch(() => undefined);
      }
    });

    it('reports authenticated: false when access token is expired and no refresh token exists', async () => {
      const pastExpiry = Date.now() - 60_000;
      await authStorage.saveTokens({
        domain: 'olx.pt',
        accessToken: 'expired-token-no-refresh',
        tokenType: 'Bearer',
        expiresAt: pastExpiry,
        obtainedAt: Date.now() - 3600_000,
      });

      const report = await performHealthCheck({ httpClient, authStorage });
      expect(report.authStatus['olx.pt']?.authenticated).toBe(false);
      expect(report.authStatus['olx.pt']?.hasRefreshToken).toBe(false);
    });
  });

  describe('Live Upstream Network Probe (probeNetwork: true)', () => {
    it('returns status: ok and probeResult on 200 OK', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [], metadata: { total_elements: 0 } }),
      });

      const report = await performHealthCheck({
        probeNetwork: true,
        domain: 'olx.pl',
        httpClient,
        authStorage,
      });

      expect(report.status).toBe('ok');
      expect(report.probeResult).toBeDefined();
      expect(report.probeResult?.success).toBe(true);
      expect(report.probeResult?.statusCode).toBe(200);
      expect(report.probeResult?.domain).toBe('olx.pl');
      expect(typeof report.probeResult?.latencyMs).toBe('number');
      expect(report.probeResult?.latencyMs).toBeGreaterThanOrEqual(0);
    });

    it('detects HTTP 200 HTML challenge pages as html_on_json_endpoint during probe_network without clearing wafState', async () => {
      // Trigger an active WAF cooldown on olx.pl before probing
      mockRequester.mockResolvedValueOnce({
        statusCode: 403,
        headers: { 'content-type': 'text/html' },
        body: '<html><title>Cloudflare</title></html>',
      });
      await expect(
        httpClient.requestJson({
          url: 'https://www.olx.pl/api/v1/offers/',
          method: 'GET',
          domain: 'olx.pl',
        })
      ).rejects.toThrow();
      expect(httpClient.getWafStatus('olx.pl').blocked).toBe(true);

      // Probe returns HTTP 200 HTML challenge on the JSON endpoint
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: '<!DOCTYPE html><html><head><title>Just a moment...</title></head></html>',
      });

      const report = await performHealthCheck({
        probeNetwork: true,
        domain: 'olx.pl',
        httpClient,
        authStorage,
      });

      expect(report.status).toBe('degraded');
      expect(report.probeResult?.success).toBe(false);
      expect(report.probeResult?.error).toContain('HTML');
      expect(report.wafStatus['olx.pl']?.blocked).toBe(true);
      expect(httpClient.getWafStatus('olx.pl').blocked).toBe(true);
    });

    it('aggregates requiresManualIntervention and cooldownActive across all supported domains', async () => {
      const futureCooldownRo = Date.now() + 600_000;
      await authStorage.saveAutoRefreshState('olx.ro', {
        cooldownUntil: futureCooldownRo,
        lastAttemptAt: Date.now() - 1000,
        lastError: 'invalid_grant on olx.ro',
        requiresManualIntervention: true,
      });

      // Checking health for olx.pl still surfaces olx.ro intervention & cooldown
      const reportForPl = await performHealthCheck({
        domain: 'olx.pl',
        httpClient,
        authStorage,
      });
      expect(reportForPl.autoRefresh.requiresManualIntervention).toBe(true);
      expect(reportForPl.autoRefresh.cooldownActive).toBe(true);
      expect(reportForPl.autoRefresh.cooldownUntil).toBe(
        new Date(futureCooldownRo).toISOString()
      );
      expect(reportForPl.autoRefresh.lastError).toBe('invalid_grant on olx.ro');

      // When target domain olx.pl also has its own active cooldown and error, target domain fields are preferred
      const futureCooldownPl = Date.now() + 300_000;
      await authStorage.saveAutoRefreshState('olx.pl', {
        cooldownUntil: futureCooldownPl,
        lastAttemptAt: Date.now() - 500,
        lastError: 'pl-specific error',
        requiresManualIntervention: false,
      });
      const reportWithBoth = await performHealthCheck({
        domain: 'olx.pl',
        httpClient,
        authStorage,
      });
      expect(reportWithBoth.autoRefresh.requiresManualIntervention).toBe(true);
      expect(reportWithBoth.autoRefresh.cooldownActive).toBe(true);
      expect(reportWithBoth.autoRefresh.cooldownUntil).toBe(
        new Date(futureCooldownPl).toISOString()
      );
      expect(reportWithBoth.autoRefresh.lastError).toBe('pl-specific error');
    });

    it('marks status: degraded on upstream 403 Forbidden (WAF block)', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 403,
        headers: { 'content-type': 'text/html' },
        body: '<html><head><title>Cloudflare 403 Forbidden</title></head></html>',
      });

      const report = await performHealthCheck({
        probeNetwork: true,
        domain: 'olx.pl',
        httpClient,
        authStorage,
      });

      expect(report.status).toBe('degraded');
      expect(report.probeResult?.success).toBe(false);
      expect(report.probeResult?.statusCode).toBe(403);
    });

    it('marks status: degraded on upstream 429 Too Many Requests (rate limit)', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 429,
        headers: { 'retry-after': '60' },
        body: 'Rate limit exceeded',
      });

      const report = await performHealthCheck({
        probeNetwork: true,
        domain: 'olx.pl',
        httpClient,
        authStorage,
      });

      expect(report.status).toBe('degraded');
      expect(report.probeResult?.success).toBe(false);
      expect(report.probeResult?.statusCode).toBe(429);
    });

    it('marks status: degraded on upstream network error', async () => {
      mockRequester.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:443'));

      const report = await performHealthCheck({
        probeNetwork: true,
        domain: 'olx.pl',
        httpClient,
        authStorage,
      });

      expect(report.status).toBe('degraded');
      expect(report.probeResult?.success).toBe(false);
      expect(report.probeResult?.error).toContain('ECONNREFUSED');
    });

    it('handles Panamera domain probes cleanly (/api/relevance/v4/search)', async () => {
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
      expect(report.probeResult?.domain).toBe('olx.in');
      expect(mockRequester).toHaveBeenCalledWith(
        expect.objectContaining({
          url: expect.stringContaining('/api/relevance/v4/search'),
        })
      );
    });

    it('resolves country name aliases before probing (e.g. Poland -> olx.pl)', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [] }),
      });

      const report = await performHealthCheck({
        probeNetwork: true,
        domain: 'Poland',
        httpClient,
        authStorage,
      });

      expect(report.probeResult?.domain).toBe('olx.pl');
    });

    it('handles invalid domain gracefully and marks status: degraded', async () => {
      const report = await performHealthCheck({
        probeNetwork: true,
        domain: 'invalid-marketplace-xyz',
        httpClient,
        authStorage,
      });

      expect(report.status).toBe('degraded');
      expect(report.probeResult?.success).toBe(false);
      expect(report.probeResult?.error).toContain('Unsupported OLX domain');
    });

    it('omits all legacy snake_case duplicate keys from serialized output', async () => {
      process.env.OLX_PROXY_URL = 'http://user:secret@proxy.example.com:8080';
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'tok-pl',
        refreshToken: 'ref-pl',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3600_000,
        obtainedAt: Date.now(),
      });
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [] }),
      });

      const report = await performHealthCheck({
        probeNetwork: true,
        domain: 'olx.pl',
        httpClient: new OlxHttpClient({ requester: mockRequester, baseRetryDelayMs: 0, maxRetries: 0 }),
        authStorage,
      });

      const serialized = JSON.stringify(report);
      for (const legacyKey of [
        '"node_version"',
        '"tool_mode"',
        '"proxy_configured"',
        '"proxy_url"',
        '"auth_status"',
        '"probe_result"',
        '"has_refresh_token"',
        '"expires_at"',
        '"status_code"',
        '"latency_ms"',
      ]) {
        expect(serialized).not.toContain(legacyKey);
      }
      expect(report.proxyConfigured).toBe(true);
      expect(report.proxyUrl).toContain('***');
      expect(report.probeResult?.statusCode).toBe(200);
      expect(report.authStatus['olx.pl']?.hasRefreshToken).toBe(true);
      expect(report.autoRefresh).toEqual({
        configuredMode: 'disabled',
        webhookConfigured: false,
        webhookUrl: null,
        keepAliveEnabled: false,
        cooldownActive: false,
        requiresManualIntervention: false,
      });
    });

    it('reports autoRefresh webhookUrl without query strings and active cooldown state', async () => {
      process.env.OLX_ALERT_WEBHOOK_URL = 'https://alerts.homelab.local/hook?secret=top-secret-token';
      process.env.OLX_AUTH_REFRESH_CMD = '/usr/local/bin/olx-refresh.sh';
      process.env.OLX_KEEPALIVE_INTERVAL_MS = '900000';
      const futureCooldown = Date.now() + 600_000;
      await authStorage.saveAutoRefreshState('olx.pl', {
        cooldownUntil: futureCooldown,
        lastAttemptAt: Date.now() - 1000,
        lastError: 'Bearer secret-jwt-12345678 failed',
        requiresManualIntervention: true,
      });

      const report = await performHealthCheck({
        domain: 'olx.pl',
        httpClient,
        authStorage,
      });

      expect(report.autoRefresh.configuredMode).toBe('cmd');
      expect(report.autoRefresh.webhookConfigured).toBe(true);
      expect(report.autoRefresh.webhookUrl).toBe('https://alerts.homelab.local/***');
      expect(report.autoRefresh.webhookUrl).not.toContain('/hook');
      expect(report.autoRefresh.webhookUrl).not.toContain('top-secret-token');
      expect(report.autoRefresh.keepAliveEnabled).toBe(true);
      expect(report.autoRefresh.cooldownActive).toBe(true);
      expect(report.autoRefresh.cooldownUntil).toBe(new Date(futureCooldown).toISOString());
      expect(report.autoRefresh.requiresManualIntervention).toBe(true);
      expect(report.autoRefresh.lastError).not.toContain('secret-jwt-12345678');
      expect(report.autoRefresh.lastError).toContain('Bearer ***');
    });

    it('aborts AbortSignal on probeNetwork timeout so queued and in-flight requests cancel cleanly', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      const loadSpy = vi.spyOn(authStorage, 'load').mockResolvedValue({
        version: 1,
        tokens: {},
        pendingPkce: {},
      });
      const createdClients: OlxHttpClient[] = [];
      try {
        // Part A: Queued request in pacing sleep is cancelled before requester() is ever invoked
        const queuedRequester = vi.fn<HttpRequester>().mockResolvedValue({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        });
        const queuedHttp = new OlxHttpClient({
          requester: queuedRequester,
          baseRetryDelayMs: 0,
          maxRetries: 0,
          minRequestIntervalMs: 60_000,
        });
        createdClients.push(queuedHttp);

        // Seed pacing timestamp so next request waits ~60s in runWithPacing
        await queuedHttp.requestText({ url: 'https://www.olx.pl/api/v1/offers/', domain: 'olx.pl' });
        expect(queuedRequester).toHaveBeenCalledTimes(1);

        const queuedProbePromise = performHealthCheck({
          probeNetwork: true,
          domain: 'olx.pl',
          httpClient: queuedHttp,
          authStorage,
        });

        // Flush microtasks so authStorage.load() resolves and probeTimer + pacing sleep are registered
        await new Promise((resolve) => setImmediate(resolve));
        expect(queuedHttp.getRateLimitStatus('olx.pl').queuedRequests).toBe(1);

        await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
        const queuedReport = await queuedProbePromise;
        expect(queuedReport.status).toBe('degraded');
        expect(queuedReport.probeResult?.success).toBe(false);
        expect(queuedReport.probeResult?.error).toMatch(/timed out/i);
        expect(queuedRequester).toHaveBeenCalledTimes(1);
        expect(queuedHttp.getRateLimitStatus('olx.pl').queuedRequests).toBe(0);

        // Part B: In-flight request receives AbortSignal and observes signal.aborted === true on timeout
        let observedSignal: AbortSignal | undefined;
        let resolveInFlightStarted!: () => void;
        const inFlightStarted = new Promise<void>((resolve) => {
          resolveInFlightStarted = resolve;
        });
        const inFlightRequester = vi.fn<HttpRequester>().mockImplementation(
          (opts) =>
            new Promise(() => {
              observedSignal = opts.signal as AbortSignal | undefined;
              resolveInFlightStarted();
            })
        );
        const inFlightHttp = new OlxHttpClient({
          requester: inFlightRequester,
          baseRetryDelayMs: 0,
          maxRetries: 0,
          minRequestIntervalMs: 0,
        });
        createdClients.push(inFlightHttp);

        const inFlightPromise = performHealthCheck({
          probeNetwork: true,
          domain: 'olx.pl',
          httpClient: inFlightHttp,
          authStorage,
        });

        await inFlightStarted;
        expect(observedSignal).toBeDefined();
        expect(observedSignal?.aborted).toBe(false);

        await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
        const inFlightReport = await inFlightPromise;
        expect(inFlightReport.status).toBe('degraded');
        expect(observedSignal?.aborted).toBe(true);
      } finally {
        loadSpy.mockRestore();
        for (const client of createdClients) {
          client.destroy();
        }
        vi.useRealTimers();
      }
    });
  });

  describe('registerHealthTools MCP registration', () => {
    it('registers check_health on McpServer with description and inputSchema', () => {
      const server = new McpServer({ name: 'test-health-server', version: '1.0.0' });
      registerHealthTools(server, {
        httpClient,
        authStorage,
        toolMode: 'full',
      });

      // Verify tool registered on server
      expect((server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools['check_health']).toBeDefined();
    });
  });
});
