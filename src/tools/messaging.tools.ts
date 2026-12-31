/**
 * @fileoverview MCP tool registrations for authenticated OLX Direct Messaging & Chat.
 *
 * Exposes:
 * - `list_messages`
 * - `read_thread`
 * - `send_message`
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DEFAULT_DOMAIN, resolveSingleDomain } from '../config/domains.js';
import type { MessagingService, SendMessageDryRunResult } from '../features/messaging.js';
import { DEFAULT_MAX_IMAGE_BYTES } from '../http/client.js';
import { OlxApiError, OlxAuthError, OlxError, OlxWafError } from '../http/errors.js';
import { logger } from '../utils/logger.js';
import type { NormalizedMessage } from '../types/domain.js';
import {
  executeToolHandler, normalizeToolPrefix, withExtraContent,
  type RegisterToolsOptions, type ToolContentBlock,
} from './response.js';

/**
 * Registers the 3 buyer/seller direct messaging tools on the MCP server instance.
 */
export function registerMessagingTools(
  server: McpServer,
  messagingService: MessagingService,
  options: RegisterToolsOptions = {}
): void {
  const prefix = normalizeToolPrefix(options.toolPrefix);

  server.registerTool(
    `${prefix}list_messages`,
    {
      title: 'List Messages',
      description: `[Requires login] List direct message conversation threads and unread counts for the authenticated OLX user. Note: on buyer-initiated threads where OLX Partner API does not expose seller metadata, interlocutorId/interlocutorName may be omitted (use listingId with ${prefix}get_listing_details to inspect seller info).`,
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
          .describe('Maximum number of threads to return (default: 20)'),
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
        messagingService.listThreads(resolveSingleDomain(domain), limit, offset)
      )
  );

  server.registerTool(
    `${prefix}read_thread`,
    {
      title: 'Read Thread',
      description:
        '[Requires login] Read chronological messages within a specific OLX chat conversation thread, and optionally include Partner attachment images.',
      inputSchema: {
        thread_id: z
          .string()
          .min(1)
          .describe(
            `Conversation thread ID — accepts either a Partner API numeric thread ID (from ${prefix}list_messages) or a U2U conversation UUID (returned by ${prefix}send_message with listing_id)`
          ),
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
          .max(100)
          .default(50)
          .describe('Maximum number of messages to fetch (default: 50)'),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe('Pagination offset (default: 0)'),
        include_images: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            'Include same-market Partner images as MCP image blocks (skips U2U chat and external URLs).'
          ),
        max_images: z
          .number()
          .int()
          .min(1)
          .max(5)
          .default(3)
          .describe(
            'Maximum attachment attempts per page when include_images is true (1–5, 5 MiB total). Failed and unsupported attachments count toward the limit.'
          ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ thread_id, domain, limit, offset, include_images, max_images }) =>
      executeToolHandler(async () => {
        const market = resolveSingleDomain(domain);
        const page = await messagingService.readThread(thread_id, market, limit, offset);
        if (!include_images) return page;

        const blocks: ToolContentBlock[] = [];
        let remaining = DEFAULT_MAX_IMAGE_BYTES;
        let attempts = 0;
        // Bound both network work and peak memory, including on pages full of broken links.
        messages: for (const [messageIndex, message] of page.messages.entries()) {
          for (const [index, attachment] of message.attachments.entries()) {
            if (attempts >= max_images || remaining <= 0) break messages;
            attempts++;
            const messageRef = message.id || `#${messageIndex + 1}`;
            const label = `Message ${messageRef}, attachment ${index + 1}`;
            try {
              const image = await messagingService.getThreadImage(attachment.url, market, remaining);
              remaining -= image.byteLength;
              blocks.push({ type: 'text', text: label });
              blocks.push({ type: 'image', data: image.base64, mimeType: image.mimeType });
            } catch (error) {
              if (
                (error instanceof OlxError && error.code === 'OLX_HTTP_DESTROYED') ||
                (error instanceof Error && error.name === 'AbortError')
              ) {
                throw error;
              }
              // Avoid logging message IDs, private attachment URLs or response bodies.
              logger.debug('Thread image download failed', {
                messageIndex,
                attachmentIndex: index,
                code: error instanceof OlxError ? error.code : 'UNKNOWN_ERROR',
                status: error instanceof OlxApiError || error instanceof OlxWafError
                  ? error.statusCode
                  : undefined,
              });
              // withAuth already handles one 401 retry. Never repeat it for each attachment.
              const blocked = error instanceof OlxWafError ||
                (error instanceof OlxApiError && error.statusCode === 429);
              const unauthorized = error instanceof OlxAuthError ||
                (error instanceof OlxApiError && error.statusCode === 401);
              if (blocked || unauthorized) {
                const reason = blocked ? 'blocked or rate limited' : 'authorization failed';
                blocks.push({ type: 'text', text: `${label}: image downloads stopped (${reason})` });
                break messages;
              }
              blocks.push({ type: 'text', text: `${label}: image unavailable` });
            }
          }
        }
        return withExtraContent(page, blocks);
      })
  );

  server.registerTool(
    `${prefix}send_message`,
    {
      title: 'Send Message',
      description:
        '[Requires login] Send a direct message in an existing OLX conversation thread (thread_id) or initiate a new conversation on an offer (listing_id). Supports dry_run: true to validate and preview the send without executing any network call.',
      inputSchema: {
        thread_id: z
          .string()
          .min(1)
          .optional()
          .describe(
            `Existing conversation thread ID — accepts either a Partner API numeric thread ID (from ${prefix}list_messages) or a U2U conversation UUID (provide either thread_id or listing_id)`
          ),
        listing_id: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Offer numeric ID or full listing URL to message the seller on (provide either thread_id or listing_id)'
          ),
        text: z.string().min(1).max(4000).describe('Message text to send'),
        domain: z
          .string()
          .default(DEFAULT_DOMAIN)
          .describe(
            'OLX marketplace domain or country code/name (e.g. "olx.pl", "PL", "Romania", default: olx.pl)'
          ),
        idempotency_key: z
          .string()
          .min(1)
          .max(128)
          .refine((val) => val.trim().length > 0, {
            message: 'idempotency_key cannot be empty or whitespace-only.',
          })
          .optional()
          .describe(
            'Optional idempotency key (listing_id sends only; rejected when thread_id is set or whitespace-only) to deduplicate concurrent retries and resume incomplete post-create lookups, uncertain creates, or fallback sends. Process-local and bounded (5-minute TTL, max 100 entries; entries may be evicted sooner when full, after which retrying with the same key can send another message).'
          ),
        dry_run: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            'When true, validates target, endpoint, and local auth status and returns a structured preview without sending any message or refreshing tokens.'
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ thread_id, listing_id, text, domain, idempotency_key, dry_run }) =>
      executeToolHandler<NormalizedMessage | SendMessageDryRunResult>(async () => {
        const resolvedDomain = resolveSingleDomain(domain);
        if (dry_run) {
          return messagingService.previewSendMessage({
            threadId: thread_id,
            listingId: listing_id,
            text,
            domain: resolvedDomain,
            idempotencyKey: idempotency_key,
            dryRun: true,
          });
        }
        return messagingService.sendMessage({
          threadId: thread_id,
          listingId: listing_id,
          text,
          domain: resolvedDomain,
          idempotencyKey: idempotency_key,
        });
      })
  );
}
