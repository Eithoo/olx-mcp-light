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
 * Redacts embedded URL credentials, Bearer/JWT tokens, OAuth tokens, and Cookie headers from log text.
 * Self-contained to avoid circular imports with `formatters.ts`.
 */
function redactLogText(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+):([^/\s]+)@([^/\s@]+)/gi, '$1:***@$3')
    .replace(/\b(set-cookie|cookie)\s*:\s*[^\r\n]+/gi, '$1: ***')
    .replace(/\b(authorization)\s*:\s*(?:Bearer|Basic)\s+[^\s;"']+/gi, '$1: ***')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***')
    .replace(
      /\b(access_token|refresh_token|id_token|client_secret|code_verifier|accessToken|refreshToken)=[^&\s;"']+/gi,
      '$1=***'
    )
    .replace(
      /"(access_token|refresh_token|id_token|client_secret|code_verifier|accessToken|refreshToken)"\s*:\s*"[^"]*"/gi,
      '"$1":"***"'
    )
    .replace(/eyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, 'eyJ***.***');
}

/**
 * Safely serializes arbitrary metadata or Error instances without throwing on circular references.
 */
function formatMetadata(meta: unknown): string {
  if (meta === undefined) {
    return '';
  }
  if (meta instanceof Error) {
    return ` ${redactLogText(`${meta.name}: ${meta.message}`)}`;
  }
  try {
    return ` ${redactLogText(JSON.stringify(meta))}`;
  } catch {
    return ` ${redactLogText(String(meta))}`;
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
  const safeMessage = redactLogText(message);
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
