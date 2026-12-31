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
import { SessionAlertNotifier } from '../auth/alerts.js';
import type { AuthManager } from '../auth/manager.js';
import { decodeJwtExpiryMs, decodeJwtIssuer, validateTokenValue } from '../auth/pkce.js';
import { ExecFileSessionRefreshProvider } from '../auth/refresh-providers.js';
import { AuthStorage, hashEnvToken, type AuthStoreData } from '../auth/storage.js';
import {
  DEFAULT_DOMAIN,
  getDomainConfig,
  resolveSingleDomain,
  SUPPORTED_DOMAINS,
  type AuthProviderType,
  type OlxDomain,
} from '../config/domains.js';
import { resolveToolMode, type OlxToolMode } from '../config/tool-mode.js';
import { OlxHttpClient, type RateLimitStatus, type WafStatus } from '../http/client.js';
import { formatSafeIsoDate } from '../utils/formatters.js';
import { maskProxyUrl, redactSensitiveText } from '../utils/redact.js';
import { SERVER_VERSION } from '../version.js';
import { executeToolHandler, normalizeToolPrefix, type RegisterToolsOptions } from './response.js';

export { maskProxyUrl, SERVER_VERSION };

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
    .describe(
      'Target OLX marketplace domain or country code/name for the network probe and preferred auto-refresh status (e.g. "olx.pl", "PL", "Romania", default: olx.pl)'
    ),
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
  readonly statusCode: number;
  readonly latencyMs: number;
  readonly domain: string;
  readonly error?: string;
}

/**
 * Per-domain authentication status summary.
 */
export interface DomainAuthHealth {
  readonly authenticated: boolean;
  readonly source: 'env' | 'stored' | 'none';
  readonly authProvider?: AuthProviderType;
  readonly expiresAt?: string;
  readonly hasRefreshToken: boolean;
}

/**
 * Non-secret auto-refresh and webhook alert telemetry summary.
 */
export interface HealthAutoRefreshSummary {
  readonly configuredMode: 'custom' | 'cmd' | 'disabled';
  readonly webhookConfigured: boolean;
  readonly webhookUrl: string | null;
  readonly keepAliveEnabled: boolean;
  readonly cooldownActive: boolean;
  readonly cooldownUntil?: string;
  readonly requiresManualIntervention: boolean;
  readonly lastError?: string;
}

/**
 * Structured diagnostics report returned by `check_health` and CLI `--check-health`.
 */
export interface HealthCheckReport {
  readonly status: 'ok' | 'degraded';
  readonly version: string;
  readonly uptime: number;
  readonly nodeVersion: string;
  readonly memory: HealthMemoryUsage;
  readonly toolMode: OlxToolMode;
  readonly proxyConfigured: boolean;
  readonly proxyUrl?: string | null;
  readonly authStatus: Record<string, DomainAuthHealth>;
  readonly wafStatus: Record<string, WafStatus>;
  readonly rateLimit: Record<string, RateLimitStatus>;
  readonly autoRefresh: HealthAutoRefreshSummary;
  readonly probeResult?: HealthProbeResult;
}

/**
 * Configuration options for executing `performHealthCheck`.
 */
export interface HealthCheckOptions {
  /** Whether to execute a 3-second live upstream reachability ping. Defaults to false. */
  readonly probeNetwork?: boolean;
  /** Target domain for the live reachability probe and preferred auto-refresh summary (e.g. 'olx.pl', 'PL', 'Romania'). */
  readonly domain?: string;
  /** Server tool mode profile. Defaults to resolved process.env.OLX_TOOL_MODE or 'full'. */
  readonly toolMode?: OlxToolMode;
  /** Optional HTTP client instance (used for custom proxies or mock requesters in tests). */
  readonly httpClient?: OlxHttpClient;
  /** Optional auth credential store instance (used for custom test paths). */
  readonly authStorage?: AuthStorage;
  /** Optional auth manager instance (for live keep-alive and notifier state). */
  readonly authManager?: AuthManager;
  /** Optional alert notifier override for health inspection. */
  readonly alertNotifier?: SessionAlertNotifier;
}

/**
 * Context dependencies injected when registering the `check_health` tool on `McpServer`.
 */
export interface HealthToolsContext {
  readonly httpClient: OlxHttpClient;
  readonly authStorage: AuthStorage;
  readonly toolMode: OlxToolMode;
  readonly authManager?: AuthManager;
}

/**
 * Executes a comprehensive system health check and returns a structured diagnostics report.
 */
export async function performHealthCheck(
  options: HealthCheckOptions = {}
): Promise<HealthCheckReport> {
  const toolMode = resolveToolMode(options.toolMode);
  const ownsHttpClient = !options.httpClient;
  const httpClient = options.httpClient ?? new OlxHttpClient({ baseRetryDelayMs: 0 });
  const authStorage = options.authStorage ?? new AuthStorage();

  let overallStatus: 'ok' | 'degraded' = 'ok';

  try {
    // 1. Process Memory Footprint (converted to MB rounded to 2 decimal places)
    const mem = process.memoryUsage();
    const memory: HealthMemoryUsage = {
      heapUsed: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
      heapTotal: Number((mem.heapTotal / (1024 * 1024)).toFixed(2)),
      rss: Number((mem.rss / (1024 * 1024)).toFixed(2)),
    };

    // 2. Proxy Configuration & Credential Masking
    const rawProxy = httpClient?.getProxyUrl() ?? process.env.OLX_PROXY_URL;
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
    const wafStatus: Record<string, WafStatus> = {};
    const rateLimit: Record<string, RateLimitStatus> = {};
    const now = Date.now();

    let envAuthDomain: OlxDomain = DEFAULT_DOMAIN;
    const rawEnvAuthDomain = process.env.OLX_AUTH_DOMAIN?.trim();
    if (rawEnvAuthDomain) {
      try {
        envAuthDomain = resolveSingleDomain(rawEnvAuthDomain);
      } catch {
        envAuthDomain = DEFAULT_DOMAIN;
      }
    }

    let envAccessToken: string | undefined;
    let envRefreshToken: string | undefined;
    try {
      const rawAccess = process.env.OLX_ACCESS_TOKEN?.trim();
      const rawRefresh = process.env.OLX_REFRESH_TOKEN?.trim();
      envAccessToken = rawAccess ? validateTokenValue(rawAccess, 'access_token') : undefined;
      envRefreshToken = rawRefresh ? validateTokenValue(rawRefresh, 'refresh_token') : undefined;
    } catch {
      envAccessToken = undefined;
      envRefreshToken = undefined;
    }

    for (const domain of SUPPORTED_DOMAINS) {
      wafStatus[domain] = httpClient.getWafStatus(domain);
      rateLimit[domain] = httpClient.getRateLimitStatus(domain);
      const config = getDomainConfig(domain);
      if (!config.supportsAuth) {
        authStatus[domain] = {
          authenticated: false,
          source: 'none',
          hasRefreshToken: false,
        };
        continue;
      }

      const envTarget = envRefreshToken ?? envAccessToken;
      const envTokenHash = envTarget ? hashEnvToken(envTarget) : undefined;
      const isEnvSuperseded = Boolean(
        envTokenHash &&
          (storeData.supersededEnvTokenHashes?.[domain] === envTokenHash ||
            options.authManager?.hasSupersededEnvHash(domain, envTokenHash))
      );

      if (domain === envAuthDomain && (envAccessToken || envRefreshToken) && !isEnvSuperseded) {
        const envRefreshHash = envRefreshToken ? hashEnvToken(envRefreshToken) : undefined;
        const storedToken = storeData.tokens[domain];
        const matchesPersistedEnv = Boolean(
          envRefreshHash && storedToken?.envSourceHash === envRefreshHash
        );
        const inMemoryEnv = options.authManager?.getInMemoryEnvTokenSet(
          domain,
          envAccessToken,
          envRefreshToken
        );
        const useInMemory = Boolean(
          inMemoryEnv &&
            (!matchesPersistedEnv ||
              !storedToken ||
              inMemoryEnv.obtainedAt > storedToken.obtainedAt)
        );
        const rotatedEnvToken = useInMemory
          ? inMemoryEnv
          : matchesPersistedEnv
            ? storedToken
            : undefined;

        if (rotatedEnvToken) {
          const hasAccessToken = Boolean(rotatedEnvToken.accessToken);
          const isExpired = !hasAccessToken || rotatedEnvToken.expiresAt <= now;
          const hasRefreshToken = Boolean(rotatedEnvToken.refreshToken || envRefreshToken);
          const envExpIso = hasAccessToken
            ? formatSafeIsoDate(rotatedEnvToken.expiresAt)
            : undefined;

          authStatus[domain] = {
            authenticated: (hasAccessToken && !isExpired) || hasRefreshToken,
            source: 'env',
            authProvider: rotatedEnvToken.authProvider ?? config.authProvider ?? 'cognito',
            ...(envExpIso ? { expiresAt: envExpIso } : {}),
            hasRefreshToken,
          };
          continue;
        }

        const envExpMs = envAccessToken ? decodeJwtExpiryMs(envAccessToken) : undefined;
        const accessValid = Boolean(envAccessToken) && (envExpMs === undefined || envExpMs > now);
        const envIssuer = envAccessToken ? decodeJwtIssuer(envAccessToken) : undefined;
        const envProvider: AuthProviderType =
          envIssuer && envIssuer.startsWith('https://cognito-idp.')
            ? 'cognito'
            : (config.authProvider ?? 'cognito');
        const envExpIso = formatSafeIsoDate(envExpMs);
        authStatus[domain] = {
          authenticated: accessValid || Boolean(envRefreshToken),
          source: 'env',
          authProvider: envProvider,
          ...(envExpIso ? { expiresAt: envExpIso } : {}),
          hasRefreshToken: Boolean(envRefreshToken),
        };
        continue;
      }

      const token = storeData.tokens[domain];
      const hasToken = Boolean(token?.accessToken);
      const isExpired = !token || token.expiresAt <= now;
      const hasRefreshToken = Boolean(token?.refreshToken);
      const authenticated = (hasToken && !isExpired) || hasRefreshToken;
      const storedExpIso = token && token.accessToken ? formatSafeIsoDate(token.expiresAt) : undefined;

      authStatus[domain] = {
        authenticated,
        source: token ? 'stored' : 'none',
        ...(token?.authProvider || config.authProvider
          ? { authProvider: token?.authProvider ?? config.authProvider }
          : {}),
        ...(storedExpIso ? { expiresAt: storedExpIso } : {}),
        hasRefreshToken,
      };
    }

    // 4. Optional Upstream Network Probe (safely bounded with 3s timeout)
    let probeResult: HealthProbeResult | undefined;

    if (options.probeNetwork) {
      const start = performance.now();
      let targetDomain: OlxDomain = DEFAULT_DOMAIN;
      let probeTimer: ReturnType<typeof setTimeout> | undefined;

      try {
        targetDomain = resolveSingleDomain(options.domain ?? DEFAULT_DOMAIN);
        const domainConfig = getDomainConfig(targetDomain);

        const probeUrl =
          domainConfig.adapterType === 'panamera'
            ? `${domainConfig.baseUrl}/api/relevance/v4/search?facet_limit=1&location=${domainConfig.defaultLocationId ?? '1000001'}`
            : `${domainConfig.baseUrl}/api/v1/offers/?limit=1`;

        const controller = new AbortController();
        const probePromise = httpClient.requestJson<unknown>({
          url: probeUrl,
          method: 'GET',
          domain: targetDomain,
          timeoutMs: PROBE_TIMEOUT_MS,
          maxRetries: 0,
          bypassWafCheck: true,
          signal: controller.signal,
        });
        probePromise.catch(() => undefined);

        const timeoutPromise = new Promise<never>((_, reject) => {
          probeTimer = setTimeout(() => {
            const timeoutErr = new Error(`Network probe timed out after ${PROBE_TIMEOUT_MS}ms`);
            controller.abort(timeoutErr);
            reject(timeoutErr);
          }, PROBE_TIMEOUT_MS);
          if (typeof probeTimer.unref === 'function') {
            probeTimer.unref();
          }
        });

        await Promise.race([probePromise, timeoutPromise]);
        const latencyMs = Math.round(performance.now() - start);

        probeResult = {
          success: true,
          statusCode: 200,
          latencyMs,
          domain: targetDomain,
        };
      } catch (error) {
        const latencyMs = Math.round(performance.now() - start);
        const statusCode =
          (error as { statusCode?: number })?.statusCode ??
          (error as { response?: { statusCode?: number } })?.response?.statusCode ??
          0;

        const rawErrMsg = error instanceof Error ? error.message : String(error);
        probeResult = {
          success: false,
          statusCode,
          latencyMs,
          domain: targetDomain,
          error: redactSensitiveText(rawErrMsg, rawProxy),
        };
        overallStatus = 'degraded';
      } finally {
        if (probeTimer !== undefined) {
          clearTimeout(probeTimer);
        }
        wafStatus[targetDomain] = httpClient.getWafStatus(targetDomain);
        rateLimit[targetDomain] = httpClient.getRateLimitStatus(targetDomain);
      }
    }

    if (Object.values(wafStatus).some((w) => w.blocked)) {
      overallStatus = 'degraded';
    }

    let targetHealthDomain: OlxDomain = DEFAULT_DOMAIN;
    try {
      targetHealthDomain = resolveSingleDomain(options.domain ?? DEFAULT_DOMAIN);
    } catch {
      targetHealthDomain = DEFAULT_DOMAIN;
    }

    const provider = httpClient.getSessionRefreshProvider();
    const configuredMode: HealthAutoRefreshSummary['configuredMode'] =
      provider instanceof ExecFileSessionRefreshProvider
        ? 'cmd'
        : provider
          ? 'custom'
          : process.env.OLX_AUTH_REFRESH_CMD?.trim()
            ? 'cmd'
            : 'disabled';

    const alertNotifier =
      options.alertNotifier ?? options.authManager?.getAlertNotifier() ?? new SessionAlertNotifier();
    const rawKeepAlive = process.env.OLX_KEEPALIVE_INTERVAL_MS?.trim();
    const keepAliveEnvActive = Boolean(
      rawKeepAlive && /^\d+$/.test(rawKeepAlive) && Number.parseInt(rawKeepAlive, 10) > 0
    );
    const keepAliveEnabled = options.authManager
      ? options.authManager.isKeepAliveEnabled()
      : keepAliveEnvActive;

    const targetState = storeData.autoRefresh?.[targetHealthDomain];
    const allAutoRefreshStates = SUPPORTED_DOMAINS.map((d) => ({
      domain: d,
      state: storeData.autoRefresh?.[d],
    })).filter((entry): entry is { domain: OlxDomain; state: NonNullable<typeof entry.state> } =>
      Boolean(entry.state)
    );

    const requiresManualIntervention = allAutoRefreshStates.some((entry) =>
      Boolean(entry.state.requiresManualIntervention)
    );
    const activeCooldownEntries = allAutoRefreshStates.filter((entry) =>
      Boolean(entry.state.cooldownUntil && entry.state.cooldownUntil > now)
    );
    const cooldownActive = activeCooldownEntries.length > 0;

    const preferredCooldownUntil =
      targetState?.cooldownUntil && targetState.cooldownUntil > now
        ? targetState.cooldownUntil
        : activeCooldownEntries[0]?.state.cooldownUntil ?? targetState?.cooldownUntil;
    const cooldownUntilIso = formatSafeIsoDate(preferredCooldownUntil);

    const flaggedOrActiveErrorEntry = allAutoRefreshStates.find(
      (entry) =>
        Boolean(entry.state.lastError) &&
        (Boolean(entry.state.requiresManualIntervention) ||
          Boolean(entry.state.cooldownUntil && entry.state.cooldownUntil > now))
    );
    const anyErrorEntry = allAutoRefreshStates.find((entry) => Boolean(entry.state.lastError));
    const preferredLastError =
      targetState?.lastError ??
      flaggedOrActiveErrorEntry?.state.lastError ??
      anyErrorEntry?.state.lastError;

    const autoRefresh: HealthAutoRefreshSummary = {
      configuredMode,
      webhookConfigured: alertNotifier.isEnabled(),
      webhookUrl: alertNotifier.getMaskedWebhookUrl() ?? null,
      keepAliveEnabled,
      cooldownActive,
      ...(cooldownUntilIso ? { cooldownUntil: cooldownUntilIso } : {}),
      requiresManualIntervention,
      ...(preferredLastError
        ? { lastError: redactSensitiveText(preferredLastError, rawProxy) }
        : {}),
    };

    const uptimeSeconds = Number(process.uptime().toFixed(2));

    return {
      status: overallStatus,
      version: SERVER_VERSION,
      uptime: uptimeSeconds,
      nodeVersion: process.version,
      memory,
      toolMode,
      proxyConfigured,
      ...(proxyConfigured ? { proxyUrl: maskedProxy } : {}),
      authStatus,
      wafStatus,
      rateLimit,
      autoRefresh,
      ...(probeResult !== undefined ? { probeResult } : {}),
    };
  } finally {
    if (ownsHttpClient) {
      httpClient.destroy();
    }
  }
}

/**
 * Registers the `check_health` MCP tool on the provided server instance.
 */
export function registerHealthTools(
  server: McpServer,
  context: HealthToolsContext,
  options: RegisterToolsOptions = {}
): void {
  const prefix = normalizeToolPrefix(options.toolPrefix);

  server.registerTool(
    `${prefix}check_health`,
    {
      title: 'Check Health',
      description:
        '[No login required] Inspects the operational health of olx-mcp-light, reporting server version, memory usage, uptime, proxy status, auth session availability, WAF cooldown state, per-host rate-limit pacing state across domains, and an optional live network reachability probe.',
      inputSchema: checkHealthToolParameters,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ probe_network, domain }) =>
      executeToolHandler(() =>
        performHealthCheck({
          probeNetwork: probe_network,
          domain,
          toolMode: context.toolMode,
          httpClient: context.httpClient,
          authStorage: context.authStorage,
          authManager: context.authManager,
        })
      )
  );
}
