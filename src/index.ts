/**
 * @fileoverview Public library barrel export and CLI stdio entrypoint for `olx-mcp-light`.
 *
 * When invoked directly via Node.js (`node dist/index.js` or `npx olx-mcp-light`),
 * starts the Model Context Protocol server over `StdioServerTransport`.
 * When imported as an ES module, exports all adapters, clients, services, and types.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createOlxMcpServer } from './server.js';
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
export * from './utils/currency.js';
export * from './utils/formatters.js';
export * from './utils/lru-cache.js';
export * from './utils/logger.js';
export * from './server.js';

/**
 * Determines whether the current module is being executed directly as the process entrypoint
 * rather than imported as a library (e.g. by Vitest or deal-scanner scripts).
 */
function isDirectExecution(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  try {
    const currentFile = path.resolve(fileURLToPath(import.meta.url));
    const entryFile = path.resolve(entryArg);
    return (
      currentFile === entryFile ||
      entryFile.endsWith('olx-mcp-light') ||
      entryFile.endsWith('olx-mcp-light.js')
    );
  } catch {
    return false;
  }
}

/**
 * Bootstraps the MCP server over standard input/output (`StdioServerTransport`).
 */
async function main(): Promise<void> {
  const { server } = createOlxMcpServer();
  const transport = new StdioServerTransport();

  await server.connect(transport);
  logger.info('olx-mcp-light server started on stdio transport');
}

if (isDirectExecution()) {
  main().catch((error: unknown) => {
    logger.error('Fatal error starting olx-mcp-light', error);
    process.exit(1);
  });
}
