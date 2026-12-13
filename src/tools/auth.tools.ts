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
import { executeToolHandler, normalizeToolPrefix, type RegisterToolsOptions } from './response.js';

/**
 * Registers the 4 conversational PKCE authentication tools on the MCP server instance.
 */
export function registerAuthTools(
  server: McpServer,
  authManager: AuthManager,
  options: RegisterToolsOptions = {}
): void {
  const prefix = normalizeToolPrefix(options.toolPrefix);

  server.registerTool(
    `${prefix}login_start`,
    {
      title: 'Start OLX Login',
      description:
        '[Auth setup — only for login-required tools] Initiates the conversational OAuth 2.0 PKCE login flow for OLX and returns the authorization URL for the user to open in their browser.',
      inputSchema: {
        domain: z
          .string()
          .default(DEFAULT_DOMAIN)
          .describe(
            'Target OLX marketplace domain or country code/name (e.g. "olx.pl", "PL", "Romania", default: olx.pl)'
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ domain }) =>
      executeToolHandler(async () => {
        const result = await authManager.startLogin(resolveSingleDomain(domain));
        if (!prefix) {
          return result;
        }
        return {
          ...result,
          instructions: result.instructions.replaceAll('login_complete', `${prefix}login_complete`),
        };
      })
  );

  server.registerTool(
    `${prefix}login_complete`,
    {
      title: 'Complete OLX Login',
      description:
        '[Auth setup — only for login-required tools] Completes OLX login using a PKCE callback URL/code, or by importing an access_token / refresh_token (JSON bundle, Cookie string, or Bearer JWT).',
      inputSchema: {
        redirect_url_or_code: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Callback URL (?code=...), raw code, JSON token bundle, Cookie string, or Bearer JWT'
          ),
        access_token: z
          .string()
          .min(1)
          .optional()
          .describe('Optional OLX access_token (JWT) copied from browser cookies or DevTools'),
        refresh_token: z
          .string()
          .min(1)
          .optional()
          .describe('Optional OLX refresh_token copied from browser cookies or DevTools'),
        domain: z
          .string()
          .default(DEFAULT_DOMAIN)
          .describe(
            'Target OLX marketplace domain or country code/name (e.g. "olx.pl", "PL", "Romania", default: olx.pl)'
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ redirect_url_or_code, access_token, refresh_token, domain }) =>
      executeToolHandler(() =>
        authManager.completeLogin(
          {
            redirectUrlOrCode: redirect_url_or_code,
            accessToken: access_token,
            refreshToken: refresh_token,
          },
          resolveSingleDomain(domain)
        )
      )
  );

  server.registerTool(
    `${prefix}get_auth_status`,
    {
      title: 'Get Auth Status',
      description:
        '[No login required] Checks whether the user is currently authenticated on OLX and returns token expiration and refresh capability.',
      inputSchema: {
        domain: z
          .string()
          .default(DEFAULT_DOMAIN)
          .describe(
            'Target OLX marketplace domain or country code/name (e.g. "olx.pl", "PL", "Romania", default: olx.pl)'
          ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ domain }) =>
      executeToolHandler(() => authManager.getAuthStatus(resolveSingleDomain(domain)))
  );

  server.registerTool(
    `${prefix}logout`,
    {
      title: 'Log Out',
      description:
        '[Auth setup — only for login-required tools] Clears stored OLX authentication tokens from ~/.olx/auth.json.',
      inputSchema: {
        domain: z
          .string()
          .optional()
          .describe(
            'Optional domain or country code/name to clear. If omitted, clears tokens for all domains.'
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ domain }) =>
      executeToolHandler(() =>
        authManager.logout(domain ? resolveSingleDomain(domain) : undefined)
      )
  );
}
