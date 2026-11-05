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
import { AuthStorage } from '../../src/auth/storage.js';
import { SUPPORTED_DOMAINS } from '../../src/config/domains.js';
import { OlxHttpClient, type HttpRequester } from '../../src/http/client.js';
import {
  CheckHealthInputSchema,
  maskProxyUrl,
  performHealthCheck,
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
    try {
      await fs.unlink(tempAuthPath);
    } catch {
      // Ignore
    }
    delete process.env.OLX_PROXY_URL;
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
    it('returns healthy status and complete system metadata', async () => {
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
      expect(report.node_version).toBe(process.version);
      expect(report.nodeVersion).toBe(process.version);

      expect(report.memory.heapUsed).toBeGreaterThan(0);
      expect(report.memory.heapTotal).toBeGreaterThan(0);
      expect(report.memory.rss).toBeGreaterThan(0);

      expect(report.tool_mode).toBe('full');
      expect(report.toolMode).toBe('full');
      expect(report.proxy_configured).toBe(false);
      expect(report.probe_result).toBeUndefined();
    });

    it('reports tool_mode: basic when specified', async () => {
      const report = await performHealthCheck({
        toolMode: 'basic',
        httpClient,
        authStorage,
      });
      expect(report.tool_mode).toBe('basic');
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

      expect(report.proxy_configured).toBe(true);
      expect(report.proxy_url).toBeDefined();
      expect(report.proxy_url).toContain('olxuser:***@proxy.acme.com:8080');
      expect(report.proxy_url).not.toContain('mypassword123');
    });
  });

  describe('Per-Domain Auth Status Overview', () => {
    it('reports authenticated: false for all domains when storage is empty', async () => {
      const report = await performHealthCheck({ httpClient, authStorage });

      for (const domain of SUPPORTED_DOMAINS) {
        expect(report.auth_status[domain]).toBeDefined();
        expect(report.auth_status[domain]?.authenticated).toBe(false);
        expect(report.auth_status[domain]?.has_refresh_token).toBe(false);
      }
    });

    it('reports authenticated: true and expires_at when valid token is stored', async () => {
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

      expect(report.auth_status['olx.pl']?.authenticated).toBe(true);
      expect(report.auth_status['olx.pl']?.has_refresh_token).toBe(true);
      expect(report.auth_status['olx.pl']?.hasRefreshToken).toBe(true);
      expect(report.auth_status['olx.pl']?.expires_at).toBe(
        new Date(futureExpiry).toISOString()
      );
      expect(report.auth_status['olx.ro']?.authenticated).toBe(false);
    });

    it('reports authenticated: true when access token is expired but refresh token exists', async () => {
      const pastExpiry = Date.now() - 60_000;
      await authStorage.saveTokens({
        domain: 'olx.ro',
        accessToken: 'expired-access-token',
        refreshToken: 'valid-refresh-token',
        tokenType: 'Bearer',
        expiresAt: pastExpiry,
        obtainedAt: Date.now() - 3600_000,
      });

      const report = await performHealthCheck({ httpClient, authStorage });
      expect(report.auth_status['olx.ro']?.authenticated).toBe(true);
      expect(report.auth_status['olx.ro']?.has_refresh_token).toBe(true);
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
      expect(report.auth_status['olx.pt']?.authenticated).toBe(false);
      expect(report.auth_status['olx.pt']?.has_refresh_token).toBe(false);
    });
  });

  describe('Live Upstream Network Probe (probeNetwork: true)', () => {
    it('returns status: ok and probe_result on 200 OK', async () => {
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
      expect(report.probe_result).toBeDefined();
      expect(report.probe_result?.success).toBe(true);
      expect(report.probe_result?.status_code).toBe(200);
      expect(report.probe_result?.statusCode).toBe(200);
      expect(report.probe_result?.domain).toBe('olx.pl');
      expect(typeof report.probe_result?.latency_ms).toBe('number');
      expect(report.probe_result?.latency_ms).toBeGreaterThanOrEqual(0);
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
      expect(report.probe_result?.success).toBe(false);
      expect(report.probe_result?.status_code).toBe(403);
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
      expect(report.probe_result?.success).toBe(false);
      expect(report.probe_result?.status_code).toBe(429);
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
      expect(report.probe_result?.success).toBe(false);
      expect(report.probe_result?.error).toContain('ECONNREFUSED');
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
      expect(report.probe_result?.domain).toBe('olx.in');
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

      expect(report.probe_result?.domain).toBe('olx.pl');
    });

    it('handles invalid domain gracefully and marks status: degraded', async () => {
      const report = await performHealthCheck({
        probeNetwork: true,
        domain: 'invalid-marketplace-xyz',
        httpClient,
        authStorage,
      });

      expect(report.status).toBe('degraded');
      expect(report.probe_result?.success).toBe(false);
      expect(report.probe_result?.error).toContain('Unsupported OLX domain');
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
