/**
 * @fileoverview MCP tool registrations for authenticated OLX Favorites / Watchlist management.
 *
 * Exposes:
 * - `list_favorites`
 * - `add_favorite`
 * - `remove_favorite`
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DEFAULT_DOMAIN, resolveSingleDomain } from '../config/domains.js';
import type { FavoritesService } from '../features/favorites.js';
import { executeToolHandler, normalizeToolPrefix, type RegisterToolsOptions } from './response.js';

/**
 * Registers the 3 favorites/watchlist management tools on the MCP server instance.
 */
export function registerFavoritesTools(
  server: McpServer,
  favoritesService: FavoritesService,
  options: RegisterToolsOptions = {}
): void {
  const prefix = normalizeToolPrefix(options.toolPrefix);

  server.registerTool(
    `${prefix}list_favorites`,
    {
      title: 'List Favorites',
      description: "[Requires login] List the authenticated user's observed/favorited OLX listings.",
      inputSchema: {
        domain: z
          .string()
          .default(DEFAULT_DOMAIN)
          .describe(
            'OLX marketplace domain or country code/name (e.g. "olx.pl", "PL", "Romania", default: olx.pl)'
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe('Maximum number of observed listings to return (default: 20)'),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe('Pagination offset (default: 0)'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ domain, limit, offset }) =>
      executeToolHandler(() =>
        favoritesService.listFavorites(resolveSingleDomain(domain), limit, offset)
      )
  );

  server.registerTool(
    `${prefix}add_favorite`,
    {
      title: 'Add Favorite',
      description:
        "[Requires login] Add an OLX listing to the authenticated user's favorites watchlist.",
      inputSchema: {
        listing_id: z
          .string()
          .min(1)
          .describe('Numeric listing ID or full OLX listing URL to add to favorites'),
        domain: z
          .string()
          .default(DEFAULT_DOMAIN)
          .describe(
            'OLX marketplace domain or country code/name (e.g. "olx.pl", "PL", "Romania", default: olx.pl)'
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ listing_id, domain }) =>
      executeToolHandler(() =>
        favoritesService.addFavorite(listing_id, resolveSingleDomain(domain))
      )
  );

  server.registerTool(
    `${prefix}remove_favorite`,
    {
      title: 'Remove Favorite',
      description:
        "[Requires login] Remove an OLX listing from the authenticated user's favorites watchlist.",
      inputSchema: {
        listing_id: z
          .string()
          .min(1)
          .describe('Numeric listing ID or full OLX listing URL to remove from favorites'),
        domain: z
          .string()
          .default(DEFAULT_DOMAIN)
          .describe(
            'OLX marketplace domain or country code/name (e.g. "olx.pl", "PL", "Romania", default: olx.pl)'
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ listing_id, domain }) =>
      executeToolHandler(() =>
        favoritesService.removeFavorite(listing_id, resolveSingleDomain(domain))
      )
  );
}
