/**
 * @fileoverview MCP tool registrations for conversational OAuth 2.0 PKCE authentication.
 *
 * Exposes:
 * - `login_start`
 * - `login_complete`
 * - `get_auth_status`
 * - `logout`
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AuthManager } from '../auth/manager.js';
import { DEFAULT_DOMAIN, resolveSingleDomain } from '../config/domains.js';
import { executeToolHandler } from './response.js';

/**
 * Registers the 4 conversational PKCE authentication tools on the MCP server instance.
 */
export function registerAuthTools(server: McpServer, authManager: AuthManager): void {
  server.tool(
    'login_start',
    'Initiates the conversational OAuth 2.0 PKCE login flow for OLX and returns the authorization URL for the user to open in their browser.',
    {
      domain: z
        .string()
        .default(DEFAULT_DOMAIN)
        .describe(
          'Target OLX marketplace domain or country code/name (e.g. "olx.pl", "PL", "Romania", default: olx.pl)'
        ),
    },
    async ({ domain }) =>
      executeToolHandler(() => authManager.startLogin(resolveSingleDomain(domain)))
  );

  server.tool(
    'login_complete',
    'Completes the OLX PKCE login flow by exchanging the callback URL (or raw authorization code) for access and refresh tokens stored in ~/.olx/auth.json.',
    {
      redirect_url_or_code: z
        .string()
        .min(1)
        .describe(
          'Full callback redirect URL (e.g. https://www.olx.pl/d/callback/?code=...) or raw authorization code'
        ),
      domain: z
        .string()
        .default(DEFAULT_DOMAIN)
        .describe(
          'Target OLX marketplace domain or country code/name (e.g. "olx.pl", "PL", "Romania", default: olx.pl)'
        ),
    },
    async ({ redirect_url_or_code, domain }) =>
      executeToolHandler(() =>
        authManager.completeLogin(redirect_url_or_code, resolveSingleDomain(domain))
      )
  );

  server.tool(
    'get_auth_status',
    'Checks whether the user is currently authenticated on OLX and returns token expiration and refresh capability.',
    {
      domain: z
        .string()
        .default(DEFAULT_DOMAIN)
        .describe(
          'Target OLX marketplace domain or country code/name (e.g. "olx.pl", "PL", "Romania", default: olx.pl)'
        ),
    },
    async ({ domain }) =>
      executeToolHandler(() => authManager.getAuthStatus(resolveSingleDomain(domain)))
  );

  server.tool(
    'logout',
    'Clears stored OLX authentication tokens from ~/.olx/auth.json.',
    {
      domain: z
        .string()
        .optional()
        .describe('Optional domain or country code/name to clear. If omitted, clears tokens for all domains.'),
    },
    async ({ domain }) =>
      executeToolHandler(() =>
        authManager.logout(domain ? resolveSingleDomain(domain) : undefined)
      )
  );
}
