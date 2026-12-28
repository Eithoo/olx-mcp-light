/**
 * @fileoverview Public library barrel export and CLI stdio entrypoint for `olx-mcp-light`.
 *
 * When invoked directly via Node.js (`node dist/index.js` or `npx olx-mcp-light`),
 * processes CLI flags (`--help`, `--version`, `--check-health`, `--tool-mode`, `--debug`)
 * or starts the Model Context Protocol server over `StdioServerTransport`.
 * When imported as an ES module, exports all adapters, clients, services, tools, and types.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  resolveSingleDomain,
  SUPPORTED_DOMAINS,
  type OlxDomain,
} from './config/domains.js';
import type { OlxToolMode } from './config/tool-mode.js';
import { createOlxMcpServer } from './server.js';
import { performHealthCheck } from './tools/health.tools.js';
import { logger } from './utils/logger.js';
import { SERVER_VERSION } from './version.js';

export * from './config/domains.js';
export * from './config/tool-mode.js';
export * from './version.js';
export * from './types/domain.js';
export * from './types/api.js';
export * from './http/errors.js';
export * from './http/client.js';
export * from './auth/pkce.js';
export * from './auth/storage.js';
export * from './auth/alerts.js';
export * from './auth/refresh-providers.js';
export * from './auth/manager.js';
export * from './adapters/base.js';
export * from './adapters/atlas-v1.js';
export * from './adapters/panamera.js';
export * from './features/favorites.js';
export * from './features/messaging.js';
export * from './tools/response.js';
export * from './tools/auth.tools.js';
export * from './tools/search.tools.js';
export * from './tools/favorites.tools.js';
export * from './tools/messaging.tools.js';
export * from './tools/health.tools.js';
export * from './utils/currency.js';
export * from './utils/formatters.js';
export * from './utils/lru-cache.js';
export * from './utils/logger.js';
export * from './server.js';

/**
 * Parsed command-line flags and options.
 */
export interface CliArgs {
  /** Print comprehensive CLI help and exit 0. */
  help: boolean;
  /** Print server version and exit 0. */
  version: boolean;
  /** Execute system diagnostics, output JSON to stdout, and exit 0 (or 1 if degraded). */
  checkHealth: boolean;
  /** Override tool registration mode profile ('full' or 'basic'). */
  toolMode?: OlxToolMode;
  /** Enable verbose debug logging to stderr. */
  debug: boolean;
  /** Target marketplace domain used with `--check-health`. */
  domain?: string;
  /** Whether to execute a live reachability probe with `--check-health`. */
  probeNetwork?: boolean;
  /** Unrecognized or unsupported flags starting with '-' encountered during argument parsing. */
  unknownOptions?: string[];
  /** Validation errors encountered while parsing option values (e.g. missing or invalid `--tool-mode` / `--domain`). */
  validationErrors?: string[];
}

function addValidationError(args: CliArgs, message: string): void {
  if (!args.validationErrors) {
    args.validationErrors = [];
  }
  args.validationErrors.push(message);
}

function parseStrictToolMode(rawValue: string): OlxToolMode | null {
  const normalized = rawValue.trim().toLowerCase();
  if (normalized === 'full') {
    return 'full';
  }
  if (normalized === 'basic' || normalized === 'lite') {
    return 'basic';
  }
  return null;
}

function parseStrictDomain(rawValue: string): OlxDomain | null {
  if (rawValue.trim() === '') {
    return null;
  }
  try {
    return resolveSingleDomain(rawValue);
  } catch {
    return null;
  }
}

/**
 * Parses raw command-line arguments into structured `CliArgs`.
 *
 * @param argv - Argument tokens (typically `process.argv.slice(2)`).
 */
export function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    help: false,
    version: false,
    checkHealth: false,
    debug: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--version' || arg === '-v') {
      args.version = true;
    } else if (arg === '--check-health') {
      args.checkHealth = true;
    } else if (arg === '--debug') {
      args.debug = true;
    } else if (arg === '--probe-network') {
      args.probeNetwork = true;
    } else if (arg === '--tool-mode') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        addValidationError(
          args,
          "Missing value for '--tool-mode'. Expected one of: full, basic, lite."
        );
      } else {
        i++;
        const parsedMode = parseStrictToolMode(next);
        if (!parsedMode) {
          addValidationError(
            args,
            `Invalid value '${next}' for '--tool-mode'. Expected one of: full, basic, lite.`
          );
        } else {
          args.toolMode = parsedMode;
        }
      }
    } else if (arg.startsWith('--tool-mode=')) {
      const rawValue = arg.slice('--tool-mode='.length);
      if (!rawValue.trim()) {
        addValidationError(
          args,
          "Missing value for '--tool-mode'. Expected one of: full, basic, lite."
        );
      } else {
        const parsedMode = parseStrictToolMode(rawValue);
        if (!parsedMode) {
          addValidationError(
            args,
            `Invalid value '${rawValue}' for '--tool-mode'. Expected one of: full, basic, lite.`
          );
        } else {
          args.toolMode = parsedMode;
        }
      }
    } else if (arg === '--domain') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        addValidationError(
          args,
          `Missing value for '--domain'. Supported domains: ${SUPPORTED_DOMAINS.join(', ')}.`
        );
      } else {
        i++;
        const parsedDomain = parseStrictDomain(next);
        if (!parsedDomain) {
          addValidationError(
            args,
            `Invalid value '${next}' for '--domain'. Supported domains: ${SUPPORTED_DOMAINS.join(', ')}.`
          );
        } else {
          args.domain = parsedDomain;
        }
      }
    } else if (arg.startsWith('--domain=')) {
      const rawValue = arg.slice('--domain='.length);
      if (!rawValue.trim()) {
        addValidationError(
          args,
          `Missing value for '--domain'. Supported domains: ${SUPPORTED_DOMAINS.join(', ')}.`
        );
      } else {
        const parsedDomain = parseStrictDomain(rawValue);
        if (!parsedDomain) {
          addValidationError(
            args,
            `Invalid value '${rawValue}' for '--domain'. Supported domains: ${SUPPORTED_DOMAINS.join(', ')}.`
          );
        } else {
          args.domain = parsedDomain;
        }
      }
    } else if (arg.startsWith('-')) {
      if (!args.unknownOptions) {
        args.unknownOptions = [];
      }
      args.unknownOptions.push(arg);
    } else {
      addValidationError(args, `Unexpected positional argument '${arg}'.`);
    }
  }

  return args;
}

/**
 * Generates formatted, user-friendly help text covering synopsis, options, environment variables, and tools.
 */
export function formatHelpText(): string {
  return [
    `olx-mcp-light v${SERVER_VERSION}`,
    'Ultra-lightweight, zero-browser Model Context Protocol (MCP) server for OLX marketplaces',
    '',
    'USAGE:',
    '  olx-mcp-light [options]',
    '  npx olx-mcp-light [options]',
    '',
    'OPTIONS:',
    '  -h, --help                Show this help message and exit',
    '  -v, --version             Show server version and exit',
    '  --check-health            Run operational diagnostics and output JSON to stdout',
    '  --tool-mode <basic|full>  Configure tool registration profile (default: full)',
    '  --debug                   Enable verbose debug logging to stderr',
    '  --domain <domain>         Target marketplace domain for health probe (default: olx.pl)',
    '  --probe-network           Enable live upstream reachability ping with --check-health',
    '',
    'ENVIRONMENT VARIABLES:',
    '  OLX_TOOL_MODE                 Tool registration mode (\'full\' or \'basic\', default: full)',
    '  OLX_REFRESH_TOKEN             Pre-authenticated OAuth refresh_token for zero-file headless daemons',
    '  OLX_ACCESS_TOKEN              Optional pre-authenticated OAuth access_token for headless bootstrap',
    '  OLX_AUTH_DOMAIN               Target domain for env-bootstrapped tokens (default: olx.pl)',
    '  OLX_AUTH_PATH                 Custom filesystem path to OAuth token store (~/.olx/auth.json)',
    '  OLX_AUTH_REFRESH_CMD          Optional local refresh command/JSON argv for unattended re-auth',
    '  OLX_AUTH_REFRESH_TIMEOUT_MS   Refresh command timeout in ms (default: 30000)',
    '  OLX_AUTH_REFRESH_COOLDOWN_MS  Cooldown after failed refresh in ms (default: 1800000)',
    '  OLX_ALERT_WEBHOOK_URL         Optional HTTPS (or loopback HTTP) webhook URL for session alerts',
    '  OLX_EXPIRY_ALERT_HOURS        Hours before non-refreshable expiry to emit alert (default: 48)',
    '  OLX_KEEPALIVE_INTERVAL_MS     Optional proactive refresh timer interval in ms (min: 900000)',
    '  OLX_PROXY_URL                 HTTP/HTTPS/SOCKS proxy URL (e.g. http://127.0.0.1:8080)',
    '  OLX_LOG_LEVEL                 Logging verbosity (\'debug\', \'info\', \'warn\', \'error\', \'silent\')',
    '  OLX_HTTP_TIMEOUT_MS           HTTP request timeout in ms (1000-120000, default: 15000)',
    '  OLX_MIN_REQUEST_INTERVAL_MS   Min per-host delay between requests in ms (default: 0, >0 serializes)',
    '  OLX_MAX_REQUESTS_PER_MINUTE   Max requests per host per rolling 60s window (default: 60, 0 disables)',
    '  OLX_WAF_COOLDOWN_MS           Max WAF circuit-breaker cooldown cap in ms (default: 300000)',
    '  OLX_EXCHANGE_RATES_JSON       Optional JSON map of currency rates per 1 PLN',
    '',
    'AVAILABLE MCP TOOLS:',
    '  Full mode (15 tools):',
    '    Authentication: login_start, login_complete, get_auth_status, logout',
    '    Search:         search_listings_basic, search_listings, get_listing_details, get_seller_listings',
    '    Favorites:      list_favorites, add_favorite, remove_favorite',
    '    Messaging:      list_messages, read_thread, send_message',
    '    Diagnostics:    check_health',
    '',
    '  Basic mode (2 tools):',
    '    search_listings_basic, get_listing_details',
  ].join('\n');
}

/**
 * Dispatches standalone CLI commands (`--help`, `--version`, `--check-health`).
 *
 * @returns Exit code (0 or 1) if a standalone command was handled, or `null` if the MCP server should start.
 */
export async function handleCliCommand(args: CliArgs): Promise<number | null> {
  if (args.unknownOptions && args.unknownOptions.length > 0) {
    const unknownArg = args.unknownOptions[0]!;
    process.stderr.write(
      `Error: Unknown option '${unknownArg}'\nSee --help for a list of available options.\n`
    );
    return 1;
  }

  if (args.validationErrors && args.validationErrors.length > 0) {
    const validationErr = args.validationErrors[0]!;
    process.stderr.write(
      `Error: ${validationErr}\nSee --help for a list of available options.\n`
    );
    return 1;
  }

  if (args.help) {
    console.log(formatHelpText());
    return 0;
  }

  if (args.version) {
    console.log(SERVER_VERSION);
    return 0;
  }

  if (args.checkHealth) {
    const report = await performHealthCheck({
      probeNetwork: args.probeNetwork,
      domain: args.domain,
      toolMode: args.toolMode,
    });
    console.log(JSON.stringify(report, null, 2));
    return report.status === 'ok' ? 0 : 1;
  }

  return null;
}

/**
 * Bootstraps the MCP server over standard input/output (`StdioServerTransport`)
 * and wires re-entrant graceful shutdown on `SIGINT`, `SIGTERM`, and transport close.
 */
export async function startServer(args: CliArgs = parseCliArgs([])): Promise<void> {
  if (args.debug) {
    process.env.OLX_LOG_LEVEL = 'debug';
  }
  if (args.toolMode) {
    process.env.OLX_TOOL_MODE = args.toolMode;
  }

  const { server, toolMode, destroy } = createOlxMcpServer({ toolMode: args.toolMode });
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const onSigint = (): void => {
    void shutdown('SIGINT', true);
  };
  const onSigterm = (): void => {
    void shutdown('SIGTERM', true);
  };

  const shutdown = async (reason: string, exitProcess: boolean): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);

    logger.info(`Shutting down olx-mcp-light (${reason})`);
    try {
      await server.close();
    } catch (error) {
      logger.warn('Error closing MCP server during shutdown', error);
    }
    destroy();

    if (exitProcess) {
      process.exit(0);
    }
  };

  // Attach to protocol-level onclose so Protocol.connect() never replaces it and closing the transport runs cleanup.
  server.server.onclose = () => {
    void shutdown('transport_close', false);
  };

  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  try {
    await server.connect(transport);
  } catch (error) {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    destroy();
    throw error;
  }

  logger.info(`olx-mcp-light server started on stdio transport (mode: ${toolMode})`);
}

/**
 * Backwards-compatible alias for startServer.
 */
export const main = startServer;

/**
 * Main entrypoint executing CLI dispatch or bootstrapping the stdio transport.
 */
export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number | void> {
  const args = parseCliArgs(argv);

  if (
    (args.unknownOptions && args.unknownOptions.length > 0) ||
    (args.validationErrors && args.validationErrors.length > 0)
  ) {
    const exitCode = await handleCliCommand(args);
    return exitCode ?? 1;
  }

  if (args.debug) {
    process.env.OLX_LOG_LEVEL = 'debug';
  }
  if (args.toolMode) {
    process.env.OLX_TOOL_MODE = args.toolMode;
  }

  const exitCode = await handleCliCommand(args);
  if (exitCode !== null) {
    return exitCode;
  }

  await startServer(args);
}

const DIRECT_EXECUTION_BASENAMES = new Set([
  'olx-mcp-light',
  'olx-mcp-light.js',
  'olx-mcp-light.cmd',
  'olx-mcp-light.ps1',
]);

function normalizeExecutionPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync(resolved);
  } catch {
    // Keep resolved path when target cannot be stat'ed
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

/**
 * Determines whether the current module is being executed directly as the process entrypoint
 * rather than imported as a library (e.g. by Vitest or deal-scanner scripts).
 */
export function isDirectExecution(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  try {
    const currentFile = normalizeExecutionPath(fileURLToPath(import.meta.url));
    const entryFile = normalizeExecutionPath(entryArg);
    const entryBasename = path.basename(entryFile).toLowerCase();
    return currentFile === entryFile || DIRECT_EXECUTION_BASENAMES.has(entryBasename);
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  runCli()
    .then((exitCode) => {
      if (typeof exitCode === 'number') {
        process.exit(exitCode);
      }
    })
    .catch((error: unknown) => {
      logger.error('Fatal error starting olx-mcp-light', error);
      process.exit(1);
    });
}
