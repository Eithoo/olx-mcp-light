/**
 * @fileoverview Shared MCP tool response formatting and error boundary helpers.
 *
 * Centralizes JSON serialization and `OlxError` error-to-payload mapping across all
 * 15 MCP tool handlers so tool modules remain completely DRY and declarative.
 */

import { OlxError } from '../http/errors.js';
import { redactSensitiveText } from '../utils/redact.js';

/**
 * Shared options for MCP tool registration helpers.
 */
export interface RegisterToolsOptions {
  /** Optional prefix prepended to every registered MCP tool name (e.g. `'olx_'`). */
  toolPrefix?: string;
}

/**
 * Validates and normalizes an optional MCP tool name prefix.
 *
 * @throws {OlxError} With code `INVALID_PARAMETERS` if `toolPrefix` contains invalid characters.
 */
export function normalizeToolPrefix(toolPrefix?: string): string {
  if (toolPrefix === undefined) {
    return '';
  }
  const trimmed = toolPrefix.trim();
  if (!trimmed) {
    return '';
  }
  if (!/^[a-zA-Z0-9_.-]+$/.test(trimmed)) {
    throw new OlxError(
      `Invalid toolPrefix "${toolPrefix}". Only alphanumeric characters, underscores, hyphens, and dots are allowed.`,
      'INVALID_PARAMETERS'
    );
  }
  return trimmed;
}

/**
 * Standard MCP tool text content block.
 */
export interface ToolTextContent {
  readonly type: 'text';
  readonly text: string;
}

/**
 * Standard MCP tool image content block (base64-encoded image for multimodal AI agents).
 */
export interface ToolImageContent {
  readonly type: 'image';
  readonly data: string;
  readonly mimeType: string;
}

/**
 * Union of MCP content blocks returned by `olx-mcp-light` tool handlers.
 */
export type ToolContentBlock = ToolTextContent | ToolImageContent;

/**
 * Standard MCP `CallToolResult` shape returned by tool handlers.
 * The first content block (`content[0]`) is always the serialized JSON `ToolTextContent`,
 * optionally followed by additional `ToolContentBlock` items (such as base64 `ToolImageContent`).
 */
export interface ToolExecutionResult {
  readonly [key: string]: unknown;
  readonly isError?: boolean;
  readonly content: [ToolTextContent, ...ToolContentBlock[]];
}

/**
 * Wrapper returned by tool operations that attach extra MCP content blocks (such as listing images)
 * alongside the primary JSON payload.
 */
export interface ToolPayloadWithContent<T = unknown> {
  readonly __isToolPayloadWithContent: true;
  readonly data: T;
  readonly extraContent: ToolContentBlock[];
}

/**
 * Pairs a primary JSON data payload with additional MCP content blocks (e.g. `ToolImageContent`).
 */
export function withExtraContent<T>(
  data: T,
  extraContent: ToolContentBlock[]
): ToolPayloadWithContent<T> {
  return {
    __isToolPayloadWithContent: true,
    data,
    extraContent,
  };
}

/**
 * Formats a successful tool execution payload as pretty-printed JSON inside an MCP text block,
 * optionally followed by additional MCP content blocks (such as base64 images).
 */
export function toToolSuccess(
  data: unknown,
  extraContent: ToolContentBlock[] = []
): ToolExecutionResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(data, null, 2),
      },
      ...extraContent,
    ],
  };
}

/**
 * Formats an operational or unexpected exception into a structured MCP `isError: true` response.
 */
export function toToolError(error: unknown): ToolExecutionResult {
  const payload =
    error instanceof OlxError
      ? error.toJSON()
      : {
          error: true,
          code: 'UNKNOWN_ERROR',
          message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
        };
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

/**
 * Wraps an asynchronous tool callback with standardized MCP success and error formatting.
 */
export async function executeToolHandler<T>(
  operation: () => Promise<T | ToolPayloadWithContent<T>>
): Promise<ToolExecutionResult> {
  try {
    const result = await operation();
    if (
      result !== null &&
      typeof result === 'object' &&
      '__isToolPayloadWithContent' in result &&
      (result as ToolPayloadWithContent<T>).__isToolPayloadWithContent === true
    ) {
      const wrapped = result as ToolPayloadWithContent<T>;
      return toToolSuccess(wrapped.data, wrapped.extraContent);
    }
    return toToolSuccess(result);
  } catch (error) {
    return toToolError(error);
  }
}
