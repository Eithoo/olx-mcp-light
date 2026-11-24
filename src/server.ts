/**
 * @fileoverview Dependency injection container and MCP server factory for `olx-mcp-light`.
 *
 * Wires together `OlxHttpClient`, `AuthStorage`, `AuthManager`, `AdapterRegistry`,
 * `FavoritesService`, `MessagingService`, and registers all 15 MCP tools (or 2 core
 * tools when `OLX_TOOL_MODE=basic`) on an official `@modelcontextprotocol/sdk` `McpServer` instance.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AdapterRegistry } from './adapters/base.js';
import { AuthManager } from './auth/manager.js';
import { AuthStorage } from './auth/storage.js';
import { resolveToolMode, type OlxToolMode } from './config/tool-mode.js';
import { FavoritesService } from './features/favorites.js';
import { MessagingService } from './features/messaging.js';
import { OlxHttpClient, type OlxHttpClientConfig } from './http/client.js';
import { registerAuthTools } from './tools/auth.tools.js';
import { registerFavoritesTools } from './tools/favorites.tools.js';
import { registerHealthTools } from './tools/health.tools.js';
import { registerMessagingTools } from './tools/messaging.tools.js';
import { normalizeToolPrefix } from './tools/response.js';
import { registerSearchTools } from './tools/search.tools.js';
import { SERVER_VERSION } from './version.js';

export { resolveToolMode, type OlxToolMode } from './config/tool-mode.js';

/**
 * Configuration options for instantiating an `OlxMcpServerContext`.
 */
export interface OlxMcpServerOptions {
  /** Optional HTTP client overrides (timeouts, retries, proxy URL, or mock requester). */
  httpClientConfig?: OlxHttpClientConfig;
  /** Optional custom path to `auth.json` (used for test isolation or custom deployments). */
  authFilePath?: string;
  /** Optional tool surface mode (`'full'` or `'basic'`). Defaults to `process.env.OLX_TOOL_MODE` or `'full'`. */
  toolMode?: OlxToolMode;
  /** Optional pre-existing `McpServer` instance to register OLX tools onto instead of creating a new server. */
  server?: McpServer;
  /** Optional prefix prepended to every registered OLX tool name (e.g. `'olx_'`). */
  toolPrefix?: string;
}

/**
 * Complete dependency graph returned by `createOlxMcpServer`.
 */
export interface OlxMcpServerContext {
  readonly server: McpServer;
  readonly toolMode: OlxToolMode;
  readonly httpClient: OlxHttpClient;
  readonly authStorage: AuthStorage;
  readonly authManager: AuthManager;
  readonly adapterRegistry: AdapterRegistry;
  readonly favoritesService: FavoritesService;
  readonly messagingService: MessagingService;
}

/**
 * Constructs and configures a ready-to-connect `McpServer` instance, or composes OLX tools
 * onto an existing `options.server` instance with an optional `toolPrefix`.
 */
export function createOlxMcpServer(options: OlxMcpServerOptions = {}): OlxMcpServerContext {
  const toolMode = resolveToolMode(options.toolMode);
  const toolPrefix = normalizeToolPrefix(options.toolPrefix);
  const httpClient = new OlxHttpClient(options.httpClientConfig);
  const authStorage = new AuthStorage(options.authFilePath);
  const authManager = new AuthManager(httpClient, authStorage);
  const adapterRegistry = new AdapterRegistry(httpClient);
  const favoritesService = new FavoritesService(httpClient, authManager, adapterRegistry);
  const messagingService = new MessagingService(httpClient, authManager, adapterRegistry);

  const server =
    options.server ??
    new McpServer({
      name: 'olx-mcp-light',
      version: SERVER_VERSION,
    });

  if (toolMode === 'basic') {
    registerSearchTools(server, adapterRegistry, { mode: 'basic', toolPrefix });
  } else {
    registerAuthTools(server, authManager, { toolPrefix });
    registerSearchTools(server, adapterRegistry, { mode: 'full', toolPrefix });
    registerFavoritesTools(server, favoritesService, { toolPrefix });
    registerMessagingTools(server, messagingService, { toolPrefix });
    registerHealthTools(server, { httpClient, authStorage, toolMode }, { toolPrefix });
  }

  return {
    server,
    toolMode,
    httpClient,
    authStorage,
    authManager,
    adapterRegistry,
    favoritesService,
    messagingService,
  };
}
