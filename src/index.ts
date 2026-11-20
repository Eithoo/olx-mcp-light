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
import { createOlxMcpServer, resolveToolMode, type OlxToolMode } from './server.js';
import { performHealthCheck, SERVER_VERSION } from './tools/health.tools.js';
import { logger } from './utils/logger.js';

export * from './config/domains.js';
export * from './types/domain.js';
export * from './types/api.js';
export * from './http/errors.js';
export * from './http/client.js';
export * from './auth/pkce.js';
export * from './auth/storage.js';
export * from './auth/manager.js';
export * from './adapters/base.js';
export * from './adapters/atlas-v1.js';
export * from './adapters/panamera.js';
export * from './features/favorites.js';
export * from './features/messaging.js';
export * from './tools/response.js';
export * from './tools/search.tools.js';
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
      if (next && !next.startsWith('-')) {
        args.toolMode = resolveToolMode(next);
        i++;
      }
    } else if (arg.startsWith('--tool-mode=')) {
      args.toolMode = resolveToolMode(arg.slice('--tool-mode='.length));
    } else if (arg === '--domain') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        args.domain = next;
        i++;
      }
    } else if (arg.startsWith('--domain=')) {
      args.domain = arg.slice('--domain='.length);
    } else if (arg.startsWith('-')) {
      if (!args.unknownOptions) {
        args.unknownOptions = [];
      }
      args.unknownOptions.push(arg);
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
    '  OLX_TOOL_MODE             Tool registration mode (\'full\' or \'basic\', default: full)',
    '  OLX_PROXY_URL             HTTP/HTTPS/SOCKS proxy URL (e.g. http://127.0.0.1:8080)',
    '  OLX_LOG_LEVEL             Logging verbosity (\'debug\', \'info\', \'warn\', \'error\', \'silent\')',
    '  OLX_AUTH_PATH             Custom filesystem path to OAuth token store (~/.olx/auth.json)',
    '  OLX_HTTP_TIMEOUT_MS       HTTP request timeout in milliseconds (default: 15000)',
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
 * Bootstraps the MCP server over standard input/output (`StdioServerTransport`).
 */
export async function startServer(args: CliArgs = parseCliArgs([])): Promise<void> {
  if (args.debug) {
    process.env.OLX_LOG_LEVEL = 'debug';
  }
  if (args.toolMode) {
    process.env.OLX_TOOL_MODE = args.toolMode;
  }

  const { server, toolMode } = createOlxMcpServer({ toolMode: args.toolMode });
  const transport = new StdioServerTransport();

  await server.connect(transport);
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

  if (args.unknownOptions && args.unknownOptions.length > 0) {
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
    const entryLower = entryFile.toLowerCase();
    return (
      currentFile === entryFile ||
      entryLower.endsWith('olx-mcp-light') ||
      entryLower.endsWith('olx-mcp-light.js') ||
      entryLower.endsWith('olx-mcp-light.cmd')
    );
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
