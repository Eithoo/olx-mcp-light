/**
 * @fileoverview Dependency injection container and MCP server factory for `olx-mcp-light`.
 *
 * Wires together `OlxHttpClient`, `AuthStorage`, `AuthManager`, `AdapterRegistry`,
 * `FavoritesService`, `MessagingService`, and registers all 14 MCP tools (or 2 core
 * tools when `OLX_TOOL_MODE=basic`) on an official `@modelcontextprotocol/sdk` `McpServer` instance.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AdapterRegistry } from './adapters/base.js';
import { AuthManager } from './auth/manager.js';
import { AuthStorage } from './auth/storage.js';
import { FavoritesService } from './features/favorites.js';
import { MessagingService } from './features/messaging.js';
import { OlxHttpClient, type OlxHttpClientConfig } from './http/client.js';
import { registerAuthTools } from './tools/auth.tools.js';
import { registerFavoritesTools } from './tools/favorites.tools.js';
import { registerHealthTools } from './tools/health.tools.js';
import { registerMessagingTools } from './tools/messaging.tools.js';
import { registerSearchTools } from './tools/search.tools.js';

/**
 * Tool registration profile:
 * - `'full'`: Registers all 15 tools (Auth, Search Basic + Advanced, Watchlist, Messaging, Diagnostics)
 * - `'basic'`: Registers only `search_listings_basic` and `get_listing_details` (~600 tokens base schema overhead)
 */
export type OlxToolMode = 'full' | 'basic';

/**
 * Resolves the active `OlxToolMode` from an explicit value or `process.env.OLX_TOOL_MODE`.
 * Accepts `'basic'` or `'lite'` (case-insensitive) for basic mode; defaults to `'full'`.
 */
export function resolveToolMode(rawMode?: string): OlxToolMode {
  const effective = (rawMode ?? process.env.OLX_TOOL_MODE ?? 'full').trim().toLowerCase();
  if (effective === 'basic' || effective === 'lite') {
    return 'basic';
  }
  return 'full';
}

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
 * Constructs and configures a ready-to-connect `McpServer` instance.
 */
export function createOlxMcpServer(options: OlxMcpServerOptions = {}): OlxMcpServerContext {
  const toolMode = resolveToolMode(options.toolMode);
  const httpClient = new OlxHttpClient(options.httpClientConfig);
  const authStorage = new AuthStorage(options.authFilePath);
  const authManager = new AuthManager(httpClient, authStorage);
  const adapterRegistry = new AdapterRegistry(httpClient);
  const favoritesService = new FavoritesService(httpClient, authManager, adapterRegistry);
  const messagingService = new MessagingService(httpClient, authManager, adapterRegistry);

  const server = new McpServer({
    name: 'olx-mcp-light',
    version: '1.0.0',
  });

  if (toolMode === 'basic') {
    registerSearchTools(server, adapterRegistry, { mode: 'basic' });
  } else {
    registerAuthTools(server, authManager);
    registerSearchTools(server, adapterRegistry, { mode: 'full' });
    registerFavoritesTools(server, favoritesService);
    registerMessagingTools(server, messagingService);
    registerHealthTools(server, { httpClient, authStorage, toolMode });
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
