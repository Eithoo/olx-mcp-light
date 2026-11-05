/**
 * @fileoverview MCP diagnostic and system health tool (`check_health`) for `olx-mcp-light`.
 *
 * Provides comprehensive operational visibility for AI agents and human operators:
 * - Server version and Node.js runtime information
 * - Process uptime and memory footprint (heapUsed, heapTotal, rss in MB)
 * - Operating tool mode (`'full'` or `'basic'`)
 * - Proxy status with credentials safely redacted
 * - Per-domain OAuth authentication token state across all supported OLX markets
 * - Optional lightweight upstream network probe (3-second timeout) detecting WAF blocks,
 *   rate limits, or network timeouts.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AuthStorage, type AuthStoreData } from '../auth/storage.js';
import {
  DEFAULT_DOMAIN,
  getDomainConfig,
  resolveSingleDomain,
  SUPPORTED_DOMAINS,
  type OlxDomain,
} from '../config/domains.js';
import { OlxHttpClient } from '../http/client.js';
import { resolveToolMode, type OlxToolMode } from '../server.js';
import { executeToolHandler } from './response.js';

/**
 * Server version constant matching package.json.
 */
export const SERVER_VERSION = '1.0.0';

/**
 * Maximum duration in milliseconds allowed for an upstream reachability probe.
 */
export const PROBE_TIMEOUT_MS = 3_000;

/**
 * Zod schema definitions for `check_health` tool parameters.
 */
export const checkHealthToolParameters = {
  probe_network: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Whether to perform a lightweight upstream ping (3s timeout) to verify connectivity'
    ),
  domain: z
    .string()
    .optional()
    .default(DEFAULT_DOMAIN)
    .describe('Target domain for network probe'),
};

/**
 * Zod object schema for `check_health` parameters.
 */
export const CheckHealthInputSchema = z.object(checkHealthToolParameters);

/**
 * Inferred TypeScript type for `check_health` tool arguments.
 */
export type CheckHealthInput = z.infer<typeof CheckHealthInputSchema>;

/**
 * Process memory breakdown reported in megabytes (MB).
 */
export interface HealthMemoryUsage {
  readonly heapUsed: number;
  readonly heapTotal: number;
  readonly rss: number;
}

/**
 * Result of executing an optional live upstream HTTP reachability probe.
 */
export interface HealthProbeResult {
  readonly success: boolean;
  readonly status_code: number;
  readonly statusCode: number;
  readonly latency_ms: number;
  readonly latencyMs: number;
  readonly domain: string;
  readonly error?: string;
}

/**
 * Per-domain authentication status summary.
 */
export interface DomainAuthHealth {
  readonly authenticated: boolean;
  readonly expires_at?: string;
  readonly expiresAt?: string;
  readonly has_refresh_token: boolean;
  readonly hasRefreshToken: boolean;
}

/**
 * Structured diagnostics report returned by `check_health` and CLI `--check-health`.
 */
export interface HealthCheckReport {
  readonly status: 'ok' | 'degraded';
  readonly version: string;
  readonly uptime: number;
  readonly node_version: string;
  readonly nodeVersion: string;
  readonly memory: HealthMemoryUsage;
  readonly tool_mode: OlxToolMode;
  readonly toolMode: OlxToolMode;
  readonly proxy_configured: boolean;
  readonly proxy_url?: string | null;
  readonly proxyUrl?: string | null;
  readonly auth_status: Record<string, DomainAuthHealth>;
  readonly authStatus: Record<string, DomainAuthHealth>;
  readonly probe_result?: HealthProbeResult;
  readonly probeResult?: HealthProbeResult;
}

/**
 * Configuration options for executing `performHealthCheck`.
 */
export interface HealthCheckOptions {
  /** Whether to execute a 3-second live upstream reachability ping. Defaults to false. */
  readonly probeNetwork?: boolean;
  /** Target domain for the live reachability probe (e.g. 'olx.pl', 'PL', 'Romania'). */
  readonly domain?: string;
  /** Server tool mode profile. Defaults to resolved process.env.OLX_TOOL_MODE or 'full'. */
  readonly toolMode?: OlxToolMode;
  /** Optional HTTP client instance (used for custom proxies or mock requesters in tests). */
  readonly httpClient?: OlxHttpClient;
  /** Optional auth credential store instance (used for custom test paths). */
  readonly authStorage?: AuthStorage;
}

/**
 * Context dependencies injected when registering the `check_health` tool on `McpServer`.
 */
export interface HealthToolsContext {
  readonly httpClient: OlxHttpClient;
  readonly authStorage: AuthStorage;
  readonly toolMode: OlxToolMode;
}

/**
 * Safely sanitizes a proxy URL by replacing any plaintext password with `***`.
 *
 * @example
 * maskProxyUrl('http://admin:secret123@proxy:8080') // 'http://admin:***@proxy:8080/'
 */
export function maskProxyUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) {
      parsed.password = '***';
    }
    return parsed.toString();
  } catch {
    return rawUrl.replace(/(:\/\/[^:]+):([^@]+)@/, '$1:***@');
  }
}

/**
 * Executes a comprehensive system health check and returns a structured diagnostics report.
 */
export async function performHealthCheck(
  options: HealthCheckOptions = {}
): Promise<HealthCheckReport> {
  const toolMode = resolveToolMode(options.toolMode);
  const httpClient = options.httpClient ?? new OlxHttpClient({ baseRetryDelayMs: 0 });
  const authStorage = options.authStorage ?? new AuthStorage();

  let overallStatus: 'ok' | 'degraded' = 'ok';

  // 1. Process Memory Footprint (converted to MB rounded to 2 decimal places)
  const mem = process.memoryUsage();
  const memory: HealthMemoryUsage = {
    heapUsed: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
    heapTotal: Number((mem.heapTotal / (1024 * 1024)).toFixed(2)),
    rss: Number((mem.rss / (1024 * 1024)).toFixed(2)),
  };

  // 2. Proxy Configuration & Credential Masking
  const rawProxy =
    (httpClient as unknown as { proxyUrl?: string })?.proxyUrl ??
    process.env.OLX_PROXY_URL;
  const proxyConfigured = Boolean(rawProxy && rawProxy.trim().length > 0);
  const maskedProxy = proxyConfigured ? maskProxyUrl(rawProxy!.trim()) : null;

  // 3. Multi-Market Authentication Token Availability Overview
  let storeData: AuthStoreData;
  try {
    storeData = await authStorage.load();
  } catch {
    storeData = { version: 1, tokens: {}, pendingPkce: {} };
  }

  const authStatus: Record<string, DomainAuthHealth> = {};
  const now = Date.now();

  for (const domain of SUPPORTED_DOMAINS) {
    const config = getDomainConfig(domain);
    if (!config.supportsAuth) {
      authStatus[domain] = {
        authenticated: false,
        has_refresh_token: false,
        hasRefreshToken: false,
      };
      continue;
    }

    const token = storeData.tokens[domain];
    const hasToken = Boolean(token?.accessToken);
    const isExpired = !token || token.expiresAt <= now;
    const hasRefreshToken = Boolean(token?.refreshToken);
    const authenticated = hasToken && (!isExpired || hasRefreshToken);

    authStatus[domain] = {
      authenticated,
      ...(token
        ? {
            expires_at: new Date(token.expiresAt).toISOString(),
            expiresAt: new Date(token.expiresAt).toISOString(),
          }
        : {}),
      has_refresh_token: hasRefreshToken,
      hasRefreshToken,
    };
  }

  // 4. Optional Upstream Network Probe (safely bounded with 3s timeout)
  let probeResult: HealthProbeResult | undefined;

  if (options.probeNetwork) {
    const start = performance.now();
    let targetDomain: OlxDomain = DEFAULT_DOMAIN;

    try {
      targetDomain = resolveSingleDomain(options.domain ?? DEFAULT_DOMAIN);
      const domainConfig = getDomainConfig(targetDomain);

      const probeUrl =
        domainConfig.adapterType === 'panamera'
          ? `${domainConfig.baseUrl}/api/relevance/v4/search?facet_limit=1&location=${domainConfig.defaultLocationId ?? '1000001'}`
          : `${domainConfig.baseUrl}/api/v1/offers/?limit=1`;

      const probePromise = httpClient.requestText({
        url: probeUrl,
        method: 'GET',
        domain: targetDomain,
        timeoutMs: PROBE_TIMEOUT_MS,
        maxRetries: 0,
      });

      const timeoutPromise = new Promise<never>((_, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Network probe timed out after ${PROBE_TIMEOUT_MS}ms`));
        }, PROBE_TIMEOUT_MS);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
      });

      const response = await Promise.race([probePromise, timeoutPromise]);
      const latencyMs = Math.round(performance.now() - start);
      const isSuccess = response.statusCode >= 200 && response.statusCode < 400;

      probeResult = {
        success: isSuccess,
        status_code: response.statusCode,
        statusCode: response.statusCode,
        latency_ms: latencyMs,
        latencyMs,
        domain: targetDomain,
      };

      if (!isSuccess) {
        overallStatus = 'degraded';
      }
    } catch (error) {
      const latencyMs = Math.round(performance.now() - start);
      const statusCode =
        (error as { statusCode?: number })?.statusCode ??
        (error as { response?: { statusCode?: number } })?.response?.statusCode ??
        0;

      probeResult = {
        success: false,
        status_code: statusCode,
        statusCode,
        latency_ms: latencyMs,
        latencyMs,
        domain: targetDomain,
        error: error instanceof Error ? error.message : String(error),
      };
      overallStatus = 'degraded';
    }
  }

  const uptimeSeconds = Number(process.uptime().toFixed(2));

  return {
    status: overallStatus,
    version: SERVER_VERSION,
    uptime: uptimeSeconds,
    node_version: process.version,
    nodeVersion: process.version,
    memory,
    tool_mode: toolMode,
    toolMode,
    proxy_configured: proxyConfigured,
    ...(proxyConfigured ? { proxy_url: maskedProxy, proxyUrl: maskedProxy } : {}),
    auth_status: authStatus,
    authStatus,
    ...(probeResult !== undefined ? { probe_result: probeResult, probeResult } : {}),
  };
}

/**
 * Registers the `check_health` MCP tool on the provided server instance.
 */
export function registerHealthTools(server: McpServer, context: HealthToolsContext): void {
  server.tool(
    'check_health',
    'Inspects the operational health of olx-mcp-light, reporting server version, memory usage, uptime, proxy status, auth session availability across domains, and an optional live network reachability probe.',
    checkHealthToolParameters,
    async ({ probe_network, domain }) =>
      executeToolHandler(() =>
        performHealthCheck({
          probeNetwork: probe_network,
          domain,
          toolMode: context.toolMode,
          httpClient: context.httpClient,
          authStorage: context.authStorage,
        })
      )
  );
}
