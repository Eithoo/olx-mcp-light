/**
 * @fileoverview Stderr-isolated structured logger for `olx-mcp-light`.
 *
 * CRITICAL MCP INVARIANT:
 * Model Context Protocol servers communicating over `StdioServerTransport` must
 * reserve `process.stdout` exclusively for newline-delimited JSON-RPC 2.0 messages.
 * Every diagnostic log line is therefore written strictly to `process.stderr`.
 */

/**
 * Supported log verbosity levels, ordered from most verbose (`debug`) to completely muted (`silent`).
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

import { sanitizeLogText } from './redact.js';

const LEVEL_PRIORITY: Readonly<Record<LogLevel, number>> = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
});

/**
 * Resolves the active log level from `process.env.OLX_LOG_LEVEL` (defaulting to `'info'`).
 */
function getConfiguredLevel(): LogLevel {
  const rawLevel = (process.env.OLX_LOG_LEVEL ?? 'info').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(LEVEL_PRIORITY, rawLevel)
    ? (rawLevel as LogLevel)
    : 'info';
}

/**
 * Safely serializes arbitrary metadata or Error instances without throwing on circular references.
 */
function formatMetadata(meta: unknown): string {
  if (meta === undefined) {
    return '';
  }
  if (meta instanceof Error) {
    return ` ${sanitizeLogText(`${meta.name}: ${meta.message}`)}`;
  }
  try {
    return ` ${sanitizeLogText(JSON.stringify(meta))}`;
  } catch {
    return ` ${sanitizeLogText(String(meta))}`;
  }
}

/**
 * Writes a single timestamped log line to `process.stderr` if `level` meets the configured threshold.
 */
function writeStderr(level: Exclude<LogLevel, 'silent'>, message: string, meta?: unknown): void {
  const currentLevel = getConfiguredLevel();
  if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[currentLevel]) {
    return;
  }

  const timestamp = new Date().toISOString();
  const safeMessage = sanitizeLogText(message);
  const suffix = formatMetadata(meta);
  process.stderr.write(
    `[${timestamp}] [olx-mcp-light:${level.toUpperCase()}] ${safeMessage}${suffix}\n`
  );
}

/**
 * Application logger writing strictly to `process.stderr`.
 */
export const logger = Object.freeze({
  debug(message: string, meta?: unknown): void {
    writeStderr('debug', message, meta);
  },
  info(message: string, meta?: unknown): void {
    writeStderr('info', message, meta);
  },
  warn(message: string, meta?: unknown): void {
    writeStderr('warn', message, meta);
  },
  error(message: string, meta?: unknown): void {
    writeStderr('error', message, meta);
  },
});
