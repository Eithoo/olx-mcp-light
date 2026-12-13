/**
 * @fileoverview Dependency injection container and MCP server factory for `olx-mcp-light`.
 *
 * Wires together `OlxHttpClient`, `AuthStorage`, `AuthManager`, `AdapterRegistry`,
 * `FavoritesService`, `MessagingService`, and registers all 15 MCP tools (or 2 core
 * tools when `OLX_TOOL_MODE=basic`) on an official `@modelcontextprotocol/sdk` `McpServer` instance.
 */

import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AdapterRegistry } from './adapters/base.js';
import { AuthManager } from './auth/manager.js';
import { AuthStorage } from './auth/storage.js';
import { resolveToolMode, type OlxToolMode } from './config/tool-mode.js';
import { FavoritesService } from './features/favorites.js';
import { MessagingService } from './features/messaging.js';
import { OlxHttpClient, type OlxHttpClientConfig } from './http/client.js';
import { OlxError } from './http/errors.js';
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
 * Builds MCP server instructions clearly separating public zero-auth tools
 * from authenticated account and session-setup tools.
 */
export function buildServerInstructions(toolMode: OlxToolMode, toolPrefix = ''): string {
  const prefix = normalizeToolPrefix(toolPrefix);

  if (toolMode === 'basic') {
    return [
      'OLX MCP server (`basic` mode, 2 tools).',
      'No login required: ALL 2 exposed tools work publicly without authentication by default — call them directly:',
      `- ${prefix}search_listings_basic`,
      `- ${prefix}get_listing_details`,
    ].join('\n');
  }

  return [
    'OLX MCP server (`full` mode, 15 tools).',
    '',
    '1. Public / No login required (default — call directly without `login_*`):',
    `- ${prefix}search_listings_basic, ${prefix}search_listings, ${prefix}get_listing_details, ${prefix}get_seller_listings`,
    `- ${prefix}check_health, ${prefix}get_auth_status`,
    '',
    `2. Account / Requires login (OAuth session via \`${prefix}login_start\` / \`${prefix}login_complete\` or \`~/.olx/auth.json\` — Atlas v1 markets only):`,
    `- ${prefix}list_favorites, ${prefix}add_favorite, ${prefix}remove_favorite`,
    `- ${prefix}list_messages, ${prefix}read_thread, ${prefix}send_message`,
    '',
    '3. Session setup (optional — only needed for account/login-required tools):',
    `- ${prefix}login_start, ${prefix}login_complete, ${prefix}logout`,
  ].join('\n');
}

/**
 * Constructs and configures a ready-to-connect `McpServer` instance, or composes OLX tools
 * onto an existing `options.server` instance with an optional `toolPrefix`.
 *
 * When composing onto a shared host `McpServer`, `toolPrefix` namespaces tool names only:
 * pass `toolMode: 'basic'` for public search-only mounts or provide distinct `authFilePath`
 * stores per trust group. Compose onto `options.server` before calling `server.connect()`.
 * Registration onto an external `options.server` is atomic — if any tool registration fails
 * (e.g. name collision), all tools added during that call are removed and the HTTP client is
 * destroyed before rethrowing.
 */
export function createOlxMcpServer(options: OlxMcpServerOptions = {}): OlxMcpServerContext {
  const toolMode = resolveToolMode(options.toolMode);
  const toolPrefix = normalizeToolPrefix(options.toolPrefix);
  if (options.server?.isConnected()) {
    throw new OlxError(
      'Cannot compose OLX tools onto an McpServer that is already connected to a transport. Register OLX tools before calling server.connect().',
      'INVALID_PARAMETERS'
    );
  }
  const httpClient = new OlxHttpClient(options.httpClientConfig);
  const authStorage = new AuthStorage(options.authFilePath);
  const authManager = new AuthManager(httpClient, authStorage);
  const adapterRegistry = new AdapterRegistry(httpClient);
  const favoritesService = new FavoritesService(httpClient, authManager, adapterRegistry);
  const messagingService = new MessagingService(httpClient, authManager, adapterRegistry);

  const server =
    options.server ??
    new McpServer(
      {
        name: 'olx-mcp-light',
        version: SERVER_VERSION,
      },
      {
        instructions: buildServerInstructions(toolMode, toolPrefix),
      }
    );

  const registeredHandles: RegisteredTool[] = [];
  const registrationTarget = options.server
    ? new Proxy(server, {
        get(target, prop, receiver) {
          if (prop === 'registerTool') {
            return ((...args: unknown[]) => {
              const handle = (target.registerTool as (...a: unknown[]) => RegisteredTool)(...args);
              registeredHandles.push(handle);
              return handle;
            }) as McpServer['registerTool'];
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      })
    : server;

  try {
    if (toolMode === 'basic') {
      registerSearchTools(registrationTarget, adapterRegistry, { mode: 'basic', toolPrefix });
    } else {
      registerAuthTools(registrationTarget, authManager, { toolPrefix });
      registerSearchTools(registrationTarget, adapterRegistry, { mode: 'full', toolPrefix });
      registerFavoritesTools(registrationTarget, favoritesService, { toolPrefix });
      registerMessagingTools(registrationTarget, messagingService, { toolPrefix });
      registerHealthTools(registrationTarget, { httpClient, authStorage, toolMode }, { toolPrefix });
    }
  } catch (error) {
    for (let i = registeredHandles.length - 1; i >= 0; i--) {
      registeredHandles[i]!.remove();
    }
    httpClient.destroy();
    throw error;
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
