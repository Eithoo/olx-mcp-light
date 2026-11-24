/**
 * @fileoverview Tool registration profile configuration for `olx-mcp-light`.
 */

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
